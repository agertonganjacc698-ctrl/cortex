/**
 * ContextEngine seam for context-window management.
 *
 * The interface mirrors the contract in docs/AGENT-REFORM-WIRING.md section 2.
 * `LegacyCompressor` keeps the existing compaction behavior; later engines can
 * implement pruning, context selection, anti-thrash, and telemetry policies.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Model, Usage } from "@earendil-works/pi-ai/compat";
import type { CompactionPreparation } from "../compaction/index.ts";

/** Engine selected by `compaction.engine`. */
export type CompactionEngine = "legacy" | "cortex";

/** What triggered a compression attempt. */
export type CompressionReason = "threshold" | "manual" | "overflow";

/** Where in the request lifecycle the decision is made. */
export type CompressionPhase = "preflight" | "post_response" | "manual" | "overflow";

/** How the summary was produced. */
export type CompressionMethod = "llm" | "deterministic_fallback" | "none";

/** Why an engine refused to compress even though a threshold was crossed. */
export type CompressionBlockReason = "cooldown" | "ineffective" | "structural" | "thrashing";

export interface CompressionDecision {
	should: boolean;
	reason?: CompressionReason;
	blockReason?: CompressionBlockReason;
	detail?: string;
}

export interface CompressionInput {
	messages: AgentMessage[];
	currentTokens: number;
	contextWindow: number;
	phase: CompressionPhase;
	focusTopic?: string;
	force?: boolean;
	signal?: AbortSignal;
	/**
	 * Model selected by the session for this compression. Session-backed engines use it to
	 * reuse the session's summarization auth and per-model compaction settings; other engines
	 * may ignore it.
	 */
	model?: Model<any>;
	/**
	 * Compaction plan prepared by the session from its session entries. The legacy adapter
	 * reuses it verbatim; other engines may ignore it.
	 */
	preparation?: CompactionPreparation;
}

export interface CompressionResult {
	messages: AgentMessage[];
	summary: string;
	firstKeptEntryId?: string;
	tokensBefore: number;
	tokensAfter: number;
	method: CompressionMethod;
	usage?: Usage;
	details?: unknown;
}

export interface PruneInput {
	messages: AgentMessage[];
	currentTokens: number;
	coldCache: boolean;
	turnStart?: number;
}

export interface PruneResult {
	messages: AgentMessage[];
	pruned: number;
}

export interface SelectContextInput {
	requestMessages: AgentMessage[];
	conversationMessages: AgentMessage[];
	budgetTokens: number;
}

export interface TurnCompleteInput {
	messages: AgentMessage[];
	usage?: Usage;
	turnId?: string;
	failed?: boolean;
	interrupted?: boolean;
}

export interface SessionStartContext {
	sessionId: string;
	contextWindow: number;
	model: string;
}

export interface SessionEndContext {
	sessionId: string;
	messages: AgentMessage[];
}

export interface ContextStatus {
	name: string;
	lastPromptTokens: number;
	contextWindow: number;
	thresholdTokens: number;
	compressionCount: number;
	lastMethod?: string;
	blockReason?: string;
}

export interface ContextEngine {
	readonly name: string;
	updateFromResponse(usage: Usage): void;
	shouldCompress(input: CompressionInput): CompressionDecision;
	compress(input: CompressionInput): Promise<CompressionResult>;
	pruneToolResults?(input: PruneInput): Promise<PruneResult>;
	selectContext?(input: SelectContextInput): AgentMessage[] | null;
	onTurnComplete?(input: TurnCompleteInput): void;
	onSessionStart?(input: SessionStartContext): void;
	onSessionEnd?(input: SessionEndContext): void;
	getStatus(): ContextStatus;
}
