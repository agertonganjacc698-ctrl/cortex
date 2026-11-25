/**
 * Cortex context engine: threshold policy, deterministic tool-result prune, lean tail,
 * structured summary with mechanical anchors, and anti-thrash guards.
 *
 * Policy provenance (Hermes, MIT; reimplemented in TypeScript, not copied):
 * - Threshold ratio default is Cortex's 0.60. Hermes' own default is 0.50; this file
 *   must not be described as using Hermes' default. Windows below 128K are raised to
 *   a 0.75 floor. `reserveTokens` is treated as output reservation: the ratio applies
 *   to the usable input window, and is clamped so the trigger stays reachable.
 * - Lean tail: 2.5% of the window, clamped to 10K-25K, then held to 20% of the window
 *   and 50% of the trigger.
 * - Guard timings follow the corrected Hermes constants: two ineffective compactions
 *   trip the breaker, one probe after 300s, structural no-op backoff 300s, summary
 *   failure cooldown a flat 600s, and timeout/stall cooldowns escalate 60s/300s/900s.
 * - The summary itself reuses the session's existing `compact()` path through the
 *   injected `compact` dependency, so auth, retry policy, and model routing stay the
 *   session's. The engine only bounds the summarizer input and enriches the result
 *   with deterministic anchors and a `session_search` recovery pointer.
 *
 * Guard persistence: guard state (breaker, cooldowns, structural backoff, thrashing
 * streak, counters) is persisted atomically per session when `guardStatePath` or a
 * custom `guardStateStore` is supplied (as `AgentSession` does for file-backed
 * sessions), so a restarted engine keeps active cooldowns and breaker strikes. When
 * constructed without a durable store (e.g. in-memory sessions or unit tests), guards
 * stay in memory and `getStatus()` reports `guardStatePersisted: false`. Threshold
 * and prompt-token state are recomputed from the current window/model and
 * usage/estimates, so they need no persisted state.
 *
 * Lean-tail commit limitation: `CompressionInput` carries the session's prepared
 * `firstKeptEntryId` but not the entry ids of individual messages. The engine can
 * therefore not move the persisted tail cut to a different message without risking
 * an inconsistent checkpoint. The lean-tail policy is used for the deterministic
 * prune, for tail validation, and to demote stale tool results inside the kept tail;
 * the committed cut remains the session's prepared cut (its default keepRecentTokens
 * of 20K sits inside the 10K-25K lean band).
 */

import fs from "node:fs";
import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, ImageContent, JsonObject, Model, TextContent, Usage } from "@earendil-works/pi-ai/compat";
import {
	calculateContextTokens,
	type CompactionPreparation,
	type CompactionResult,
	type CompactionSettings,
	DEFAULT_COMPACTION_SETTINGS,
	estimateContextTokens,
	estimateTokens,
	extractFileOpsFromMessage,
} from "../compaction/index.ts";
import { createCompactionSummaryMessage } from "../messages.ts";
import type { LegacyCompactionRequest, LegacyCompressorDeps } from "./legacy-compressor.ts";
import type {
	CompressionBlockReason,
	CompressionDecision,
	CompressionInput,
	CompressionMethod,
	CompressionReason,
	CompressionResult,
	ContextEngine,
	ContextStatus,
	PruneInput,
	PruneResult,
	SessionStartContext,
	TurnCompleteInput,
} from "./types.ts";

/** Cortex threshold ratio. Hermes' own operational default is 0.50; do not conflate the two. */
export const CORTEX_THRESHOLD_RATIO = 0.6;
/** Windows below this use the small-window floor. */
export const CORTEX_SMALL_WINDOW_TOKENS = 128_000;
/** Raise-only small-window floor. */
export const CORTEX_SMALL_WINDOW_THRESHOLD_RATIO = 0.75;
/** Lean tail: 2.5% of the window, clamped. */
export const LEAN_TAIL_WINDOW_RATIO = 0.025;
export const LEAN_TAIL_FLOOR_TOKENS = 10_000;
export const LEAN_TAIL_CAP_TOKENS = 25_000;
/** The verbatim tail may never occupy more than this share of the window. */
export const TAIL_MAX_CONTEXT_FRACTION = 0.2;
/** The tail is held to this share of the trigger (the summary needs the rest). */
export const TAIL_MAX_THRESHOLD_FRACTION = 0.5;
/** Below this trigger the summary alone can fill the window; only the floor applies. */
export const MIN_SUMMARY_TOKENS = 2_000;
export const PROTECT_FIRST_N = 3;
export const PROTECT_LAST_N = 20;
export const MIN_TAIL_MESSAGES = 8;
export const INEFFECTIVE_TRIP_COUNT = 2;
export const ANTI_THRASH_RECOVERY_MS = 300_000;
export const STRUCTURAL_NO_OP_BACKOFF_MS = 300_000;
export const SUMMARY_FAILURE_COOLDOWN_MS = 600_000;
export const TIMEOUT_COOLDOWN_LADDER_MS: readonly number[] = [60_000, 300_000, 900_000];
export const INEFFECTIVE_MIN_REDUCTION_RATIO = 0.1;
export const THRASH_COMPACTION_LIMIT = 3;
export const PRUNE_ABSOLUTE_MIN_CHARS = 200;
export const PRUNE_MIN_RESULT_CHARS = 8_000;
export const LEAN_TAIL_KEEP_TOOL_ROUNDS = 6;
export const LEAN_TAIL_DEMOTE_MIN_CHARS = 1_500;
export const ANCHOR_BUDGET_CHARS = 7_000;
export const SUMMARY_INPUT_MAX_CHARS = 160_000;
export const SUMMARY_MESSAGE_MAX_CHARS = 6_000;
export const FALLBACK_SUMMARY_MAX_CHARS = 8_000;
export const FALLBACK_PREVIOUS_SUMMARY_MAX_CHARS = 3_000;
export const FALLBACK_TURN_MAX_CHARS = 700;

const PRUNED_TOOL_MARKER = "[Old tool output cleared to save context space";
const DEMOTED_TOOL_MARKER = " output demoted at compaction";
const ANCHOR_HEADING = "## Anchor Index (mechanically extracted, exact)";
const RECOVERY_HEADING = "## Context Recovery";

/** Summary failure classes that feed the cooldown state machine. */
export type SummaryFailureClass = "timeout" | "stall" | "summary" | "empty" | "unavailable" | "no_reduction";

export interface CortexCompressorOptions {
	/** Cortex default is 0.60. */
	thresholdRatio?: number;
	/** Windows below this use `smallWindowThresholdRatio`. */
	smallWindowTokens?: number;
	smallWindowThresholdRatio?: number;
	/** Optional per-model ratio overrides, matched by the longest substring of `provider/id`. */
	modelThresholds?: Record<string, number>;
	protectFirstN?: number;
	minTailMessages?: number;
	leanTailRatio?: number;
	leanTailFloorTokens?: number;
	leanTailCapTokens?: number;
	tailMaxContextFraction?: number;
	tailMaxThresholdFraction?: number;
	/** Tool results below this are never pruned during the deterministic pre-pass. */
	pruneMinResultChars?: number;
	/** Absolute floor for the prune; identical to Hermes' `_PRUNE_MIN_CHARS`. */
	pruneAbsoluteMinChars?: number;
	pruneProtectLastN?: number;
	ineffectiveTripCount?: number;
	antiThrashRecoveryMs?: number;
	structuralNoOpBackoffMs?: number;
	summaryFailureCooldownMs?: number;
	timeoutCooldownLadderMs?: readonly number[];
	thrashCompactionLimit?: number;
	anchorBudgetChars?: number;
	summaryInputMaxChars?: number;
	summaryMessageMaxChars?: number;
	fallbackMaxChars?: number;
	/** Injected wall clock for deterministic tests. */
	now?: () => number;
	/** Optional JSON file path used to persist anti-thrash / circuit-breaker guard state atomically. */
	guardStatePath?: string;
	/** Optional custom durable store for guard state (takes precedence over `guardStatePath`). */
	guardStateStore?: CortexGuardStateStore;
}

export interface CortexGuardState {
	version: 1;
	sessionId: string;
	ineffectiveCount: number;
	ineffectiveTrippedAt: number;
	cooldownUntil: number;
	cooldownError?: string;
	timeoutFailureCount: number;
	structuralBackoffUntil: number;
	thrashingUntil: number;
	overThresholdStreak: number;
	lastFailureClass?: SummaryFailureClass;
	updatedAt: number;
}

export interface CortexGuardStateStore {
	load(sessionId: string): CortexGuardState | undefined;
	save(state: CortexGuardState): void;
}

const VALID_FAILURE_CLASSES = new Set<SummaryFailureClass>([
	"timeout",
	"stall",
	"summary",
	"empty",
	"unavailable",
	"no_reduction",
]);

