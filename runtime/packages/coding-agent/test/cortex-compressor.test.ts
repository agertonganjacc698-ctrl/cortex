import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, JsonObject, ToolResultMessage, Usage, UserMessage } from "@earendil-works/pi-ai/compat";
import { getModel } from "@earendil-works/pi-ai/compat";
import { describe, expect, it } from "vitest";
import {
	type CompactionPreparation,
	type CompactionResult,
	type CompactionSettings,
	DEFAULT_COMPACTION_SETTINGS,
} from "../src/core/compaction/index.ts";
import {
	ANTI_THRASH_RECOVERY_MS,
	CORTEX_THRESHOLD_RATIO,
	CortexCompressor,
	INEFFECTIVE_TRIP_COUNT,
	leanTailBudget,
	planLeanTail,
	SUMMARY_FAILURE_COOLDOWN_MS,
	SUMMARY_MESSAGE_MAX_CHARS,
	STRUCTURAL_NO_OP_BACKOFF_MS,
	TIMEOUT_COOLDOWN_LADDER_MS,
} from "../src/core/context-engine/cortex-compressor.ts";
import { createContextEngine } from "../src/core/context-engine/index.ts";
import type { LegacyCompactionRequest, LegacyCompressorDeps } from "../src/core/context-engine/legacy-compressor.ts";
import type { CompressionInput } from "../src/core/context-engine/types.ts";

const SETTINGS: CompactionSettings = { ...DEFAULT_COMPACTION_SETTINGS };
const MODEL = getModel("anthropic", "claude-sonnet-4-5")!;
const CONTEXT_WINDOW = 128_000;

function usage(totalTokens: number): Usage {
	return {
		input: totalTokens,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function user(text: string, timestamp = 1): UserMessage {
	return { role: "user", content: text, timestamp };
}

function assistant(text: string, timestamp = 2): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: usage(10),
		stopReason: "stop",
		timestamp,
	};
}

function assistantToolCall(name: string, toolCallId: string, args: JsonObject, timestamp = 2): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id: toolCallId, name, arguments: args }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: usage(10),
		stopReason: "toolUse",
		timestamp,
	};
}

function toolResult(
	toolName: string,
	text: string,
	isError = false,
	toolCallId = "call-1",
	timestamp = 3,
): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		isError,
		timestamp,
	};
}

function preparation(
	messagesToSummarize: AgentMessage[],
	tokensBefore: number,
	previousSummary?: string,
): CompactionPreparation {
	return {
		firstKeptEntryId: "entry-keep",
		messagesToSummarize,
		turnPrefixMessages: [],
		isSplitTurn: false,
		tokensBefore,
		...(previousSummary ? { previousSummary } : {}),
		fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
		settings: SETTINGS,
	};
}

function summaryResult(summary: string, tokensBefore: number, usageValue?: Usage): CompactionResult {
	return {
		summary,
		firstKeptEntryId: "entry-keep",
		tokensBefore,
		...(usageValue ? { usage: usageValue } : {}),
	};
}

interface TestEngine {
	engine: CortexCompressor;
	requests: LegacyCompactionRequest[];
}

function createEngine(
	compact: (request: LegacyCompactionRequest) => Promise<CompactionResult>,
	options: ConstructorParameters<typeof CortexCompressor>[1] = {},
	settings: CompactionSettings = SETTINGS,
): TestEngine {
	const requests: LegacyCompactionRequest[] = [];
	const deps: LegacyCompressorDeps = {
		getSettings: () => settings,
		compact: async (request) => {
			requests.push(request);
			return compact(request);
		},
	};
	return { engine: new CortexCompressor(deps, options), requests };
}

function start(engine: CortexCompressor, sessionId = "session-1"): void {
	engine.onSessionStart({ sessionId, contextWindow: CONTEXT_WINDOW, model: `${MODEL.provider}/${MODEL.id}` });
}

function input(overrides: Partial<CompressionInput> = {}): CompressionInput {
	return {
		messages: [],
		currentTokens: 80_000,
		contextWindow: CONTEXT_WINDOW,
		phase: "preflight",
		...overrides,
	};
}

