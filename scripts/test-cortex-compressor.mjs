/**
 * Self-contained checks for the Cortex ContextEngine (WP-1b).
 *
 * The runtime package's vitest/tsc installs are broken (missing native
 * rolldown/typescript bindings), so this script imports the source TypeScript
 * directly with Node's type stripping. The mirrored vitest suite lives in
 * runtime/packages/coding-agent/test/cortex-compressor.test.ts.
 *
 * Run from the repository root: node --test scripts/test-cortex-compressor.mjs
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
	createAssistantMessageEventStream,
	fauxAssistantMessage,
} from "../runtime/packages/ai/src/index.ts";
import {
	CORTEX_THRESHOLD_RATIO,
	CortexCompressor,
	computeThresholdTokens,
	INEFFECTIVE_TRIP_COUNT,
	leanTailBudget,
	planLeanTail,
	SUMMARY_FAILURE_COOLDOWN_MS,
	STRUCTURAL_NO_OP_BACKOFF_MS,
	TIMEOUT_COOLDOWN_LADDER_MS,
} from "../runtime/packages/coding-agent/src/core/context-engine/cortex-compressor.ts";
import { createContextEngine } from "../runtime/packages/coding-agent/src/core/context-engine/index.ts";
import { createHarness } from "../runtime/packages/coding-agent/test/suite/harness.ts";

const SETTINGS = { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 };
const WINDOW = 128000;

function usage(totalTokens) {
	return {
		input: totalTokens,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function user(text, timestamp = 1) {
	return { role: "user", content: text, timestamp };
}

function assistant(text, timestamp = 2) {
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

function assistantTool(name, id, args, timestamp = 2) {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name, arguments: args }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: usage(10),
		stopReason: "toolUse",
		timestamp,
	};
}

function toolResult(toolName, text, isError = false, toolCallId = "call-1", timestamp = 3) {
	return { role: "toolResult", toolCallId, toolName, content: [{ type: "text", text }], isError, timestamp };
}

function preparation(messagesToSummarize, tokensBefore, previousSummary) {
	return {
		firstKeptEntryId: "entry-keep",
		messagesToSummarize,
		turnPrefixMessages: [],
		isSplitTurn: false,
		tokensBefore,
		...(previousSummary ? { previousSummary } : {}),
		fileOps: { read: new Set(), written: new Set(), edited: new Set() },
		settings: SETTINGS,
	};
}

const MODEL = { provider: "anthropic", id: "claude-sonnet-4-5", contextWindow: WINDOW };

function harness(compact, options = {}, settings = SETTINGS) {
	const requests = [];
	const engine = new CortexCompressor(
		{
			getSettings: () => settings,
			compact: async (request) => {
				requests.push(request);
				return compact(request);
			},
		},
		options,
	);
	return { engine, requests };
}

function start(engine, sessionId = "session-1") {
	engine.onSessionStart({ sessionId, contextWindow: WINDOW, model: "anthropic/claude-sonnet-4-5" });
}

function compressionInput(overrides = {}) {
	return {
		messages: [],
		currentTokens: 80000,
		contextWindow: WINDOW,
		phase: "preflight",
		...overrides,
	};
}

test("threshold: 0.60 of the usable window, reserve respected, small-window floor", () => {
	assert.equal(
		computeThresholdTokens({
			contextWindow: WINDOW,
			reserveTokens: SETTINGS.reserveTokens,
			ratio: CORTEX_THRESHOLD_RATIO,
			smallWindowTokens: 128000,
			smallWindowThresholdRatio: 0.75,
		}).thresholdTokens,
		66969,
	);
	assert.equal(
		computeThresholdTokens({
			contextWindow: 64000,
			reserveTokens: 0,
			ratio: 0.6,
			smallWindowTokens: 128000,
			smallWindowThresholdRatio: 0.75,
		}).thresholdTokens,
		48000,
	);
	assert.equal(
		computeThresholdTokens({
			contextWindow: 128000,
			reserveTokens: 65536,
			ratio: 0.6,
			smallWindowTokens: 128000,
			smallWindowThresholdRatio: 0.75,
		}).thresholdTokens,
		37478,
	);

	const { engine } = harness(async () => ({ summary: "unused", firstKeptEntryId: "k", tokensBefore: 0 }));
	start(engine);
	assert.equal(engine.shouldCompress(compressionInput({ currentTokens: 66969 })).should, false);
	assert.deepEqual(engine.shouldCompress(compressionInput({ currentTokens: 66970 })), {
		should: true,
		reason: "threshold",
	});
	assert.equal(engine.getStatus().thresholdRatio, 0.6);
	assert.equal(engine.getStatus().thresholdTokens, 66969);
});

test("threshold: real provider usage wins when no current estimate is passed", () => {
	const { engine } = harness(async () => ({ summary: "unused", firstKeptEntryId: "k", tokensBefore: 0 }));
	start(engine);
	engine.updateFromResponse(usage(70000));
	assert.equal(engine.shouldCompress(compressionInput({ currentTokens: 0 })).should, true);
	assert.equal(engine.getStatus().promptTokenSource, "usage");
	assert.equal(engine.getStatus().lastRealUsageTokens, 70000);
});

test("lean tail: budget clamp, head protection, last user kept, no tool-result start", () => {
	assert.equal(leanTailBudget(128000, 66969), 10000);
	assert.equal(leanTailBudget(1000000, 590169), 25000);
	assert.equal(leanTailBudget(8000, 6000), 1600);

	const filler = "x".repeat(2000);
	const messages = [
		user("head"),
		assistant("head"),
		user("head2"),
		user(filler),
		assistant(filler),
		user(filler),
		assistantTool("bash", "call-7", { command: "npm test" }),
		toolResult("bash", filler, false, "call-7"),
		assistant(filler),
		user(filler),
		assistant(filler),
		user(filler),
		assistant(filler),
		user("last real user"),
		assistant(filler),
	];
	const plan = planLeanTail(messages, 8000, 6000);
	assert.equal(plan.protectedHeadEnd, 3);
	assert.ok(plan.startIndex >= plan.protectedHeadEnd);
	assert.ok(plan.startIndex <= 13, "last real user message must stay in the tail");
	assert.notEqual(messages[plan.startIndex].role, "toolResult");
	assert.ok(plan.tailTokens > 0);
});

test("prune: old large results stubbed, errors and current turn untouched", async () => {
	const big = "z".repeat(40000);
	const messages = [
		user("old turn"),
		assistantTool("bash", "c1", { command: "old" }),
		toolResult("bash", big, false, "c1"),
		toolResult("read", big, false, "c1b"),
		user("more"),
		assistantTool("read", "c2", { path: "src/core/foo.ts" }),
		toolResult("read", big, false, "c2"),
		toolResult("bash", "Error: boom", true, "c3"),
		assistant("current"),
		user("current turn"),
		assistantTool("bash", "c4", { command: "npm test" }),
		toolResult("bash", big, false, "c4"),
	];
	const { engine } = harness(async () => ({ summary: "x", firstKeptEntryId: "k", tokensBefore: 0 }), {
		pruneProtectLastN: 2,
		pruneMinResultChars: 500,
	});
	start(engine, "session-1");

	const result = await engine.pruneToolResults({
		messages,
		currentTokens: 90000,
		coldCache: true,
		turnStart: 9,
	});
	assert.equal(result.pruned, 2);
	assert.match(result.messages[3].content[0].text, /Old tool output cleared/);
	assert.match(result.messages[6].content[0].text, /session_search/);
	assert.equal(result.messages[7].content[0].text, "Error: boom");
	assert.equal(result.messages[11].content[0].text, big);
	assert.equal(engine.getStatus().lastToolResultsPruned, 2);

	// A turnStart that does not name a user row fails closed.
	assert.equal(
		(await engine.pruneToolResults({ messages, currentTokens: 1, coldCache: false, turnStart: 8 })).pruned,
		0,
	);
});

test("summary path: injected compact, mechanical anchors, session_search pointer", async () => {
	const goal = user("Implement src/core/foo.ts and run `npm test` to verify it.");
	const failing = toolResult("bash", "TypeError: boom\n    at run (src/core/foo.ts:10)", true, "c1");
	const kept = user("Also update the changelog.");
	const messages = [goal, failing, kept];
	const prepared = preparation([goal, failing], 3000);
	const { engine, requests } = harness(async (request) => ({
		summary: "## Goal\nImplement the feature.",
		firstKeptEntryId: "entry-keep",
		tokensBefore: request.preparation.tokensBefore,
		usage: usage(12),
	}));
	start(engine, "session-42");

	const result = await engine.compress(
		compressionInput({
			messages,
			currentTokens: 3000,
			phase: "manual",
			force: true,
			model: MODEL,
			preparation: prepared,
		}),
	);

	assert.equal(requests.length, 1);
	assert.match(requests[0].focusTopic, /Errors & Fixes/);
	assert.equal(result.method, "llm");
	assert.ok(result.tokensAfter < result.tokensBefore);
	assert.match(result.summary, /## Anchor Index/);
	assert.match(result.summary, /src\/core\/foo\.ts/);
	assert.match(result.summary, /npm test/);
	assert.match(result.summary, /TypeError: boom/);
	assert.match(result.summary, /## Context Recovery/);
	assert.match(result.summary, /session-42/);
	assert.equal(engine.getStatus().compressionCount, 1);
	assert.equal(engine.getStatus().lastMethod, "llm");
});

test("fallback: deterministic anchors survive a summary failure", async () => {
	const goal = user("Implement src/core/foo.ts and run `npm test` to verify it.");
	const failing = toolResult("bash", "TypeError: boom", true, "c1");
	const kept = user("Also update the changelog.");
	const messages = [goal, failing, kept];
	const prepared = preparation([goal, failing], 3000);
	const { engine } = harness(async () => {
		throw new Error("request timed out");
	});
	start(engine, "session-7");

	const result = await engine.compress(
		compressionInput({
			messages,
			currentTokens: 3000,
			phase: "manual",
			force: true,
			model: MODEL,
			preparation: prepared,
		}),
	);

	assert.equal(result.method, "deterministic_fallback");
	assert.ok(result.tokensAfter < result.tokensBefore);
	for (const marker of [
		"## Goal",
		"## Constraints & Preferences",
		"## Progress",
		"## Key Decisions",
		"## Errors & Fixes",
		"TypeError: boom",
		"## Relevant Files",
		"src/core/foo.ts",
		"## Next Steps",
		"## Recent User Messages",
		"Implement src/core/foo.ts",
		"## Context Recovery",
	]) {
		assert.ok(result.summary.includes(marker), `fallback missing ${marker}`);
	}
	assert.equal(engine.getStatus().lastFailureClass, "timeout");
	assert.equal(engine.getStatus().blockReason, "cooldown");
});

test("no growth: an unshrinkable transcript is returned unchanged with method none", async () => {
	const tiny = user("tiny old");
	const hugeKept = user("k".repeat(40000));
	const messages = [tiny, hugeKept];
	const prepared = preparation([tiny], 100);
	const { engine } = harness(async () => ({ summary: "s", firstKeptEntryId: "k", tokensBefore: 100 }), {
		fallbackMaxChars: 100,
	});
	start(engine);

	const result = await engine.compress(
		compressionInput({
			messages,
			currentTokens: 100,
			phase: "manual",
			force: true,
			model: MODEL,
			preparation: prepared,
		}),
	);
	assert.equal(result.method, "none");
	assert.equal(result.messages, messages);
	assert.equal(result.tokensAfter, result.tokensBefore);
	assert.equal(engine.getStatus().lastMethod, "none");
});

test("breaker: two ineffective passes trip, 300s allows one probe, failure re-trips", async () => {
	let now = 1000000;
	const { engine } = harness(
		async () => ({ summary: "s", firstKeptEntryId: "k", tokensBefore: 1100 }),
		{ now: () => now },
	);
	start(engine);
	const tiny = user("a");
	const kept = user("b".repeat(4000));
	const messages = [tiny, kept];
	const prepared = preparation([tiny], 1100);
	const input = compressionInput({
		messages,
		currentTokens: 1100,
		phase: "post_response",
		model: MODEL,
		preparation: prepared,
	});

	assert.equal((await engine.compress(input)).method, "llm");
	assert.equal(engine.getStatus().ineffectiveCount, 1);
	assert.equal((await engine.compress(input)).method, "llm");
	assert.equal(engine.getStatus().ineffectiveCount, 2);
	assert.deepEqual(engine.shouldCompress(compressionInput()), {
		should: false,
		blockReason: "ineffective",
		detail: "ineffective:300s",
	});
	assert.equal(engine.shouldCompress(compressionInput({ phase: "manual", force: true })).should, true);

	now += 300001;
	assert.equal(engine.shouldCompress(compressionInput()).should, true);
	assert.equal(engine.getStatus().ineffectiveCount, INEFFECTIVE_TRIP_COUNT - 1);
	await engine.compress(input);
	assert.equal(engine.shouldCompress(compressionInput()).blockReason, "ineffective");
});

test("cooldowns: structural 300s, summary failure 600s, timeout ladder 60/300/900", async () => {
	let now = 2000000;
	const options = { now: () => now };
	const structural = harness(async () => ({ summary: "unused", firstKeptEntryId: "k", tokensBefore: 0 }), options);
	start(structural.engine);
	await structural.engine.compress(
		compressionInput({
			messages: [user("nothing")],
			currentTokens: 500,
			phase: "manual",
			force: true,
			model: MODEL,
			preparation: preparation([], 500),
		}),
	);
	assert.equal(structural.engine.shouldCompress(compressionInput()).blockReason, "structural");
	now += STRUCTURAL_NO_OP_BACKOFF_MS + 1;
	assert.equal(structural.engine.shouldCompress(compressionInput()).should, true);

	let summaryNow = 3000000;
	const summary = harness(
		async () => {
			throw new Error("provider returned an invalid response");
		},
		{ now: () => summaryNow },
	);
	start(summary.engine);
	const first = user("g".repeat(20000));
	const second = user("h".repeat(20000));
	const kept = user("latest");
	const messages = [first, second, kept];
	const prepared = preparation([first, second], 10000);
	const inputFor = () =>
		compressionInput({
			messages,
			currentTokens: 10000,
			phase: "manual",
			force: true,
			model: MODEL,
			preparation: prepared,
		});
	const fallback = await summary.engine.compress(inputFor());
	assert.equal(fallback.method, "deterministic_fallback");
	assert.equal(summary.engine.getStatus().cooldownUntil - summaryNow, SUMMARY_FAILURE_COOLDOWN_MS);
	assert.equal(summary.engine.shouldCompress(compressionInput()).blockReason, "cooldown");
	assert.equal(summary.engine.shouldCompress(compressionInput({ phase: "manual", force: true })).should, true);
	summaryNow += SUMMARY_FAILURE_COOLDOWN_MS + 1;
	assert.equal(summary.engine.shouldCompress(compressionInput()).should, true);

	let timeoutNow = 4000000;
	const timeouts = harness(
		async () => {
			throw new Error("request timed out");
		},
		{ now: () => timeoutNow },
	);
	start(timeouts.engine);
	const timeoutInput = () =>
		compressionInput({
			messages,
			currentTokens: 10000,
			phase: "manual",
			force: true,
			model: MODEL,
			preparation: prepared,
		});
	for (const cooldown of TIMEOUT_COOLDOWN_LADDER_MS) {
		await timeouts.engine.compress(timeoutInput());
		assert.equal(timeouts.engine.getStatus().cooldownUntil - timeoutNow, cooldown);
		timeoutNow += cooldown + 1;
	}
});

test("factory: cortex selected, legacy default, construction failure falls back", () => {
	const deps = {
		getSettings: () => SETTINGS,
		compact: async () => ({ summary: "legacy", firstKeptEntryId: "k", tokensBefore: 1 }),
	};
	assert.equal(createContextEngine({ engine: "legacy", legacy: deps }).name, "legacy");
	assert.equal(createContextEngine({ engine: "cortex", legacy: deps }).name, "cortex");
	assert.equal(
		createContextEngine({
			engine: "cortex",
			legacy: deps,
			cortex: () => {
				throw new Error("construction failed");
			},
		}).name,
		"legacy",
	);
	const configured = createContextEngine({
		engine: "cortex",
		legacy: deps,
		cortexOptions: { thresholdRatio: 0.7 },
	});
	configured.onSessionStart({ sessionId: "s", contextWindow: WINDOW, model: "test/model" });
	assert.equal(configured.getStatus().thresholdRatio, 0.7);
});

test("AgentSession integration: compaction.engine=cortex routes through CortexCompressor", async () => {
	const harness = await createHarness({
		settings: { compaction: { engine: "cortex", keepRecentTokens: 1 } },
	});
	try {
		const now = Date.now();
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "message to compact" }],
			timestamp: now - 1000,
		});
		const model = harness.getModel();
		const assistant = {
			...fauxAssistantMessage("assistant response to compact", { stopReason: "stop", timestamp: now - 500 }),
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: usage(120000),
		};
		harness.sessionManager.appendMessage(assistant);
		harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;

		let summaryCalls = 0;
		harness.session.agent.streamFunction = (requestModel) => {
			summaryCalls++;
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => {
				stream.push({
					type: "done",
					reason: "stop",
					message: {
						...fauxAssistantMessage("cortex integration summary"),
						api: requestModel.api,
						provider: requestModel.provider,
						model: requestModel.id,
						usage: usage(10),
					},
				});
			});
			return stream;
		};

		const retried = await harness.session._checkCompaction(assistant);
		assert.equal(retried, false);
		assert.equal(summaryCalls, 1);
		assert.equal(harness.session.getContextEngineStatus().name, "cortex");
		assert.equal(harness.session.getContextEngineStatus().compressionCount, 1);
		const end = harness.eventsOfType("compaction_end").at(-1);
		assert.equal(end.engine, "cortex");
		assert.equal(end.method, "llm");
		const summary = harness.sessionManager.getEntries().find((entry) => entry.type === "compaction").summary;
		assert.match(summary, /cortex integration summary/);
		assert.match(summary, /## Context Recovery/);
	} finally {
		harness.cleanup();
	}
});

test("durable circuit breaker: guard state persists across CortexCompressor restarts and isolates sessions", async () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-guard-"));
	const guardStatePath = path.join(tmpDir, "session.jsonl.compressor-guard.json");
	try {
		let now = 5_000_000;
		const tiny = user("short");
		const input = compressionInput({
			messages: [tiny, user("latest")],
			currentTokens: 100,
			phase: "manual",
			force: true,
			model: MODEL,
			preparation: preparation([tiny], 100),
		});

		const first = harness(
			async () => ({ summary: "too long ".repeat(400), firstKeptEntryId: "k", tokensBefore: 100 }),
			{ now: () => now, guardStatePath },
		);
		start(first.engine, "session-durable");
		assert.equal(first.engine.getStatus().guardStatePersisted, true);

		// Two ineffective passes trip the breaker and flush to disk.
		await first.engine.compress(input);
		await first.engine.compress(input);
		assert.equal(first.engine.shouldCompress(compressionInput()).blockReason, "ineffective");
		assert.equal(fs.existsSync(guardStatePath), true);

		// Rebuilt engine for the same session restores the tripped breaker from disk.
		const restored = harness(
			async () => ({ summary: "too long ".repeat(400), firstKeptEntryId: "k", tokensBefore: 100 }),
			{ now: () => now, guardStatePath },
		);
		start(restored.engine, "session-durable");
		assert.equal(restored.engine.getStatus().guardStatePersisted, true);
		assert.equal(restored.engine.getStatus().ineffectiveCount, INEFFECTIVE_TRIP_COUNT);
		assert.equal(restored.engine.shouldCompress(compressionInput()).blockReason, "ineffective");

		// After the 300s recovery window, one probe is allowed and persisted.
		now += 300_001;
		assert.equal(restored.engine.shouldCompress(compressionInput()).should, true);
		assert.equal(restored.engine.getStatus().ineffectiveCount, INEFFECTIVE_TRIP_COUNT - 1);

		// A different sessionId ignores another session's guard file.
		const otherSession = harness(
			async () => ({ summary: "ok", firstKeptEntryId: "k", tokensBefore: 100 }),
			{ now: () => now, guardStatePath },
		);
		start(otherSession.engine, "session-different");
		assert.equal(otherSession.engine.getStatus().ineffectiveCount, 0);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test("AgentSession pre-request pruneToolResults stubs old large outputs without mutating persisted history", async () => {
	const h = await createHarness({
		settings: { compaction: { engine: "cortex", keepRecentTokens: 1 } },
	});
	try {
		const big = "y".repeat(45_000);
		const model = h.getModel();
		const now = Date.now();
		// PROTECT_FIRST_N = 3, PROTECT_LAST_N = 20, so build a realistic 30+ message session
		// with old large tool outputs between head and the protected recent tail.
		const seed = [
			user("first turn", now - 40_000),
			assistantTool("bash", "c-head", { command: "pwd" }, now - 39_500),
			toolResult("bash", "/repo", false, "c-head", now - 39_000),
			assistantTool("bash", "c-old-1", { command: "cat huge.log" }, now - 38_500),
			toolResult("bash", big, false, "c-old-1", now - 38_000),
			toolResult("read", big, false, "c-old-2", now - 37_500),
			toolResult("bash", "Error: keep me", true, "c-err", now - 37_000),
		];
		for (let i = 0; i < 12; i++) {
			const ts = now - 30_000 + i * 2_000;
			seed.push(user(`follow-up turn ${i}`, ts));
			seed.push(assistant(`ack ${i}`, ts + 500));
		}
		seed.push(
			user("active turn", now - 2_000),
			assistantTool("bash", "c-cur", { command: "npm test" }, now - 1_500),
			toolResult("bash", big, false, "c-cur", now - 1_000),
		);
		for (const msg of seed) {
			h.sessionManager.appendMessage(
				msg.role === "assistant"
					? { ...msg, api: model.api, provider: model.provider, model: model.id }
					: msg,
			);
		}
		const persistedBefore = h.sessionManager.buildSessionContext().messages;
		h.session.agent.state.messages = persistedBefore;
		// Simulate high usage so pre-request pruning activates (>75% of threshold).
		h.session._contextEngine.updateFromResponse(usage(60_000));

		const outbound = await h.session.agent.transformContext(persistedBefore);
		const prunedStubs = outbound.filter(
			(msg) =>
				msg.role === "toolResult" &&
				Array.isArray(msg.content) &&
				msg.content.some((block) => block.type === "text" && block.text.includes("Old tool output cleared")),
		);
		assert.equal(prunedStubs.length, 2, "expected both old large toolResults to be pruned in outbound request");
		assert.equal(h.session.getContextEngineStatus().lastToolResultsPruned, 2);

		// Error tool result and current turn tool result remain untouched in outbound projection.
		const errorMsg = outbound.find((msg) => msg.role === "toolResult" && msg.toolCallId === "c-err");
		assert.equal(errorMsg.content[0].text, "Error: keep me");
		const currentMsg = outbound.find((msg) => msg.role === "toolResult" && msg.toolCallId === "c-cur");
		assert.equal(currentMsg.content[0].text, big);

		// Persisted session transcript must NOT be mutated by outbound request pruning.
		const persistedAfter = h.sessionManager.buildSessionContext().messages;
		const persistedOld = persistedAfter.find((msg) => msg.role === "toolResult" && msg.toolCallId === "c-old-2");
		assert.equal(persistedOld.content[0].text, big);
	} finally {
		h.cleanup();
	}
});

test("AgentSession stale-commit guard discards compaction if session leaf changes while summarizing", async () => {
	const h = await createHarness({
		settings: { compaction: { engine: "cortex", keepRecentTokens: 1 } },
	});
	try {
		const now = Date.now();
		const model = h.getModel();
		h.sessionManager.appendMessage(user("first message to compact", now - 2000));
		h.sessionManager.appendMessage({
			...fauxAssistantMessage("assistant response", { stopReason: "stop", timestamp: now - 1000 }),
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: usage(120_000),
		});
		h.session.agent.state.messages = h.sessionManager.buildSessionContext().messages;

		h.session.agent.streamFunction = (requestModel) => {
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => {
				// Simulate concurrent branch/leaf advance while LLM summarization is in flight.
				h.sessionManager.appendMessage(user("concurrent newer turn", now));
				stream.push({
					type: "done",
					reason: "stop",
					message: {
						...fauxAssistantMessage("stale summary that must not commit"),
						api: requestModel.api,
						provider: requestModel.provider,
						model: requestModel.id,
						usage: usage(10),
					},
				});
			});
			return stream;
		};

		await assert.rejects(() => h.session.compact(), /session branch changed while summarizing/);
		const compactionEntries = h.sessionManager.getEntries().filter((entry) => entry.type === "compaction");
		assert.equal(compactionEntries.length, 0);
	} finally {
		h.cleanup();
	}
});