function asNonNegativeNumber(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function normalizeGuardState(raw: unknown, expectedSessionId: string): CortexGuardState | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const obj = raw as Record<string, unknown>;
	if (obj.version !== 1) return undefined;
	const storedSessionId = typeof obj.sessionId === "string" ? obj.sessionId : "";
	if (expectedSessionId && storedSessionId && storedSessionId !== expectedSessionId) return undefined;
	const rawFailureClass = typeof obj.lastFailureClass === "string" ? (obj.lastFailureClass as SummaryFailureClass) : undefined;
	const lastFailureClass = rawFailureClass && VALID_FAILURE_CLASSES.has(rawFailureClass) ? rawFailureClass : undefined;
	return {
		version: 1,
		sessionId: expectedSessionId || storedSessionId,
		ineffectiveCount: Math.floor(asNonNegativeNumber(obj.ineffectiveCount)),
		ineffectiveTrippedAt: asNonNegativeNumber(obj.ineffectiveTrippedAt),
		cooldownUntil: asNonNegativeNumber(obj.cooldownUntil),
		...(typeof obj.cooldownError === "string" && obj.cooldownError ? { cooldownError: obj.cooldownError.slice(0, 200) } : {}),
		timeoutFailureCount: Math.floor(asNonNegativeNumber(obj.timeoutFailureCount)),
		structuralBackoffUntil: asNonNegativeNumber(obj.structuralBackoffUntil),
		thrashingUntil: asNonNegativeNumber(obj.thrashingUntil),
		overThresholdStreak: Math.floor(asNonNegativeNumber(obj.overThresholdStreak)),
		...(lastFailureClass ? { lastFailureClass } : {}),
		updatedAt: asNonNegativeNumber(obj.updatedAt),
	};
}

/**
 * Atomic JSON file store for CortexCompressor guard state.
 * Fail-open on any read/write error so I/O issues never block conversation turns.
 */
export function createFileGuardStateStore(filePath: string): CortexGuardStateStore {
	return {
		load(sessionId: string): CortexGuardState | undefined {
			try {
				if (!fs.existsSync(filePath)) return undefined;
				const text = fs.readFileSync(filePath, "utf8");
				return normalizeGuardState(JSON.parse(text), sessionId);
			} catch {
				return undefined;
			}
		},
		save(state: CortexGuardState): void {
			try {
				fs.mkdirSync(path.dirname(filePath), { recursive: true });
				const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
				fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: "utf8", mode: 0o600 });
				fs.renameSync(tmp, filePath);
			} catch {
				// Best-effort durable persistence: never fail a turn over a guard-file write error.
			}
		},
	};
}

export interface CortexContextStatus extends ContextStatus {
	engine: "cortex";
	thresholdRatio: number;
	reserveTokens: number;
	promptTokenSource: "usage" | "estimate" | "none";
	lastRealUsageTokens: number;
	ineffectiveCount: number;
	cooldownUntil?: number;
	structuralBackoffUntil?: number;
	thrashingUntil?: number;
	lastFailureClass?: SummaryFailureClass;
	lastToolResultsPruned: number;
	toolResultsPrunedTotal: number;
	guardStatePersisted: boolean;
}

interface ResolvedCortexOptions {
	thresholdRatio: number;
	smallWindowTokens: number;
	smallWindowThresholdRatio: number;
	modelThresholds: Record<string, number>;
	protectFirstN: number;
	minTailMessages: number;
	leanTailRatio: number;
	leanTailFloorTokens: number;
	leanTailCapTokens: number;
	tailMaxContextFraction: number;
	tailMaxThresholdFraction: number;
	pruneMinResultChars: number;
	pruneAbsoluteMinChars: number;
	pruneProtectLastN: number;
	ineffectiveTripCount: number;
	antiThrashRecoveryMs: number;
	structuralNoOpBackoffMs: number;
	summaryFailureCooldownMs: number;
	timeoutCooldownLadderMs: readonly number[];
	thrashCompactionLimit: number;
	anchorBudgetChars: number;
	summaryInputMaxChars: number;
	summaryMessageMaxChars: number;
	fallbackMaxChars: number;
	now: () => number;
}

interface ThresholdState {
	thresholdTokens: number;
	ratio: number;
	effectiveWindow: number;
	reserveTokens: number;
}

interface BlockState {
	reason: CompressionBlockReason;
	detail: string;
}

interface LeanTailPlan {
	startIndex: number;
	budgetTokens: number;
	tailTokens: number;
	protectedHeadEnd: number;
}

interface CompressedProjection {
	messages: AgentMessage[];
	tokensAfter: number;
	tailToolResultsDemoted: number;
}

interface AnchorSources {
	text: string;
	files: Map<string, number>;
	commands: Map<string, number>;
	errors: Map<string, number>;
	lastSeen: Map<string, number>;
}

interface FallbackFacts {
	goal: string;
	constraints: string[];
	completed: string[];
	files: string[];
	errors: string[];
	recentUserMessages: string[];
}

function resolveOptions(options: CortexCompressorOptions): ResolvedCortexOptions {
	return {
		thresholdRatio: options.thresholdRatio ?? CORTEX_THRESHOLD_RATIO,
		smallWindowTokens: options.smallWindowTokens ?? CORTEX_SMALL_WINDOW_TOKENS,
		smallWindowThresholdRatio: options.smallWindowThresholdRatio ?? CORTEX_SMALL_WINDOW_THRESHOLD_RATIO,
		modelThresholds: options.modelThresholds ?? {},
		protectFirstN: options.protectFirstN ?? PROTECT_FIRST_N,
		minTailMessages: options.minTailMessages ?? MIN_TAIL_MESSAGES,
		leanTailRatio: options.leanTailRatio ?? LEAN_TAIL_WINDOW_RATIO,
		leanTailFloorTokens: options.leanTailFloorTokens ?? LEAN_TAIL_FLOOR_TOKENS,
		leanTailCapTokens: options.leanTailCapTokens ?? LEAN_TAIL_CAP_TOKENS,
		tailMaxContextFraction: options.tailMaxContextFraction ?? TAIL_MAX_CONTEXT_FRACTION,
		tailMaxThresholdFraction: options.tailMaxThresholdFraction ?? TAIL_MAX_THRESHOLD_FRACTION,
		pruneMinResultChars: options.pruneMinResultChars ?? PRUNE_MIN_RESULT_CHARS,
		pruneAbsoluteMinChars: options.pruneAbsoluteMinChars ?? PRUNE_ABSOLUTE_MIN_CHARS,
		pruneProtectLastN: options.pruneProtectLastN ?? PROTECT_LAST_N,
		ineffectiveTripCount: options.ineffectiveTripCount ?? INEFFECTIVE_TRIP_COUNT,
		antiThrashRecoveryMs: options.antiThrashRecoveryMs ?? ANTI_THRASH_RECOVERY_MS,
		structuralNoOpBackoffMs: options.structuralNoOpBackoffMs ?? STRUCTURAL_NO_OP_BACKOFF_MS,
		summaryFailureCooldownMs: options.summaryFailureCooldownMs ?? SUMMARY_FAILURE_COOLDOWN_MS,
		timeoutCooldownLadderMs:
			options.timeoutCooldownLadderMs && options.timeoutCooldownLadderMs.length > 0
				? options.timeoutCooldownLadderMs
				: TIMEOUT_COOLDOWN_LADDER_MS,
		thrashCompactionLimit: options.thrashCompactionLimit ?? THRASH_COMPACTION_LIMIT,
		anchorBudgetChars: options.anchorBudgetChars ?? ANCHOR_BUDGET_CHARS,
		summaryInputMaxChars: options.summaryInputMaxChars ?? SUMMARY_INPUT_MAX_CHARS,
		summaryMessageMaxChars: options.summaryMessageMaxChars ?? SUMMARY_MESSAGE_MAX_CHARS,
		fallbackMaxChars: options.fallbackMaxChars ?? FALLBACK_SUMMARY_MAX_CHARS,
		now: options.now ?? Date.now,
	};
}

function reasonForPhase(phase: CompressionInput["phase"]): CompressionReason {
	switch (phase) {
		case "manual":
			return "manual";
		case "overflow":
			return "overflow";
		case "preflight":
		case "post_response":
			return "threshold";
	}
}

function modelKeyOf(model: Pick<Model<Api>, "provider" | "id">): string {
	return `${model.provider}/${model.id}`;
}

/** Longest-substring model override, matching Hermes' `resolve_model_threshold`. */
export function resolveModelThresholdRatio(
	modelKey: string,
	overrides: Record<string, number>,
	fallbackRatio: number,
): number {
	let bestKey = "";
	for (const key of Object.keys(overrides)) {
		if (key.length > bestKey.length && modelKey.includes(key)) bestKey = key;
	}
	return bestKey ? overrides[bestKey] : fallbackRatio;
}