describe("CortexCompressor threshold policy", () => {
	it("uses the Cortex 0.60 ratio on the usable window and reserves output tokens", () => {
		const { engine } = createEngine(async () => summaryResult("unused", 0));
		start(engine);

		// (128_000 - 16_384) * 0.60 = 66_969.6 -> 66_969
		expect(engine.shouldCompress(input({ currentTokens: 66_969 })).should).toBe(false);
		expect(engine.shouldCompress(input({ currentTokens: 66_970 }))).toEqual({ should: true, reason: "threshold" });
		expect(engine.getStatus()).toMatchObject({
			name: "cortex",
			contextWindow: CONTEXT_WINDOW,
			thresholdTokens: 66_969,
			thresholdRatio: CORTEX_THRESHOLD_RATIO,
			reserveTokens: SETTINGS.reserveTokens,
			guardStatePersisted: false,
		});
	});

	it("raises the ratio to 0.75 below 128K but not at 128K", () => {
		const { engine } = createEngine(async () => summaryResult("unused", 0));
		const small = { ...SETTINGS, reserveTokens: 0 };
		engine.onSessionStart({ sessionId: "s", contextWindow: 64_000, model: "test/model" });
		expect(
			engine.shouldCompress({
				messages: [],
				currentTokens: 47_999,
				contextWindow: 64_000,
				phase: "post_response",
			}).should,
		).toBe(false);
		expect(
			engine.shouldCompress({
				messages: [],
				currentTokens: 48_000,
				contextWindow: 64_000,
				phase: "post_response",
			}).should,
		).toBe(true);
		expect(engine.getStatus().thresholdRatio).toBe(0.75);

		const atBoundary = new CortexCompressor({ getSettings: () => small, compact: async () => summaryResult("x", 0) });
		atBoundary.onSessionStart({ sessionId: "s", contextWindow: 128_000, model: "test/model" });
		expect(atBoundary.getStatus().thresholdRatio).toBe(CORTEX_THRESHOLD_RATIO);
	});

	it("applies the longest per-model substring override", () => {
		const { engine } = createEngine(async () => summaryResult("unused", 0), {
			modelThresholds: { claude: 0.5, "claude-sonnet-4-5": 0.7 },
		});
		start(engine);
		// The longest matching key wins: "claude-sonnet-4-5" (0.7) over "claude" (0.5).
		expect(engine.getStatus().thresholdRatio).toBe(0.7);
		expect(engine.getStatus().thresholdTokens).toBe(Math.floor((CONTEXT_WINDOW - SETTINGS.reserveTokens) * 0.7));
	});

	it("uses real provider usage when the caller has no current estimate", () => {
		const { engine } = createEngine(async () => summaryResult("unused", 0));
		start(engine);
		engine.updateFromResponse(usage(70_000));
		expect(engine.shouldCompress(input({ currentTokens: 0 })).should).toBe(true);
		expect(engine.getStatus()).toMatchObject({
			lastPromptTokens: 70_000,
			lastRealUsageTokens: 70_000,
			promptTokenSource: "usage",
		});
	});

	it("lets force bypass threshold and disabled settings, and reports the phase reason", () => {
		const disabled = { ...SETTINGS, enabled: false };
		const { engine } = createEngine(async () => summaryResult("unused", 0), {}, disabled);
		start(engine);
		expect(engine.shouldCompress(input({ currentTokens: 1 })).should).toBe(false);
		expect(engine.shouldCompress(input({ currentTokens: 1, phase: "manual", force: true }))).toEqual({
			should: true,
			reason: "manual",
		});
		expect(engine.shouldCompress(input({ currentTokens: 1, phase: "overflow", force: true }))).toEqual({
			should: true,
			reason: "overflow",
		});
	});
});