/** Compute the trigger token count for Cortex's threshold policy. */
export function computeThresholdTokens(input: {
	contextWindow: number;
	reserveTokens: number;
	ratio: number;
	smallWindowTokens: number;
	smallWindowThresholdRatio: number;
	modelKey?: string;
	modelThresholds?: Record<string, number>;
}): ThresholdState {
	const contextWindow = Math.max(0, input.contextWindow);
	const reserveTokens = Math.max(0, input.reserveTokens);
	if (contextWindow === 0) return { thresholdTokens: 0, ratio: input.ratio, effectiveWindow: 0, reserveTokens };

	let ratio = resolveModelThresholdRatio(input.modelKey ?? "", input.modelThresholds ?? {}, input.ratio);
	if (contextWindow < input.smallWindowTokens) ratio = Math.max(ratio, input.smallWindowThresholdRatio);
	// A percentage at/above the window is unreachable; keep the trigger reachable.
	ratio = Math.min(0.95, Math.max(0.05, ratio));

	// The output reservation is not usable input. When it leaves nothing, fall back to the
	// full window (Hermes' `_effective_input_window` behavior) instead of producing 0.
	const effectiveWindow = contextWindow - reserveTokens > 0 ? contextWindow - reserveTokens : contextWindow;
	const thresholdTokens = Math.max(1, Math.floor(effectiveWindow * ratio));
	return { thresholdTokens, ratio, effectiveWindow, reserveTokens };
}

/** Lean-mode tail budget: 2.5% of the window clamped to 10K-25K, with context/trigger caps. */
export function leanTailBudget(
	contextWindow: number,
	thresholdTokens: number,
	options: Pick<
		CortexCompressorOptions,
		"leanTailRatio" | "leanTailFloorTokens" | "leanTailCapTokens" | "tailMaxContextFraction" | "tailMaxThresholdFraction"
	> = {},
): number {
	if (contextWindow <= 0) return 0;
	const ratio = options.leanTailRatio ?? LEAN_TAIL_WINDOW_RATIO;
	const floorTokens = options.leanTailFloorTokens ?? LEAN_TAIL_FLOOR_TOKENS;
	const capTokens = options.leanTailCapTokens ?? LEAN_TAIL_CAP_TOKENS;
	const contextFraction = options.tailMaxContextFraction ?? TAIL_MAX_CONTEXT_FRACTION;
	const thresholdFraction = options.tailMaxThresholdFraction ?? TAIL_MAX_THRESHOLD_FRACTION;

	let floor = floorTokens;
	let windowTerm = Math.min(capTokens, Math.floor(contextWindow * ratio));
	if (thresholdTokens > 0) {
		const share = Math.floor(thresholdTokens * thresholdFraction);
		floor = Math.min(floor, share);
		if (thresholdTokens > MIN_SUMMARY_TOKENS) windowTerm = Math.min(windowTerm, share);
	}
	const budget = Math.max(floor, windowTerm);
	return Math.max(1, Math.min(budget, Math.floor(contextWindow * contextFraction)));
}

function nonSystemIndices(messages: AgentMessage[]): number[] {
	const indices: number[] = [];
	for (let i = 0; i < messages.length; i++) {
		if (messages[i].role !== "system") indices.push(i);
	}
	return indices;
}

function findLastRealUserIndex(messages: AgentMessage[]): number {
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].role === "user") return i;
	}
	return -1;
}

function assistantToolCallIds(message: AgentMessage): string[] {
	if (message.role !== "assistant") return [];
	const ids: string[] = [];
	for (const block of message.content) {
		if (block.type === "toolCall") ids.push(block.id);
	}
	return ids;
}

/** First index of the protected tail. Never splits a tool-call/result pair. */
export function planLeanTail(
	messages: AgentMessage[],
	contextWindow: number,
	thresholdTokens: number,
	options: Pick<
		CortexCompressorOptions,
		| "protectFirstN"
		| "minTailMessages"
		| "leanTailRatio"
		| "leanTailFloorTokens"
		| "leanTailCapTokens"
		| "tailMaxContextFraction"
		| "tailMaxThresholdFraction"
	> = {},
): LeanTailPlan {
	const protectFirstN = options.protectFirstN ?? PROTECT_FIRST_N;
	const minTailMessages = options.minTailMessages ?? MIN_TAIL_MESSAGES;
	const budgetTokens = leanTailBudget(contextWindow, thresholdTokens, options);
	if (messages.length === 0) {
		return { startIndex: 0, budgetTokens, tailTokens: 0, protectedHeadEnd: 0 };
	}

	const nonSystem = nonSystemIndices(messages);
	const protectedHeadEnd = nonSystem.length <= protectFirstN ? messages.length : nonSystem[protectFirstN];

	// Count floor: keep at least minTailMessages rows (capped by the available history).
	const floorStart = Math.max(protectedHeadEnd, messages.length - minTailMessages);

	// Budget walk newest-first, never crossing the protected head.
	let accumulated = 0;
	let budgetStart = messages.length;
	for (let i = messages.length - 1; i >= protectedHeadEnd; i--) {
		const tokens = estimateTokens(messages[i]);
		if (i < floorStart) {
			// The count floor binds before the token budget; keep those rows regardless.
			budgetStart = floorStart;
			break;
		}
		if (accumulated + tokens > budgetTokens && messages.length - i >= minTailMessages) {
			break;
		}
		accumulated += tokens;
		budgetStart = i;
	}
	let startIndex = Math.min(floorStart, budgetStart);

	// Keep at least the last real user message verbatim.
	const lastUserIndex = findLastRealUserIndex(messages);
	if (lastUserIndex >= 0) startIndex = Math.min(startIndex, lastUserIndex);

	// Never start the tail on a tool result: include the assistant call that produced it.
	while (startIndex > protectedHeadEnd && startIndex < messages.length) {
		const row = messages[startIndex];
		if (row.role !== "toolResult") break;
		const toolCallId = row.toolCallId;
		let callIndex = startIndex - 1;
		while (callIndex >= protectedHeadEnd) {
			if (messages[callIndex].role === "assistant" && assistantToolCallIds(messages[callIndex]).includes(toolCallId)) {
				break;
			}
			callIndex--;
		}
		startIndex = callIndex >= protectedHeadEnd ? callIndex : startIndex - 1;
	}
	// The last real user message can sit inside the protected head; the head wins.
	startIndex = Math.max(startIndex, protectedHeadEnd);

	let tailTokens = 0;
	for (let i = startIndex; i < messages.length; i++) tailTokens += estimateTokens(messages[i]);
	return { startIndex, budgetTokens, tailTokens, protectedHeadEnd };
}

function contentText(content: string | (TextContent | ImageContent)[]): string {
	if (typeof content === "string") return content;
	const parts: string[] = [];
	for (const block of content) {
		if (block.type === "text") parts.push(block.text);
		else if (block.type === "image") parts.push("[image]");
	}
	return parts.join("\n");
}

function messageText(message: AgentMessage): string {
	switch (message.role) {
		case "system":
			return typeof message.content === "string" ? message.content : contentText(message.content);
		case "user":
			return contentText(message.content);
		case "assistant": {
			const parts: string[] = [];
			for (const block of message.content) {
				if (block.type === "text") parts.push(block.text);
				else if (block.type === "thinking") parts.push(block.thinking);
				else if (block.type === "toolCall") parts.push(`${block.name} ${JSON.stringify(block.arguments)}`);
			}
			return parts.join("\n");
		}
		case "toolResult":
			return contentText(message.content);
		case "bashExecution":
			return `${message.command}\n${message.output}`;
		case "custom":
			return contentText(message.content);
		case "branchSummary":
		case "compactionSummary":
			return message.summary;
	}
}

function messageChars(message: AgentMessage): number {
	return messageText(message).length;
}

function elideMiddle(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	if (maxChars <= 40) return text.slice(0, Math.max(0, maxChars));
	const markerReserve = 32;
	const keep = Math.max(0, maxChars - markerReserve);
	const head = Math.ceil(keep * 0.67);
	const tail = keep - head;
	const omitted = text.length - head - tail;
	return `${text.slice(0, head)}\n…[elided ${omitted} chars]…\n${text.slice(text.length - tail)}`;
}

function truncateContentBlocks(
	content: (TextContent | ImageContent)[],
	maxChars: number,
): (TextContent | ImageContent)[] {
	let remaining = maxChars;
	const blocks: (TextContent | ImageContent)[] = [];
	for (const block of content) {
		if (block.type !== "text") {
			blocks.push(block);
			continue;
		}
		const text = remaining > 0 ? elideMiddle(block.text, remaining) : "";
		remaining -= text.length;
		blocks.push({ ...block, text });
	}
	return blocks;
}

function truncateContent(
	content: string | (TextContent | ImageContent)[],
	maxChars: number,
): string | (TextContent | ImageContent)[] {
	return typeof content === "string" ? elideMiddle(content, maxChars) : truncateContentBlocks(content, maxChars);
}