describe("CortexCompressor lean tail", () => {
	it("computes the 2.5% budget with the 10K-25K clamp and context cap", () => {
		expect(leanTailBudget(128_000, 66_969)).toBe(10_000);
		expect(leanTailBudget(1_000_000, 590_169)).toBe(25_000);
		// 20% of an 8K window caps the 10K floor.
		expect(leanTailBudget(8_000, 6_000)).toBe(1_600);
	});

	it("keeps at least the last real user message and never starts on a tool result", () => {
		const filler = "x".repeat(2_000);
		const messages: AgentMessage[] = [];
		messages.push(user("head user")); // 0
		messages.push(assistant("head assistant")); // 1
		messages.push(user("head user 2")); // 2
		messages.push(user(filler)); // 3
		messages.push(assistant(filler)); // 4
		messages.push(user(filler)); // 5
		messages.push(assistantToolCall("bash", "call-7", { command: "npm test" })); // 6
		messages.push(toolResult("bash", filler, false, "call-7")); // 7
		messages.push(assistant(filler)); // 8
		messages.push(user(filler)); // 9
		messages.push(assistant(filler)); // 10
		messages.push(user(filler)); // 11
		messages.push(assistant(filler)); // 12
		messages.push(user("last real user")); // 13
		messages.push(assistant(filler)); // 14

		const plan = planLeanTail(messages, 8_000, 6_000);
		expect(plan.protectedHeadEnd).toBe(3);
		expect(plan.startIndex).toBeLessThanOrEqual(13);
		expect(plan.startIndex).toBeGreaterThanOrEqual(plan.protectedHeadEnd);
		expect(messages[plan.startIndex].role).not.toBe("toolResult");
		expect(plan.tailTokens).toBeGreaterThan(0);
	});

	it("aligns a budget cut that lands on a tool result back to its assistant call", () => {
		const filler = "y".repeat(4_000);
		const messages: AgentMessage[] = [
			user("head"), // 0
			assistant("head"), // 1
			user("head2"), // 2
			user(filler), // 3
			assistant(filler), // 4
			user(filler), // 5
			assistantToolCall("read", "call-7", { path: "src/core/foo.ts" }), // 6
			toolResult("read", filler, false, "call-7"), // 7
			assistant(filler), // 8
			user(filler), // 9
			assistant(filler), // 10
			user(filler), // 11
			assistant(filler), // 12
			user(filler), // 13
			assistant(filler), // 14
		];
		const plan = planLeanTail(messages, 8_000, 6_000);
		// The count floor starts at index 7 (a tool result); alignment includes its call.
		expect(plan.startIndex).toBeLessThanOrEqual(7);
		expect(messages[plan.startIndex].role).not.toBe("toolResult");
	});
});

describe("CortexCompressor tool-result prune", () => {
	function pruneFixture(): AgentMessage[] {
		const big = "z".repeat(40_000);
		return [
			user("old turn"), // 0
			assistantToolCall("bash", "c1", { command: "old" }), // 1
			toolResult("bash", big, false, "c1"), // 2 protected head
			toolResult("read", big, false, "c1b"), // 3 eligible
			user("more"), // 4
			assistantToolCall("read", "c2", { path: "src/core/foo.ts" }), // 5
			toolResult("read", big, false, "c2"), // 6 eligible
			toolResult("bash", "Error: boom", true, "c3"), // 7 error
			assistant("current"), // 8
			user("current turn"), // 9 turn start
			assistantToolCall("bash", "c4", { command: "npm test" }), // 10
			toolResult("bash", big, false, "c4"), // 11 current turn
		];
	}

	it("prunes old large successful results but keeps errors and the current turn", async () => {
		const { engine } = createEngine(async () => summaryResult("unused", 0), {
			pruneProtectLastN: 2,
			pruneMinResultChars: 500,
		});
		start(engine, "session-1");
		const messages = pruneFixture();

		const result = await engine.pruneToolResults({
			messages,
			currentTokens: 90_000,
			coldCache: true,
			turnStart: 9,
		});

		expect(result.pruned).toBe(2);
		expect((result.messages[3] as ToolResultMessage).content).toEqual([
			expect.objectContaining({ type: "text", text: expect.stringContaining("Old tool output cleared") }),
		]);
		expect((result.messages[6] as ToolResultMessage).content).toEqual([
			expect.objectContaining({ text: expect.stringContaining("session_search") }),
		]);
		expect((result.messages[7] as ToolResultMessage).content).toEqual(
			(messages[7] as ToolResultMessage).content,
		);
		expect((result.messages[11] as ToolResultMessage).content).toEqual(
			(messages[11] as ToolResultMessage).content,
		);
		expect(result.messages).not.toBe(messages);
		expect(engine.getStatus().lastToolResultsPruned).toBe(2);
	});

	it("fails closed when the turn start does not name a user row", async () => {
		const { engine } = createEngine(async () => summaryResult("unused", 0), { pruneProtectLastN: 2 });
		const messages = pruneFixture();
		expect((await engine.pruneToolResults({ messages, currentTokens: 1, coldCache: false, turnStart: 8 })).pruned).toBe(0);
		expect(
			(await engine.pruneToolResults({ messages, currentTokens: 1, coldCache: false, turnStart: messages.length })).pruned,
		).toBe(0);
	});

	it("omits the session_search pointer when no session id is available", async () => {
		const { engine } = createEngine(async () => summaryResult("unused", 0), {
			pruneProtectLastN: 2,
			pruneMinResultChars: 500,
		});
		const result = await engine.pruneToolResults({
			messages: pruneFixture(),
			currentTokens: 90_000,
			coldCache: true,
			turnStart: 9,
		});
		expect(result.pruned).toBe(2);
		expect((result.messages[3] as ToolResultMessage).content).toEqual([
			expect.objectContaining({ text: expect.stringContaining("Original remains in session history") }),
		]);
	});
});