function truncateMessage(message: AgentMessage, maxChars: number): AgentMessage {
	if (messageChars(message) <= maxChars) return message;
	switch (message.role) {
		case "system":
			// System rows are prompt state and never part of a compaction summary input.
			return message;
		case "user":
			return { ...message, content: truncateContent(message.content, maxChars) };
		case "custom":
			return { ...message, content: truncateContent(message.content, maxChars) };
		case "assistant": {
			let remaining = maxChars;
			const content = message.content.map((block) => {
				if (block.type === "text") {
					const text = remaining > 0 ? elideMiddle(block.text, remaining) : "";
					remaining -= text.length;
					return { ...block, text };
				}
				if (block.type === "thinking") {
					const thinking = remaining > 0 ? elideMiddle(block.thinking, remaining) : "";
					remaining -= thinking.length;
					return { ...block, thinking };
				}
				if (block.type === "toolCall") {
					const serialized = JSON.stringify(block.arguments);
					if (serialized.length <= remaining) {
						remaining -= serialized.length;
						return block;
					}
					const preview = remaining > 20 ? elideMiddle(serialized, remaining) : "";
					remaining = 0;
					// Bounded copy only; the persisted transcript keeps the full arguments.
					const argumentsValue: JsonObject = { _truncated: preview };
					return { ...block, arguments: argumentsValue };
				}
				return block;
			});
			return { ...message, content };
		}
		case "toolResult":
			return { ...message, content: truncateContentBlocks(message.content, maxChars) };
		case "bashExecution":
			return { ...message, command: elideMiddle(message.command, maxChars), output: elideMiddle(message.output, maxChars) };
		case "branchSummary":
			return { ...message, summary: elideMiddle(message.summary, maxChars) };
		case "compactionSummary":
			return { ...message, summary: elideMiddle(message.summary, maxChars) };
	}
}

/** Bound the summarizer input without dropping records: shrink the per-message cap instead. */
function boundPreparation(preparation: CompactionPreparation, options: ResolvedCortexOptions): CompactionPreparation {
	const messages = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages];
	if (messages.length === 0) return preparation;

	let perMessageCap = options.summaryMessageMaxChars;
	let bounded = messages.map((message) => truncateMessage(message, perMessageCap));
	for (let attempt = 0; attempt < 6; attempt++) {
		const total = bounded.reduce((sum, message) => sum + messageChars(message), 0);
		if (total <= options.summaryInputMaxChars || perMessageCap <= 80) break;
		perMessageCap = Math.max(80, Math.floor((perMessageCap * options.summaryInputMaxChars) / total));
		bounded = messages.map((message) => truncateMessage(message, perMessageCap));
	}

	const summarizeCount = preparation.messagesToSummarize.length;
	return {
		...preparation,
		messagesToSummarize: bounded.slice(0, summarizeCount),
		turnPrefixMessages: bounded.slice(summarizeCount),
		previousSummary: preparation.previousSummary
			? elideMiddle(preparation.previousSummary, Math.min(options.summaryInputMaxChars, 20_000))
			: undefined,
	};
}

function buildSummaryInstructions(focusTopic?: string): string {
	const parts: string[] = [];
	if (focusTopic?.trim()) parts.push(`Focus topic: ${focusTopic.trim()}`);
	parts.push(
		"Include an '## Errors & Fixes' section with the exact error text and how each error was resolved.",
		"Include a '## Relevant Files' section with exact file paths.",
		"Preserve exact file paths, commands, error strings, identifiers, line numbers, and values; never paraphrase them.",
	);
	return parts.join(" ");
}

function increment(map: Map<string, number>, value: string, lastSeen: Map<string, number>, order: number): void {
	const trimmed = value.trim();
	if (!trimmed || trimmed.length > 200) return;
	map.set(trimmed, (map.get(trimmed) ?? 0) + 1);
	lastSeen.set(trimmed, order);
}

function stringArgument(argumentsValue: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
	if (!argumentsValue) return undefined;
	for (const key of keys) {
		const value = argumentsValue[key];
		if (typeof value === "string" && value) return value;
	}
	return undefined;
}

const FILE_PATTERN =
	/\b(?:[\w.@-]+\/)*[\w.@-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|rb|php|md|mdx|json|jsonl|ya?ml|toml|sh|bash|zsh|css|scss|html|sql)\b/g;
const ERROR_PATTERN =
	/\b(?:[A-Z][A-Za-z0-9_]*Error|Exception|ENOSPC|EACCES|EPERM|ETIMEDOUT|SIGKILL|Traceback)\b[^\n]{0,120}/g;
const COMMAND_PATTERN =
	/^\s*(?:\$\s*)?((?:npm|pnpm|yarn|bun|deno|node|npx|git|cargo|rustc|go|python3?|pytest|make|cmake|docker|kubectl|curl|wget|rg|grep|find|cat|sed|awk|tar|ssh)\b[^\n]{0,120})/gm;
const BACKTICK_PATTERN = /`([^`\n]{2,160})`/g;
const COMMAND_TOOLS = new Set(["bash", "terminal", "shell", "exec", "run", "process"]);
const PATH_ARG_KEYS = ["path", "file_path", "filePath", "notebook_path", "target_path"] as const;

function collectAnchorSources(messages: AgentMessage[], budgetChars: number): AnchorSources {
	const sources: AnchorSources = {
		text: "",
		files: new Map(),
		commands: new Map(),
		errors: new Map(),
		lastSeen: new Map(),
	};
	const chunks: string[] = [];
	let totalChars = 0;
	let order = 0;
	const add = (value: string, map: Map<string, number>) => {
		increment(map, value, sources.lastSeen, order++);
	};

	for (const message of messages) {
		const text = messageText(message);
		if (text) {
			const bounded = text.length > 50_000 ? text.slice(0, 50_000) : text;
			if (totalChars < budgetChars * 40) {
				chunks.push(bounded);
				totalChars += bounded.length;
			}
		}

		if (message.role === "bashExecution") {
			add(message.command, sources.commands);
			if (message.exitCode !== undefined && message.exitCode !== 0) {
				const lastLine = message.output
					.split("\n")
					.map((line) => line.trim())
					.filter(Boolean)
					.at(-1);
				if (lastLine) add(lastLine, sources.errors);
			}
		}

		if (message.role === "toolResult") {
			if (message.isError) {
				const firstLine = text
					.split("\n")
					.map((line) => line.trim())
					.find(Boolean);
				if (firstLine) add(firstLine, sources.errors);
			}
			continue;
		}

		if (message.role !== "assistant") continue;
		for (const block of message.content) {
			if (block.type !== "toolCall") continue;
			const args = block.arguments;
			const path = stringArgument(args, PATH_ARG_KEYS);
			if (path) add(path, sources.files);
			if (COMMAND_TOOLS.has(block.name)) {
				const command = stringArgument(args, ["command", "cmd", "script"]);
				if (command) add(command, sources.commands);
			}
		}
	}

	sources.text = chunks.join("\n");
	for (const match of sources.text.matchAll(FILE_PATTERN)) add(match[0], sources.files);
	for (const match of sources.text.matchAll(ERROR_PATTERN)) add(match[0], sources.errors);
	for (const match of sources.text.matchAll(COMMAND_PATTERN)) add(match[1], sources.commands);
	for (const match of sources.text.matchAll(BACKTICK_PATTERN)) {
		const value = match[1].trim();
		if (/^(?:npm|pnpm|yarn|bun|deno|node|npx|git|cargo|go|python3?|pytest|make|cmake|docker|kubectl|curl|wget|rg|grep|find|cat|sed|awk|tar|ssh)\b/.test(value)) {
			add(value, sources.commands);
		}
	}
	return sources;
}

function rankedEntries(map: Map<string, number>, lastSeen: Map<string, number>, cap: number): string[] {
	return [...map.keys()]
		.sort((a, b) => (map.get(b) ?? 0) - (map.get(a) ?? 0) || (lastSeen.get(b) ?? 0) - (lastSeen.get(a) ?? 0))
		.slice(0, cap);
}

/** Deterministic, LLM-free exact-identifier index. Returns "" when nothing was found. */
export function buildAnchorIndex(messages: AgentMessage[], budgetChars = ANCHOR_BUDGET_CHARS): string {
	if (messages.length === 0 || budgetChars <= 0) return "";
	const sources = collectAnchorSources(messages, budgetChars);
	const lines: string[] = [];
	const addLine = (label: string, map: Map<string, number>, cap: number) => {
		const values = rankedEntries(map, sources.lastSeen, cap);
		if (values.length === 0) return;
		const rendered = values.map((value) => {
			const count = map.get(value) ?? 1;
			return count > 1 ? `${value} (x${count})` : value;
		});
		lines.push(`${label}: ${rendered.join(", ")}`);
	};
	addLine("Files", sources.files, 80);
	addLine("Commands", sources.commands, 30);
	addLine("Errors", sources.errors, 40);

	const sections: string[] = [];
	let used = 0;
	for (const line of lines) {
		const candidate = used + line.length > budgetChars ? elideMiddle(line, Math.max(0, budgetChars - used)) : line;
		if (!candidate) continue;
		sections.push(candidate);
		used += candidate.length;
		if (used >= budgetChars) break;
	}
	if (sections.length === 0) return "";
	return `${ANCHOR_HEADING}\n${sections.join("\n")}\n(Exact identifiers from the compacted region — use these verbatim, and as session_search query anchors to recover their full context.)`;
}

function buildRecoveryFooter(sessionId: string, regionLength: number): string {
	if (!sessionId) return "";
	const escaped = sessionId.replace(/'/g, "\\'");
	return `${RECOVERY_HEADING}\nThe ${regionLength} compacted message(s) remain fully preserved in session history. If you need a detail this summary does not carry (exact command output, file contents, error text, earlier reasoning), recover it with session_search(query='<keywords>', session_id='${escaped}') — do not guess at lost specifics when you can look them up.`;
}

function appendAnchorsAndRecovery(summary: string, anchors: string, recovery: string): string {
	let text = summary.trim();
	if (anchors && !text.includes(ANCHOR_HEADING)) text += `\n\n${anchors}`;
	if (recovery && !text.includes(RECOVERY_HEADING)) text += `\n\n${recovery}`;
	return text;
}

/** Deterministically add the required Errors/Files sections when the summarizer omitted them. */
function ensureSummarySections(summary: string, messages: AgentMessage[]): string {
	const needsErrors = !summary.includes("## Errors & Fixes");
	const needsFiles = !summary.includes("## Relevant Files");
	if (!needsErrors && !needsFiles) return summary;
	const facts = collectFallbackFacts(messages);
	let text = summary;
	if (needsErrors && facts.errors.length > 0) {
		text += `\n\n## Errors & Fixes\n${facts.errors.map((error) => `- ${error}`).join("\n")}`;
	}
	if (needsFiles && facts.files.length > 0) {
		text += `\n\n## Relevant Files\n${facts.files.map((file) => `- ${file}`).join("\n")}`;
	}
	return text;
}

const SYNTHETIC_USER_PREFIXES = [
	"[System:",
	"[CONTEXT",
	"[PRIOR CONTEXT",
	"[IMPORTANT: Background",
	"[Your active task list",
	"[Planning state preserved",
	"[ASYNC DELEGATION",
	"[OUT-OF-BAND",
	"Cronjob Response:",
];

function isRealUserText(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed) return false;
	return !SYNTHETIC_USER_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

function uniquePush(items: string[], value: string, limit: number): void {
	const trimmed = value.trim();
	if (!trimmed || items.includes(trimmed) || items.length >= limit) return;
	items.push(trimmed);
}

function collectFallbackFacts(messages: AgentMessage[]): FallbackFacts {
	const facts: FallbackFacts = {
		goal: "",
		constraints: [],
		completed: [],
		files: [],
		errors: [],
		recentUserMessages: [],
	};
	const userAsks: string[] = [];
	const toolNames = new Set<string>();

	for (const message of messages) {
		const text = messageText(message);
		const scanText = text.length > 100_000 ? text.slice(0, 100_000) : text;
		for (const match of scanText.matchAll(FILE_PATTERN)) uniquePush(facts.files, match[0], 12);
		switch (message.role) {
			case "user": {
				const userText = text.trim();
				if (!isRealUserText(userText)) break;
				uniquePush(userAsks, userText, 32);
				uniquePush(facts.recentUserMessages, elideMiddle(userText, FALLBACK_TURN_MAX_CHARS), 3);
				break;
			}
			case "assistant": {
				for (const block of message.content) {
					if (block.type === "toolCall") {
						toolNames.add(block.name);
						const path = stringArgument(block.arguments, PATH_ARG_KEYS);
						uniquePush(facts.completed, path ? `Called ${block.name} on ${path}` : `Called ${block.name}`, 12);
						if (path) uniquePush(facts.files, path, 12);
					} else if (block.type === "text" && block.text.trim()) {
						uniquePush(facts.completed, elideMiddle(block.text, 240), 12);
					}
				}
				break;
			}
			case "toolResult": {
				const firstLine = scanText
					.split("\n")
					.map((line) => line.trim())
					.find(Boolean);
				if (message.isError) {
					if (firstLine) uniquePush(facts.errors, elideMiddle(firstLine, 300), 5);
					for (const match of scanText.matchAll(ERROR_PATTERN)) {
						uniquePush(facts.errors, elideMiddle(match[0], 300), 5);
					}
				} else if (firstLine) {
					uniquePush(facts.completed, `${message.toolName}: ${elideMiddle(firstLine, 160)}`, 12);
				}
				break;
			}
			case "bashExecution": {
				uniquePush(facts.completed, `Ran ${message.command}`, 12);
				if (message.exitCode !== undefined && message.exitCode !== 0) {
					const lastLine = message.output
						.split("\n")
						.map((line) => line.trim())
						.filter(Boolean)
						.at(-1);
					if (lastLine) uniquePush(facts.errors, elideMiddle(lastLine, 300), 5);
				}
				break;
			}
			case "custom": {
				const customText = text.trim();
				if (isRealUserText(customText)) uniquePush(userAsks, customText, 32);
				break;
			}
			case "branchSummary":
			case "compactionSummary":
			case "system":
				break;
		}
	}

	if (userAsks.length > 0) {
		facts.goal = elideMiddle(userAsks[userAsks.length - 1], 600);
		for (const ask of userAsks) {
			if (/must|must not|don't|do not|never|always|only|require|prefer|constraint/i.test(ask)) {
				uniquePush(facts.constraints, elideMiddle(ask, 240), 5);
			}
		}
	}
	if (toolNames.size > 0) {
		uniquePush(facts.completed, `Tools used: ${[...toolNames].join(", ")}`, 12);
	}
	return facts;
}

/** Deterministic handoff used when the LLM summary fails or cannot shrink the transcript. */
export function buildDeterministicFallback(
	messages: AgentMessage[],
	options: {
		previousSummary?: string;
		sessionId?: string;
		reason?: string;
		maxChars?: number;
		anchorBudgetChars?: number;
	} = {},
): string {
	const facts = collectFallbackFacts(messages);
	const maxChars = options.maxChars ?? FALLBACK_SUMMARY_MAX_CHARS;
	const constraints =
		facts.constraints.length > 0
			? facts.constraints.map((item) => `- ${item}`).join("\n")
			: "- Preserve exact paths, commands, and error text.\n- Verify current file/system state before assuming omitted details.";
	const goal = facts.goal || "Continue the work from the protected recent messages after this summary.";
	const completed = facts.completed.length > 0 ? facts.completed.map((item) => `- ${item}`).join("\n") : "- None recoverable.";
	const files = facts.files.length > 0 ? facts.files.map((item) => `- ${item}`).join("\n") : "- None recoverable.";
	const errors = facts.errors.length > 0 ? facts.errors.map((item) => `- ${item}`).join("\n") : "- None recoverable.";
	const recentUsers =
		facts.recentUserMessages.length > 0
			? facts.recentUserMessages
					.slice()
					.reverse()
					.map((text) => `> ${text.replace(/\n/g, "\n> ")}`)
					.join("\n\n")
			: "- None recoverable.";
	const reasonText = options.reason ? ` Reason: ${elideMiddle(options.reason, 300)}.` : "";
	const previousSummary = options.previousSummary
		? `\n\n## Previous Summary Snapshot\n${elideMiddle(options.previousSummary, FALLBACK_PREVIOUS_SUMMARY_MAX_CHARS)}\n\nThe previous summary above remains background continuity context because the latest LLM summary update did not complete.`
		: "";

	const body = `## Goal
${goal}

## Constraints & Preferences
${constraints}

## Errors & Fixes
${errors}

## Relevant Files
${files}

## Progress
- Deterministically compacted ${messages.length} message(s) without an LLM summary call.
${completed}

## Key Decisions
- None recoverable without the LLM summarizer; verify the current repository and session state.

## Next Steps
1. Continue from the protected recent messages after this summary.
2. Verify current files, git state, and test results before relying on details this fallback omits.${previousSummary}

## Recent User Messages
${recentUsers}

## Critical Context
This handoff was generated locally because an LLM summary was unavailable or would not reduce the transcript.${reasonText} Treat it as a recovery aid, not a complete transcript.`;

	let summary = elideMiddle(body, maxChars);
	const anchors = buildAnchorIndex(messages, options.anchorBudgetChars ?? Math.min(ANCHOR_BUDGET_CHARS, 3_000));
	const recovery = buildRecoveryFooter(options.sessionId ?? "", messages.length);
	summary = appendAnchorsAndRecovery(summary, anchors, recovery);
	return summary;
}

function classifySummaryFailure(error: unknown): "timeout" | "stall" | "summary" | "empty" {
	const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
	if (/empty.{0,20}summary|summary.{0,20}empty|empty content/i.test(text)) return "empty";
	if (/\bstall|stalled\b/i.test(text)) return "stall";
	if (/timed?\s*out|timeout|etimedout|deadline exceeded/i.test(text)) return "timeout";
	return "summary";
}

function isAbortError(error: unknown): boolean {
	return error instanceof Error && error.name === "AbortError";
}

export class CortexCompressor implements ContextEngine {
	readonly name = "cortex";

	private readonly deps: LegacyCompressorDeps;
	private readonly options: ResolvedCortexOptions;
	private readonly guardStore: CortexGuardStateStore | undefined;

	private sessionId = "";
	private modelKey = "";
	private contextWindow = 0;
	private lastPromptTokens = 0;
	private lastRealUsageTokens = 0;
	private promptTokenSource: CortexContextStatus["promptTokenSource"] = "none";

	private compressionCount = 0;
	private lastMethod: CompressionMethod | undefined;
	private lastFailureClass: SummaryFailureClass | undefined;
	private lastToolResultsPruned = 0;
	private toolResultsPrunedTotal = 0;
	private pendingPruneCount = 0;