describe("CortexCompressor summary and fallback", () => {
	function summaryFixture(): { messages: AgentMessage[]; prepared: CompactionPreparation } {
		const goal = user("Implement src/core/foo.ts and run `npm test` to verify it.");
		const failing = toolResult("bash", "TypeError: boom\n    at run (src/core/foo.ts:10)", true, "c1");
		const kept = user("Also update the changelog.");
		return {
			messages: [goal, failing, kept],
			prepared: preparation([goal, failing], 3_000),
		};
	}

	it("reuses the injected compact path and appends anchors plus a recovery pointer", async () => {
		const { engine, requests } = createEngine(async (request) =>
			summaryResult("## Goal\nImplement the feature.", request.preparation.tokensBefore, usage(12)),
		);
		start(engine, "session-42");
		const { messages, prepared } = summaryFixture();

		const result = await engine.compress(
			input({ messages, currentTokens: prepared.tokensBefore, phase: "manual", force: true, model: MODEL, preparation: prepared }),
		);

		expect(requests).toHaveLength(1);
		expect(requests[0].focusTopic).toContain("Errors & Fixes");
		expect(requests[0].preparation.messagesToSummarize).toHaveLength(2);
		expect(result.method).toBe("llm");
		expect(result.tokensAfter).toBeLessThan(result.tokensBefore);
		expect(result.summary).toContain("## Anchor Index (mechanically extracted, exact)");
		expect(result.summary).toContain("src/core/foo.ts");
		expect(result.summary).toContain("npm test");
		expect(result.summary).toContain("TypeError: boom");
		expect(result.summary).toContain("## Context Recovery");
		expect(result.summary).toContain("session-42");
		expect(result.messages.some((message) => message.role === "compactionSummary")).toBe(true);
		expect(result.messages).toContain(messages[2]);
		expect(result.messages).not.toContain(messages[0]);
		expect(engine.getStatus()).toMatchObject({ compressionCount: 1, lastMethod: "llm" });
	});

	it("builds a deterministic fallback with goal, errors, files, next steps, and recent users", async () => {
		const { engine } = createEngine(async () => {
			throw new Error("request timed out");
		});
		start(engine, "session-7");
		const { messages, prepared } = summaryFixture();

		const result = await engine.compress(
			input({ messages, currentTokens: prepared.tokensBefore, phase: "manual", force: true, model: MODEL, preparation: prepared }),
		);

		expect(result.method).toBe("deterministic_fallback");
		expect(result.tokensAfter).toBeLessThan(result.tokensBefore);
		expect(result.summary).toContain("## Goal");
		expect(result.summary).toContain("## Constraints & Preferences");
		expect(result.summary).toContain("## Progress");
		expect(result.summary).toContain("## Key Decisions");
		expect(result.summary).toContain("## Errors & Fixes");
		expect(result.summary).toContain("TypeError: boom");
		expect(result.summary).toContain("## Relevant Files");
		expect(result.summary).toContain("src/core/foo.ts");
		expect(result.summary).toContain("## Next Steps");
		expect(result.summary).toContain("## Recent User Messages");
		expect(result.summary).toContain("Implement src/core/foo.ts");
		expect(result.summary).toContain("## Context Recovery");
		expect(engine.getStatus()).toMatchObject({
			lastMethod: "deterministic_fallback",
			lastFailureClass: "timeout",
			blockReason: "cooldown",
		});
	});

	it("treats an empty summary as a failure and uses the fallback", async () => {
		const { engine } = createEngine(async () => summaryResult("   ", 3_000));
		start(engine);
		const { messages, prepared } = summaryFixture();
		const result = await engine.compress(
			input({ messages, currentTokens: prepared.tokensBefore, phase: "manual", force: true, model: MODEL, preparation: prepared }),
		);
		expect(result.method).toBe("deterministic_fallback");
		expect(engine.getStatus().lastFailureClass).toBe("empty");
	});

	it("rejects a commit that would grow the transcript and returns the original projection", async () => {
		const { engine } = createEngine(async () => summaryResult("s", 100), { fallbackMaxChars: 100 });
		start(engine);
		const tiny = user("tiny old");
		const hugeKept = user("k".repeat(40_000));
		const messages = [tiny, hugeKept];
		const prepared = preparation([tiny], 100);

		const result = await engine.compress(
			input({ messages, currentTokens: 100, phase: "manual", force: true, model: MODEL, preparation: prepared }),
		);

		expect(result.method).toBe("none");
		expect(result.messages).toBe(messages);
		expect(result.tokensAfter).toBe(result.tokensBefore);
		expect(result.details).toMatchObject({ method: "none", failureClass: "no_reduction" });
		expect(engine.getStatus().lastMethod).toBe("none");
	});

	it("bounds oversized summary input without dropping records", async () => {
		let captured: LegacyCompactionRequest | undefined;
		const { engine } = createEngine(async (request) => {
			captured = request;
			return summaryResult("## Goal\nCompacted.", request.preparation.tokensBefore);
		});
		start(engine);
		const huge = user("z".repeat(200_000));
		const kept = user("keep me");
		const prepared = preparation([huge], 60_000);

		const result = await engine.compress(
			input({
				messages: [huge, kept],
				currentTokens: 60_000,
				phase: "manual",
				force: true,
				model: MODEL,
				preparation: prepared,
			}),
		);

		expect(result.method).toBe("llm");
		const bounded = captured?.preparation.messagesToSummarize[0] as UserMessage;
		expect(bounded).not.toBe(huge);
		expect(bounded.content.length).toBeLessThan(SUMMARY_MESSAGE_MAX_CHARS * 2);
		expect(captured?.preparation.messagesToSummarize).toHaveLength(1);
	});
});