	private ineffectiveCount = 0;
	private ineffectiveTrippedAt = 0;
	private cooldownUntil = 0;
	private cooldownError: string | undefined;
	private timeoutFailureCount = 0;
	private structuralBackoffUntil = 0;
	private thrashingUntil = 0;
	private overThresholdStreak = 0;

	constructor(deps: LegacyCompressorDeps, options: CortexCompressorOptions = {}) {
		this.deps = deps;
		this.options = resolveOptions(options);
		this.guardStore =
			options.guardStateStore ??
			(options.guardStatePath ? createFileGuardStateStore(options.guardStatePath) : undefined);
		if (this.guardStore) {
			this.loadGuardState("");
		}
	}

	updateFromResponse(usage: Usage): void {
		const tokens = calculateContextTokens(usage);
		if (tokens > 0) {
			this.lastRealUsageTokens = tokens;
			this.lastPromptTokens = tokens;
			this.promptTokenSource = "usage";
		}
	}

	onTurnComplete(input: TurnCompleteInput): void {
		if (input.usage) this.updateFromResponse(input.usage);
	}

	onSessionStart(input: SessionStartContext): void {
		this.sessionId = input.sessionId;
		this.modelKey = input.model;
		this.contextWindow = input.contextWindow;
		this.compressionCount = 0;
		this.lastPromptTokens = 0;
		this.lastRealUsageTokens = 0;
		this.promptTokenSource = "none";
		this.lastMethod = undefined;
		this.lastFailureClass = undefined;
		this.lastToolResultsPruned = 0;
		this.toolResultsPrunedTotal = 0;
		this.pendingPruneCount = 0;
		this.resetGuards();
		this.loadGuardState(input.sessionId);
	}

	private resetGuards(): void {
		this.ineffectiveCount = 0;
		this.ineffectiveTrippedAt = 0;
		this.cooldownUntil = 0;
		this.cooldownError = undefined;
		this.timeoutFailureCount = 0;
		this.structuralBackoffUntil = 0;
		this.thrashingUntil = 0;
		this.overThresholdStreak = 0;
	}

	private loadGuardState(sessionId: string): void {
		if (!this.guardStore) return;
		let loaded: CortexGuardState | undefined;
		try {
			loaded = this.guardStore.load(sessionId);
		} catch {
			return;
		}
		if (!loaded) return;
		this.ineffectiveCount = loaded.ineffectiveCount;
		this.ineffectiveTrippedAt = loaded.ineffectiveTrippedAt;
		this.cooldownUntil = loaded.cooldownUntil;
		this.cooldownError = loaded.cooldownError;
		this.timeoutFailureCount = loaded.timeoutFailureCount;
		this.structuralBackoffUntil = loaded.structuralBackoffUntil;
		this.thrashingUntil = loaded.thrashingUntil;
		this.overThresholdStreak = loaded.overThresholdStreak;
		this.lastFailureClass = loaded.lastFailureClass;
	}

	private persistGuardState(): void {
		if (!this.guardStore) return;
		try {
			this.guardStore.save({
				version: 1,
				sessionId: this.sessionId,
				ineffectiveCount: this.ineffectiveCount,
				ineffectiveTrippedAt: this.ineffectiveTrippedAt,
				cooldownUntil: this.cooldownUntil,
				...(this.cooldownError ? { cooldownError: this.cooldownError } : {}),
				timeoutFailureCount: this.timeoutFailureCount,
				structuralBackoffUntil: this.structuralBackoffUntil,
				thrashingUntil: this.thrashingUntil,
				overThresholdStreak: this.overThresholdStreak,
				...(this.lastFailureClass ? { lastFailureClass: this.lastFailureClass } : {}),
				updatedAt: this.now(),
			});
		} catch {
			// Fail open: persistence failure must never crash compaction or turns.
		}
	}

	private now(): number {
		return this.options.now();
	}

	private thresholdState(settings: CompactionSettings = this.deps.getSettings()): ThresholdState {
		return computeThresholdTokens({
			contextWindow: this.contextWindow,
			reserveTokens: settings.reserveTokens,
			ratio: this.options.thresholdRatio,
			smallWindowTokens: this.options.smallWindowTokens,
			smallWindowThresholdRatio: this.options.smallWindowThresholdRatio,
			modelKey: this.modelKey,
			modelThresholds: this.options.modelThresholds,
		});
	}

	private observeInput(input: CompressionInput): void {
		if (input.contextWindow > 0) this.contextWindow = input.contextWindow;
		if (input.model) this.modelKey = modelKeyOf(input.model);
	}

	private observePromptTokens(input: CompressionInput): number {
		let tokens = input.currentTokens;
		let source: CortexContextStatus["promptTokenSource"] = this.lastRealUsageTokens > 0 ? "usage" : "estimate";
		if (!(tokens > 0)) {
			if (this.lastRealUsageTokens > 0) {
				tokens = this.lastRealUsageTokens;
				source = "usage";
			} else if (input.messages.length > 0) {
				tokens = estimateContextTokens(input.messages).tokens;
				source = "estimate";
			} else {
				source = "none";
			}
		}
		this.lastPromptTokens = Math.max(0, tokens);
		this.promptTokenSource = source;
		return this.lastPromptTokens;
	}

	/**
	 * Current block state. With `allowRecoveryProbe`, a tripped breaker whose 300s
	 * window elapsed drops to one strike and reports no block (one probe allowed).
	 */
	private blockState(now: number, allowRecoveryProbe: boolean): BlockState | undefined {
		if (this.thrashingUntil > now) {
			return {
				reason: "thrashing",
				detail: `thrashing:${Math.ceil((this.thrashingUntil - now) / 1000)}s`,
			};
		}
		if (this.cooldownUntil > now) {
			const error = this.cooldownError ? `:${elideMiddle(this.cooldownError, 120)}` : "";
			return {
				reason: "cooldown",
				detail: `cooldown:${Math.ceil((this.cooldownUntil - now) / 1000)}s${error}`,
			};
		}
		if (this.structuralBackoffUntil > now) {
			return {
				reason: "structural",
				detail: `structural_backoff:${Math.ceil((this.structuralBackoffUntil - now) / 1000)}s`,
			};
		}
		if (this.ineffectiveCount >= this.options.ineffectiveTripCount) {
			if (!allowRecoveryProbe) {
				return { reason: "ineffective", detail: `ineffective:${this.ineffectiveCount}` };
			}
			if (this.ineffectiveTrippedAt <= 0) {
				this.ineffectiveTrippedAt = now;
				this.persistGuardState();
			}
			if (now - this.ineffectiveTrippedAt >= this.options.antiThrashRecoveryMs) {
				this.ineffectiveCount = Math.max(1, this.options.ineffectiveTripCount - 1);
				this.ineffectiveTrippedAt = 0;
				this.persistGuardState();
				return undefined;
			}
			return {
				reason: "ineffective",
				detail: `ineffective:${Math.ceil((this.ineffectiveTrippedAt + this.options.antiThrashRecoveryMs - now) / 1000)}s`,
			};
		}
		return undefined;
	}

	shouldCompress(input: CompressionInput): CompressionDecision {
		this.observeInput(input);
		const tokens = this.observePromptTokens(input);
		const reason = reasonForPhase(input.phase);
		if (input.force === true) return { should: true, reason };

		const settings = this.deps.getSettings();
		if (!settings.enabled || this.contextWindow <= 0) return { should: false };

		const { thresholdTokens } = this.thresholdState(settings);
		if (tokens <= thresholdTokens) return { should: false };

		const block = this.blockState(this.now(), true);
		if (block) return { should: false, blockReason: block.reason, detail: block.detail };
		return { should: true, reason };
	}

	async compress(input: CompressionInput): Promise<CompressionResult> {
		this.observeInput(input);
		const now = this.now();
		const reason = reasonForPhase(input.phase);
		const settings = this.deps.getSettings();
		const threshold = this.thresholdState(settings);
		const preparation = input.preparation ?? this.prepareFromMessages(input, settings);
		const tokensBefore = Math.max(0, preparation.tokensBefore);
		this.lastPromptTokens = tokensBefore;
		this.observePromptTokens({ ...input, currentTokens: tokensBefore });

		if (input.force !== true) {
			const block = this.blockState(now, true);
			if (block) throw new Error(`Compression blocked (${block.reason}): ${block.detail}`);
		}
		const toolResultsPruned = this.pendingPruneCount;
		this.pendingPruneCount = 0;

		const summarized = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages];
		if (summarized.length === 0) {
			this.recordStructuralNoOp(now);
			this.lastMethod = "none";
			return {
				messages: input.messages,
				summary: elideMiddle(
					preparation.previousSummary ?? "No messages were eligible for compaction.",
					this.options.fallbackMaxChars,
				),
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore,
				tokensAfter: tokensBefore,
				method: "none",
				details: {
					engine: this.name,
					method: "none",
					trigger: reason,
					failureClass: "no_reduction",
					structuralNoOp: true,
					messagesBefore: input.messages.length,
					messagesAfter: input.messages.length,
					tokensBefore,
					tokensAfter: tokensBefore,
					toolResultsPruned,
					ineffectiveCount: this.ineffectiveCount,
				},
			};
		}

		const anchors = buildAnchorIndex(summarized, this.options.anchorBudgetChars);
		const recovery = buildRecoveryFooter(this.sessionId, summarized.length);

		let summary: string | undefined;
		let usage: Usage | undefined;
		let extensionDetails: unknown;
		let firstKeptEntryId = preparation.firstKeptEntryId;
		let failureClass: SummaryFailureClass | undefined;

		if (input.model && input.preparation) {
			try {
				const boundedPreparation = boundPreparation(preparation, this.options);
				const request: LegacyCompactionRequest = {
					preparation: boundedPreparation,
					model: input.model,
					focusTopic: buildSummaryInstructions(input.focusTopic),
					signal: input.signal,
					reason,
				};
				const result: CompactionResult = await this.deps.compact(request);
				const text = result.summary?.trim() ?? "";
				if (!text) throw new Error("Summarization returned an empty summary");
				summary = text;
				usage = result.usage;
				extensionDetails = result.details;
				firstKeptEntryId = result.firstKeptEntryId || preparation.firstKeptEntryId;
				this.clearSummaryFailure();
			} catch (error) {
				if (input.signal?.aborted || isAbortError(error)) throw error;
				failureClass = classifySummaryFailure(error);
				this.recordSummaryFailure(failureClass, error);
			}
		} else {
			failureClass = "unavailable";
		}

		if (summary) {
			const enriched = appendAnchorsAndRecovery(ensureSummarySections(summary, summarized), anchors, recovery);
			const compressed = this.buildCompressedProjection(input.messages, preparation, enriched, tokensBefore);
			if (compressed.tokensAfter < tokensBefore) {
				return this.recordCompression({
					input,
					firstKeptEntryId,
					summary: enriched,
					compressed,
					tokensBefore,
					method: "llm",
					reason,
					usage,
					extensionDetails,
					failureClass: undefined,
					threshold,
					anchorsIncluded: Boolean(anchors),
					recoveryIncluded: Boolean(recovery),
					toolResultsPruned,
				});
			}
			failureClass = "no_reduction";
		}

		const fallbackReason = failureClass ? this.failureReason(failureClass) : "summary unavailable";
		const fallback = buildDeterministicFallback(summarized, {
			previousSummary: preparation.previousSummary,
			sessionId: this.sessionId,
			reason: fallbackReason,
			maxChars: this.options.fallbackMaxChars,
			anchorBudgetChars: Math.min(this.options.anchorBudgetChars, 3_000),
		});
		const fallbackCompressed = this.buildCompressedProjection(input.messages, preparation, fallback, tokensBefore);
		if (fallbackCompressed.tokensAfter < tokensBefore) {
			return this.recordCompression({
				input,
				firstKeptEntryId,
				summary: fallback,
				compressed: fallbackCompressed,
				tokensBefore,
				method: "deterministic_fallback",
				reason,
				usage,
				extensionDetails,
				failureClass: failureClass ?? "no_reduction",
				threshold,
				anchorsIncluded: fallback.includes(ANCHOR_HEADING),
				recoveryIncluded: Boolean(recovery),
				toolResultsPruned,
			});
		}