describe("CortexCompressor anti-thrash", () => {
	function riggedClock(): { options: { now: () => number }; advance: (ms: number) => void } {
		let now = 1_000_000;
		return {
			options: { now: () => now },
			advance: (ms) => {
				now += ms;
			},
		};
	}

	it("trips after two ineffective compactions, probes after 300s, and re-trips", async () => {
		const clock = riggedClock();
		const { engine } = createEngine(
			async () => summaryResult("s", 1_100),
			clock.options,
		);
		start(engine);
		// Summarizing one tiny row while a large kept row remains reduces tokens by <10% and
		// does not reduce the message count: both conditions make the pass ineffective.
		const tiny = user("a");
		const kept = user("b".repeat(4_000));
		const messages = [tiny, kept];
		const prepared = preparation([tiny], 1_100);
		const compressionInput = input({
			messages,
			currentTokens: 1_100,
			phase: "post_response",
			model: MODEL,
			preparation: prepared,
		});

		expect((await engine.compress(compressionInput)).method).toBe("llm");
		expect(engine.getStatus().ineffectiveCount).toBe(1);
		expect((await engine.compress(compressionInput)).method).toBe("llm");
		expect(engine.getStatus().ineffectiveCount).toBe(2);
		expect(engine.shouldCompress(input())).toMatchObject({ should: false, blockReason: "ineffective" });
		expect(engine.shouldCompress(input({ phase: "manual", force: true })).should).toBe(true);

		clock.advance(ANTI_THRASH_RECOVERY_MS + 1);
		expect(engine.shouldCompress(input())).toEqual({ should: true, reason: "threshold" });
		expect(engine.getStatus().ineffectiveCount).toBe(INEFFECTIVE_TRIP_COUNT - 1);

		// The probe is ineffective too and re-trips the breaker immediately.
		await engine.compress(compressionInput);
		expect(engine.shouldCompress(input())).toMatchObject({ should: false, blockReason: "ineffective" });
	});

	it("backs off 300s after a structural no-op without counting a strike", async () => {
		const clock = riggedClock();
		const { engine } = createEngine(async () => summaryResult("unused", 0), clock.options);
		start(engine);
		const prepared = preparation([], 500);
		const result = await engine.compress(
			input({ messages: [user("nothing to summarize")], currentTokens: 500, phase: "manual", force: true, model: MODEL, preparation: prepared }),
		);
		expect(result.method).toBe("none");
		expect(engine.getStatus().ineffectiveCount).toBe(0);
		expect(engine.shouldCompress(input())).toMatchObject({ should: false, blockReason: "structural" });
		clock.advance(STRUCTURAL_NO_OP_BACKOFF_MS + 1);
		expect(engine.shouldCompress(input()).should).toBe(true);
	});

	it("uses a flat 600s cooldown for summary failures and lets manual force bypass it", async () => {
		const clock = riggedClock();
		const { engine } = createEngine(async () => {
			throw new Error("provider returned an invalid response");
		}, clock.options);
		start(engine);
		const first = user("g".repeat(20_000));
		const second = user("h".repeat(20_000));
		const kept = user("latest");
		const messages = [first, second, kept];
		const prepared = preparation([first, second], 10_000);
		const compressionInput = input({
			messages,
			currentTokens: 10_000,
			phase: "manual",
			force: true,
			model: MODEL,
			preparation: prepared,
		});

		const result = await engine.compress(compressionInput);
		expect(result.method).toBe("deterministic_fallback");
		const status = engine.getStatus();
		expect(status.blockReason).toBe("cooldown");
		expect(status.cooldownUntil! - clock.options.now()).toBe(SUMMARY_FAILURE_COOLDOWN_MS);
		expect(engine.shouldCompress(input())).toMatchObject({ should: false, blockReason: "cooldown" });
		expect(engine.shouldCompress(input({ phase: "manual", force: true })).should).toBe(true);

		clock.advance(SUMMARY_FAILURE_COOLDOWN_MS - 1);
		expect(engine.shouldCompress(input()).should).toBe(false);
		clock.advance(2);
		expect(engine.shouldCompress(input()).should).toBe(true);
	});

	it("escalates timeout cooldowns 60s -> 300s -> 900s", async () => {
		const clock = riggedClock();
		const { engine } = createEngine(async () => {
			throw new Error("request timed out");
		}, clock.options);
		start(engine);
		const first = user("g".repeat(20_000));
		const second = user("h".repeat(20_000));
		const kept = user("latest");
		const messages = [first, second, kept];
		const prepared = preparation([first, second], 10_000);
		const compressionInput = input({
			messages,
			currentTokens: 10_000,
			phase: "manual",
			force: true,
			model: MODEL,
			preparation: prepared,
		});

		const expected = [60_000, 300_000, 900_000];
		for (const cooldown of expected) {
			await engine.compress(compressionInput);
			expect(engine.getStatus().cooldownUntil! - clock.options.now()).toBe(cooldown);
			clock.advance(cooldown + 1);
		}
		expect(TIMEOUT_COOLDOWN_LADDER_MS).toEqual(expected);
	});
});

describe("Cortex context engine factory", () => {
	const deps: LegacyCompressorDeps = {
		getSettings: () => SETTINGS,
		compact: async () => summaryResult("legacy", 1),
	};

	it("returns CortexCompressor for the cortex engine and legacy by default", () => {
		expect(createContextEngine({ engine: "legacy", legacy: deps }).name).toBe("legacy");
		expect(createContextEngine({ engine: "cortex", legacy: deps }).name).toBe("cortex");
	});

	it("uses a custom Cortex factory when supplied", () => {
		const custom = createContextEngine({ engine: "legacy", legacy: deps });
		expect(createContextEngine({ engine: "cortex", legacy: deps, cortex: () => custom })).toBe(custom);
	});

	it("falls back to legacy when Cortex construction throws", () => {
		const engine = createContextEngine({
			engine: "cortex",
			legacy: deps,
			cortex: () => {
				throw new Error("construction failed");
			},
		});
		expect(engine.name).toBe("legacy");
	});

	it("passes Cortex options through the default factory", () => {
		const engine = createContextEngine({ engine: "cortex", legacy: deps, cortexOptions: { thresholdRatio: 0.7 } });
		engine.onSessionStart({ sessionId: "s", contextWindow: CONTEXT_WINDOW, model: "test/model" });
		expect(engine.getStatus()).toMatchObject({ thresholdRatio: 0.7 });
	});
});

describe("CortexCompressor status", () => {
	it("reports engine name, tokens, threshold, count, method, and block reason", async () => {
		const { engine } = createEngine(async () => {
			throw new Error("boom");
		});
		start(engine, "session-status");
		engine.updateFromResponse(usage(12_345));
		expect(engine.getStatus()).toMatchObject({
			name: "cortex",
			lastPromptTokens: 12_345,
			lastRealUsageTokens: 12_345,
			promptTokenSource: "usage",
			compressionCount: 0,
		});

		const goal = user("g".repeat(20_000));
		const kept = user("keep");
		const messages = [goal, kept];
		const prepared = preparation([goal], 10_000);
		await engine.compress(
			input({ messages, currentTokens: 10_000, phase: "manual", force: true, model: MODEL, preparation: prepared }),
		);
		expect(engine.getStatus()).toMatchObject({
			compressionCount: 1,
			lastMethod: "deterministic_fallback",
			lastFailureClass: "summary",
			blockReason: "cooldown",
			guardStatePersisted: false,
		});
	});
});