		// The fallback cannot shrink either: reject the commit. The interface has no
		// "cancelled" result, so return the original projection with method "none" and
		// count an ineffective strike. Callers that persist should treat "none" as a no-op.
		this.recordIneffectiveStrike(now);
		this.lastMethod = "none";
		this.lastFailureClass = failureClass ?? "no_reduction";
		return {
			messages: input.messages,
			summary: fallback,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore,
			tokensAfter: tokensBefore,
			method: "none",
			details: {
				engine: this.name,
				method: "none",
				trigger: reason,
				failureClass: this.lastFailureClass,
				fallbackUsed: true,
				messagesBefore: input.messages.length,
				messagesAfter: input.messages.length,
				tokensBefore,
				tokensAfter: tokensBefore,
				toolResultsPruned,
				ineffectiveCount: this.ineffectiveCount,
			},
		};
	}

	private failureReason(failureClass: SummaryFailureClass): string {
		if (failureClass === "unavailable") {
			return "no summarization model was available for this compression";
		}
		if (failureClass === "no_reduction") {
			return "the generated summary would not shrink the transcript";
		}
		return `the summary call failed (${failureClass})${this.cooldownError ? `: ${this.cooldownError}` : ""}`;
	}

	private recordCompression(input: {
		input: CompressionInput;
		firstKeptEntryId: string;
		summary: string;
		compressed: CompressedProjection;
		tokensBefore: number;
		method: "llm" | "deterministic_fallback";
		reason: CompressionReason;
		usage?: Usage;
		extensionDetails?: unknown;
		failureClass?: SummaryFailureClass;
		threshold: ThresholdState;
		anchorsIncluded: boolean;
		recoveryIncluded: boolean;
		toolResultsPruned: number;
	}): CompressionResult {
		const now = this.now();
		const reduction = input.tokensBefore > 0 ? (input.tokensBefore - input.compressed.tokensAfter) / input.tokensBefore : 0;
		const effective =
			reduction >= INEFFECTIVE_MIN_REDUCTION_RATIO &&
			input.compressed.messages.length < input.input.messages.length;

		this.compressionCount++;
		this.lastMethod = input.method;
		this.lastFailureClass = input.failureClass;
		this.structuralBackoffUntil = 0;

		if (effective) {
			this.ineffectiveCount = 0;
			this.ineffectiveTrippedAt = 0;
		} else {
			this.recordIneffectiveStrike(now);
		}

		if (input.threshold.thresholdTokens > 0 && input.compressed.tokensAfter >= input.threshold.thresholdTokens) {
			this.overThresholdStreak++;
			if (this.overThresholdStreak >= this.options.thrashCompactionLimit) {
				this.thrashingUntil = now + this.options.antiThrashRecoveryMs;
				this.overThresholdStreak = 0;
			}
		} else {
			this.overThresholdStreak = 0;
		}
		this.persistGuardState();

		return {
			messages: input.compressed.messages,
			summary: input.summary,
			firstKeptEntryId: input.firstKeptEntryId,
			tokensBefore: input.tokensBefore,
			tokensAfter: input.compressed.tokensAfter,
			method: input.method,
			...(input.usage ? { usage: input.usage } : {}),
			details: {
				...(typeof input.extensionDetails === "object" && input.extensionDetails !== null
					? input.extensionDetails
					: {}),
				engine: this.name,
				method: input.method,
				trigger: input.reason,
				...(input.failureClass ? { failureClass: input.failureClass } : {}),
				effective,
				fallbackUsed: input.method === "deterministic_fallback",
				messagesBefore: input.input.messages.length,
				messagesAfter: input.compressed.messages.length,
				tokensBefore: input.tokensBefore,
				tokensAfter: input.compressed.tokensAfter,
				reductionRatio: reduction,
				toolResultsPruned: input.toolResultsPruned,
				tailToolResultsDemoted: input.compressed.tailToolResultsDemoted,
				anchorsIncluded: input.anchorsIncluded,
				sessionRecoveryPointer: input.recoveryIncluded,
				ineffectiveCount: this.ineffectiveCount,
				guardStatePersisted: Boolean(this.guardStore),
			},
		};
	}

	private recordStructuralNoOp(now: number): void {
		this.structuralBackoffUntil = now + this.options.structuralNoOpBackoffMs;
		this.persistGuardState();
	}

	private recordIneffectiveStrike(now: number): void {
		this.ineffectiveCount++;
		if (this.ineffectiveCount >= this.options.ineffectiveTripCount) this.ineffectiveTrippedAt = now;
		this.persistGuardState();
	}

	private recordSummaryFailure(failureClass: SummaryFailureClass, error: unknown): void {
		const now = this.now();
		this.lastFailureClass = failureClass;
		let cooldown = this.options.summaryFailureCooldownMs;
		if (failureClass === "timeout" || failureClass === "stall") {
			this.timeoutFailureCount++;
			const index = Math.min(this.timeoutFailureCount, this.options.timeoutCooldownLadderMs.length) - 1;
			cooldown = this.options.timeoutCooldownLadderMs[index];
		}
		this.cooldownUntil = Math.max(this.cooldownUntil, now + cooldown);
		const text = error instanceof Error ? error.message : String(error);
		this.cooldownError = elideMiddle(text, 200);
		this.persistGuardState();
	}

	private clearSummaryFailure(): void {
		this.cooldownUntil = 0;
		this.cooldownError = undefined;
		this.timeoutFailureCount = 0;
		this.lastFailureClass = undefined;
		this.persistGuardState();
	}

	/**
	 * Reuse the session's prepared plan. When called without one (direct engine use),
	 * plan a lean tail deterministically. The session path always provides a plan.
	 */
	private prepareFromMessages(input: CompressionInput, settings: CompactionSettings): CompactionPreparation {
		const threshold = this.thresholdState(settings);
		const plan = planLeanTail(input.messages, this.contextWindow, threshold.thresholdTokens, this.options);
		const messagesToSummarize = input.messages.slice(0, plan.startIndex);
		let previousSummary: string | undefined;
		for (const message of input.messages) {
			if (message.role === "compactionSummary") previousSummary = message.summary;
		}
		const fileOps = { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() };
		for (const message of messagesToSummarize) extractFileOpsFromMessage(message, fileOps);
		const tokensBefore =
			input.currentTokens > 0
				? input.currentTokens
				: Math.max(0, input.messages.reduce((sum, message) => sum + estimateTokens(message), 0));
		return {
			firstKeptEntryId: "cortex-lean-tail",
			messagesToSummarize,
			turnPrefixMessages: [],
			isSplitTurn: false,
			tokensBefore,
			previousSummary,
			fileOps,
			settings,
		};
	}

	private buildCompressedProjection(
		messages: AgentMessage[],
		preparation: CompactionPreparation,
		summary: string,
		tokensBefore: number,
	): CompressedProjection {
		const summarized = new Set<AgentMessage>([
			...preparation.messagesToSummarize,
			...preparation.turnPrefixMessages,
		]);
		// Always keep at least the last real user message verbatim.
		const lastUserIndex = findLastRealUserIndex(messages);
		if (lastUserIndex >= 0) summarized.delete(messages[lastUserIndex]);

		const droppedToolCallIds = new Set<string>();
		for (const message of summarized) {
			for (const id of assistantToolCallIds(message)) droppedToolCallIds.add(id);
		}

		const summaryMessage = createCompactionSummaryMessage(summary, tokensBefore, new Date(this.now()).toISOString());
		const result: AgentMessage[] = [];
		let inserted = false;
		for (const message of messages) {
			if (summarized.has(message)) {
				if (!inserted) {
					result.push(summaryMessage);
					inserted = true;
				}
				continue;
			}
			// Do not keep a tool result whose call was summarized: never split a pair.
			if (message.role === "toolResult" && droppedToolCallIds.has(message.toolCallId)) continue;
			// The new checkpoint replaces the previous one, which precedes the kept tail.
			if (!inserted && message.role === "compactionSummary") continue;
			result.push(message);
		}
		if (!inserted) result.unshift(summaryMessage);

		const summaryIndex = result.indexOf(summaryMessage);
		const tailStart = summaryIndex >= 0 ? summaryIndex + 1 : 0;
		const tailToolResultsDemoted = this.demoteStaleTailTools(result, tailStart);

		let tokensAfter = 0;
		for (const message of result) tokensAfter += estimateTokens(message);
		return { messages: result, tokensAfter, tailToolResultsDemoted };
	}

	/** Lean mode: demote stale tool results inside the kept tail to recovery stubs. */
	private demoteStaleTailTools(messages: AgentMessage[], tailStart: number): number {
		const protectedIndices = new Set<number>();
		let rounds = 0;
		let previousToolIndex = -1;
		for (let i = messages.length - 1; i >= tailStart; i--) {
			if (messages[i].role !== "toolResult") continue;
			if (previousToolIndex < 0 || previousToolIndex - i > 1) rounds++;
			previousToolIndex = i;
			if (rounds > LEAN_TAIL_KEEP_TOOL_ROUNDS) break;
			protectedIndices.add(i);
		}

		let demoted = 0;
		for (let i = tailStart; i < messages.length; i++) {
			if (protectedIndices.has(i)) continue;
			const message = messages[i];
			if (message.role !== "toolResult" || message.isError) continue;
			const text = contentText(message.content);
			if (text.length < LEAN_TAIL_DEMOTE_MIN_CHARS) continue;
			if (text.startsWith(PRUNED_TOOL_MARKER) || text.includes(DEMOTED_TOOL_MARKER)) continue;
			if (message.content.some((block) => block.type === "image")) continue;
			messages[i] = {
				...message,
				content: [{ type: "text", text: this.demotionStub(message.toolName, text.length) }],
			};
			demoted++;
		}
		return demoted;
	}

	private demotionStub(toolName: string, chars: number): string {
		const hint = this.sessionId
			? ` Recover with session_search(query='${toolName || "tool"}', session_id='${this.sessionId.replace(/'/g, "\\'")}')`
			: "";
		return `[${toolName || "tool"}${DEMOTED_TOOL_MARKER} — ${chars} chars preserved in session history.${hint}]`;
	}

	private prunedStub(toolName: string, chars: number, lines: number): string {
		const hint = this.sessionId
			? ` Recover with session_search(query='${toolName || "tool"}', session_id='${this.sessionId.replace(/'/g, "\\'")}')`
			: " Original remains in session history.";
		return `${PRUNED_TOOL_MARKER}: ${toolName || "tool"}, ${chars} chars / ${lines} lines.${hint}]`;
	}

	/**
	 * Deterministic pre-pass: stub old, large, successful tool results outside the
	 * current turn and protected tail. Errors, images, the current turn, and the
	 * protected head/tail are never touched. No model call, no transcript growth.
	 * The caller decides when to run it (a turn boundary or before a request) and
	 * commits the returned projection; this method never mutates persisted history.
	 */
	async pruneToolResults(input: PruneInput): Promise<PruneResult> {
		const messages = input.messages;
		if (messages.length === 0) return { messages, pruned: 0 };

		const nonSystem = nonSystemIndices(messages);
		const headEnd = nonSystem.length <= this.options.protectFirstN ? messages.length : nonSystem[this.options.protectFirstN];

		let turnStart: number;
		if (input.turnStart !== undefined) {
			if (
				!Number.isInteger(input.turnStart) ||
				input.turnStart < 0 ||
				input.turnStart >= messages.length ||
				messages[input.turnStart].role !== "user"
			) {
				// Cannot identify the running turn: fail closed.
				return { messages, pruned: 0 };
			}
			turnStart = input.turnStart;
		} else {
			const lastUser = findLastRealUserIndex(messages);
			turnStart = lastUser >= 0 ? lastUser : messages.length;
		}

		const byCount = Math.max(headEnd, messages.length - this.options.pruneProtectLastN);
		const threshold = this.thresholdState();
		const leanBudget = leanTailBudget(this.contextWindow, threshold.thresholdTokens, this.options);
		let budgetStart = messages.length;
		let accumulated = 0;
		for (let i = messages.length - 1; i >= headEnd; i--) {
			accumulated += estimateTokens(messages[i]);
			if (accumulated > leanBudget) break;
			budgetStart = i;
		}
		const protectedStart = Math.min(byCount, budgetStart, turnStart);
		const minChars = Math.max(this.options.pruneAbsoluteMinChars, this.options.pruneMinResultChars);

		let result: AgentMessage[] | undefined;
		let pruned = 0;
		for (let i = headEnd; i < protectedStart; i++) {
			const message = messages[i];
			if (message.role !== "toolResult" || message.isError) continue;
			if (message.content.some((block) => block.type === "image")) continue;
			const text = contentText(message.content);
			if (text.length < minChars) continue;
			if (text.startsWith(PRUNED_TOOL_MARKER) || text.includes(DEMOTED_TOOL_MARKER)) continue;
			if (!result) result = [...messages];
			result[i] = {
				...message,
				content: [{ type: "text", text: this.prunedStub(message.toolName, text.length, text.split("\n").length) }],
			};
			pruned++;
		}

		if (!result) {
			this.lastToolResultsPruned = 0;
			return { messages, pruned: 0 };
		}
		this.lastToolResultsPruned = pruned;
		this.toolResultsPrunedTotal += pruned;
		this.pendingPruneCount += pruned;
		return { messages: result, pruned };
	}

	getStatus(): CortexContextStatus {
		let settings: CompactionSettings;
		try {
			settings = this.deps.getSettings();
		} catch {
			settings = DEFAULT_COMPACTION_SETTINGS;
		}
		const now = this.now();
		const threshold = this.thresholdState(settings);
		const block = this.blockState(now, false);
		return {
			name: this.name,
			lastPromptTokens: Math.max(0, this.lastPromptTokens),
			contextWindow: this.contextWindow,
			thresholdTokens: threshold.thresholdTokens,
			compressionCount: this.compressionCount,
			...(this.lastMethod ? { lastMethod: this.lastMethod } : {}),
			...(block ? { blockReason: block.reason } : {}),
			engine: "cortex",
			thresholdRatio: threshold.ratio,
			reserveTokens: threshold.reserveTokens,
			promptTokenSource: this.promptTokenSource,
			lastRealUsageTokens: this.lastRealUsageTokens,
			ineffectiveCount: this.ineffectiveCount,
			...(this.cooldownUntil > now ? { cooldownUntil: this.cooldownUntil } : {}),
			...(this.structuralBackoffUntil > now ? { structuralBackoffUntil: this.structuralBackoffUntil } : {}),
			...(this.thrashingUntil > now ? { thrashingUntil: this.thrashingUntil } : {}),
			...(this.lastFailureClass ? { lastFailureClass: this.lastFailureClass } : {}),
			lastToolResultsPruned: this.lastToolResultsPruned,
			toolResultsPrunedTotal: this.toolResultsPrunedTotal,
			guardStatePersisted: Boolean(this.guardStore),
		};
	}
}
