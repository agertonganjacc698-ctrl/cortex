/**
 * Self-contained checks for the ContextEngine seam (WP-1a).
 *
 * The runtime package's vitest/tsc installs are broken (missing native
 * rolldown/typescript bindings), so this script imports the source TypeScript
 * directly with Node's type stripping.
 *
 * Run from the repository root: node --test scripts/test-context-engine.mjs
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
	createAssistantMessageEventStream,
	fauxAssistantMessage,
} from "../runtime/packages/ai/src/index.ts";
import {
	DEFAULT_COMPACTION_SETTINGS,
	estimateTokens,
	shouldCompact,
} from "../runtime/packages/coding-agent/src/core/compaction/compaction.ts";
import {
	createContextEngine,
	LegacyCompressor,
} from "../runtime/packages/coding-agent/src/core/context-engine/index.ts";
import { createCompactionSummaryMessage } from "../runtime/packages/coding-agent/src/core/messages.ts";
import {
	DEFAULT_COMPACTION_ENGINE,
	SettingsManager,
} from "../runtime/packages/coding-agent/src/core/settings-manager.ts";
import { createHarness } from "../runtime/packages/coding-agent/test/suite/harness.ts";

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

function preparation(messagesToSummarize, turnPrefixMessages = []) {
	return {
		firstKeptEntryId: "entry-keep",
		messagesToSummarize,
		turnPrefixMessages,
		isSplitTurn: turnPrefixMessages.length > 0,
		tokensBefore: 1000,
		fileOps: { read: new Set(), written: new Set(), edited: new Set() },
		settings: { ...DEFAULT_COMPACTION_SETTINGS },
	};
}

const model = { provider: "test", id: "test-model", contextWindow: 128000 };

function createCompressor(settings = DEFAULT_COMPACTION_SETTINGS, compact = async () => {
	throw new Error("compact not expected");
}) {
	return new LegacyCompressor({ getSettings: () => settings, compact });
}

function seedCompactableSession(harness, totalTokens = 100) {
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
		usage: usage(totalTokens),
	};
	harness.sessionManager.appendMessage(assistant);
	harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
	return assistant;
}

/** Replace the provider stream with one that returns `summary`; returns the call counter. */
function installSummaryStream(harness, summary) {
	let calls = 0;
	harness.session.agent.streamFunction = (requestModel) => {
		calls++;
		const stream = createAssistantMessageEventStream();
		queueMicrotask(() => {
			stream.push({
				type: "done",
				reason: "stop",
				message: {
					...fauxAssistantMessage(summary),
					api: requestModel.api,
					provider: requestModel.provider,
					model: requestModel.id,
					usage: usage(10),
				},
			});
		});
		return stream;
	};
	return () => calls;
}

test("LegacyCompressor.shouldCompress matches the existing shouldCompact decision", () => {
	const windows = [128000, 200000, 1000000];
	const settingsCases = [
		{ ...DEFAULT_COMPACTION_SETTINGS },
		{ ...DEFAULT_COMPACTION_SETTINGS, enabled: false },
		{ ...DEFAULT_COMPACTION_SETTINGS, reserveTokens: 0 },
		{ ...DEFAULT_COMPACTION_SETTINGS, reserveTokens: 4096 },
	];
	for (const contextWindow of windows) {
		for (const settings of settingsCases) {
			const compressor = createCompressor(settings);
			const threshold = contextWindow - settings.reserveTokens;
			const tokensCases = [0, threshold - 1, threshold, threshold + 1, contextWindow, contextWindow + 1];
			for (const currentTokens of tokensCases) {
				const decision = compressor.shouldCompress({
					messages: [],
					currentTokens,
					contextWindow,
					phase: "preflight",
				});
				assert.equal(
					decision.should,
					shouldCompact(currentTokens, contextWindow, settings),
					`window=${contextWindow} tokens=${currentTokens} reserve=${settings.reserveTokens} enabled=${settings.enabled}`,
				);
				if (decision.should) assert.equal(decision.reason, "threshold");
			}
		}
	}
});

test("manual force bypasses the threshold and reports the phase reason", () => {
	const compressor = createCompressor();
	assert.deepEqual(
		compressor.shouldCompress({ messages: [], currentTokens: 1, contextWindow: 128000, phase: "manual", force: true }),
		{ should: true, reason: "manual" },
	);
	assert.deepEqual(
		compressor.shouldCompress({ messages: [], currentTokens: 1, contextWindow: 128000, phase: "overflow", force: true }),
		{ should: true, reason: "overflow" },
	);
});

test("compress delegates to the existing compaction path and returns its result", async () => {
	const summarized = user("old");
	const kept = user("new", 2);
	const prepared = preparation([summarized]);
	const signal = new AbortController().signal;
	let received;
	const compact = async (request) => {
		received = request;
		return {
			summary: "summary text",
			firstKeptEntryId: "entry-keep",
			tokensBefore: 1000,
			usage: usage(5),
			details: { readFiles: [], modifiedFiles: [] },
		};
	};
	const compressor = createCompressor(DEFAULT_COMPACTION_SETTINGS, compact);

	const result = await compressor.compress({
		messages: [summarized, kept],
		currentTokens: 1000,
		contextWindow: 128000,
		phase: "manual",
		focusTopic: "focus",
		force: true,
		signal,
		model,
		preparation: prepared,
	});

	assert.equal(received.preparation, prepared);
	assert.equal(received.model, model);
	assert.equal(received.focusTopic, "focus");
	assert.equal(received.signal, signal);
	assert.equal(received.reason, "manual");
	assert.equal(result.summary, "summary text");
	assert.equal(result.firstKeptEntryId, "entry-keep");
	assert.equal(result.tokensBefore, 1000);
	assert.equal(result.method, "llm");
	assert.deepEqual(result.usage, usage(5));
	assert.ok(result.messages.some((message) => message.role === "compactionSummary" && message.summary === "summary text"));
	assert.ok(!result.messages.includes(summarized));
	assert.ok(result.messages.includes(kept));
	assert.equal(
		result.tokensAfter,
		result.messages.reduce((total, message) => total + estimateTokens(message), 0),
	);
});

test("compress replaces the previous checkpoint summary", async () => {
	const previousSummary = createCompactionSummaryMessage("old summary", 10, new Date(0).toISOString());
	const summarized = user("old");
	const kept = user("new", 2);
	const compressor = createCompressor(DEFAULT_COMPACTION_SETTINGS, async () => ({
		summary: "new summary",
		firstKeptEntryId: "entry-keep",
		tokensBefore: 1000,
	}));

	const result = await compressor.compress({
		messages: [previousSummary, summarized, kept],
		currentTokens: 1000,
		contextWindow: 128000,
		phase: "post_response",
		model,
		preparation: preparation([summarized]),
	});

	const summaries = result.messages.filter((message) => message.role === "compactionSummary");
	assert.equal(summaries.length, 1);
	assert.equal(summaries[0].summary, "new summary");
});

test("compress requires the session-prepared plan and model", async () => {
	const compressor = createCompressor();
	await assert.rejects(
		compressor.compress({ messages: [], currentTokens: 0, contextWindow: 128000, phase: "manual", model }),
		/prepared compaction plan/,
	);
	await assert.rejects(
		compressor.compress({
			messages: [],
			currentTokens: 0,
			contextWindow: 128000,
			phase: "manual",
			preparation: preparation([]),
		}),
		/model selected for compaction/,
	);
});

test("status tracks prompt tokens, threshold, compression count, and method", async () => {
	const old = user("old");
	const compressor = createCompressor(DEFAULT_COMPACTION_SETTINGS, async () => ({
		summary: "s",
		firstKeptEntryId: "keep",
		tokensBefore: 1000,
	}));
	compressor.updateFromResponse(usage(12345));
	assert.deepEqual(compressor.getStatus(), {
		name: "legacy",
		lastPromptTokens: 12345,
		contextWindow: 0,
		thresholdTokens: 0,
		compressionCount: 0,
	});

	await compressor.compress({
		messages: [old],
		currentTokens: 1000,
		contextWindow: 128000,
		phase: "manual",
		model,
		preparation: preparation([old]),
	});
	assert.deepEqual(compressor.getStatus(), {
		name: "legacy",
		lastPromptTokens: 12345,
		contextWindow: 128000,
		thresholdTokens: 128000 - DEFAULT_COMPACTION_SETTINGS.reserveTokens,
		compressionCount: 1,
		lastMethod: "llm",
	});
});

test("settings default to legacy, accept cortex, and clamp unknown values", () => {
	assert.equal(DEFAULT_COMPACTION_ENGINE, "legacy");
	assert.equal(SettingsManager.inMemory().getCompactionEngine(), "legacy");
	const manager = SettingsManager.inMemory();
	manager.setCompactionEngine("cortex");
	assert.equal(manager.getCompactionEngine(), "cortex");
	assert.equal(
		SettingsManager.inMemory({ compaction: { engine: "unknown" } }).getCompactionEngine(),
		"legacy",
	);
});

test("factory keeps legacy default and constructs CortexCompressor for cortex", () => {
	const legacy = {
		getSettings: () => DEFAULT_COMPACTION_SETTINGS,
		compact: async () => {
			throw new Error("not called");
		},
	};
	assert.equal(createContextEngine({ engine: "legacy", legacy }).name, "legacy");
	assert.equal(createContextEngine({ engine: "cortex", legacy }).name, "cortex");
	const cortex = { name: "cortex" };
	assert.equal(createContextEngine({ engine: "cortex", legacy, cortex: () => cortex }), cortex);
});

test("a cortex setting selects CortexCompressor", async () => {
	const harness = await createHarness({
		settings: { compaction: { engine: "cortex", keepRecentTokens: 1 } },
	});
	try {
		// This fixture is intentionally small; the Cortex policy may refuse to
		// shrink it and return method:"none". Actual compression integration is
		// covered by scripts/test-cortex-compressor.mjs with a compressible
		// fixture. Here we only verify the engine selection.
		assert.equal(harness.session.getContextEngineStatus().name, "cortex");
	} finally {
		harness.cleanup();
	}
});

test("AgentSession legacy manual compaction keeps events, hooks, persistence, and stats", async () => {
	let hookEvent;
	const harness = await createHarness({
		settings: { compaction: { keepRecentTokens: 1 } },
		extensionFactories: [
			(pi) => {
				pi.on("session_compact", (event) => {
					hookEvent = event;
				});
			},
		],
	});
	try {
		seedCompactableSession(harness);
		const summaryCalls = installSummaryStream(harness, "summary text");

		const result = await harness.session.compact();
		assert.ok(result.summary.includes("summary text"));
		assert.equal(summaryCalls(), 1);

		const entries = harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction");
		assert.equal(entries.length, 1);
		assert.ok(entries[0].summary.includes("summary text"));

		// Legacy must keep the original event shape exactly.
		assert.deepEqual(harness.eventsOfType("compaction_start"), [{ type: "compaction_start", reason: "manual" }]);
		const end = harness.eventsOfType("compaction_end").at(-1);
		assert.deepEqual(Object.keys(end).sort(), ["aborted", "reason", "result", "type", "willRetry"]);
		assert.equal(end.reason, "manual");
		assert.equal(end.aborted, false);
		assert.equal(end.willRetry, false);
		assert.ok(end.result.summary.includes("summary text"));

		assert.ok(hookEvent);
		assert.equal(hookEvent.type, "session_compact");
		assert.equal(hookEvent.fromExtension, false);
		assert.ok(hookEvent.compactionEntry.summary.includes("summary text"));

		const stats = harness.session.getSessionStats();
		assert.equal(stats.compactionCount, 1);
		assert.equal(stats.lastCompaction.reason, "manual");
		assert.equal(stats.lastCompaction.method, "llm");
		assert.equal(stats.lastCompaction.tokensBefore, result.tokensBefore);
		assert.equal(stats.lastCompaction.tokensAfter, result.estimatedTokensAfter);

		const status = harness.session.getContextEngineStatus();
		assert.equal(status.name, "legacy");
		assert.equal(status.compressionCount, 1);
		assert.equal(status.lastMethod, "llm");
		assert.equal(status.thresholdTokens, harness.getModel().contextWindow - DEFAULT_COMPACTION_SETTINGS.reserveTokens);
	} finally {
		harness.cleanup();
	}
});

test("AgentSession legacy overflow compaction compacts and retries through the engine", async () => {
	const harness = await createHarness({ settings: { compaction: { keepRecentTokens: 1 } } });
	try {
		const now = Date.now();
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "message before overflow" }],
			timestamp: now - 1000,
		});
		const model = harness.getModel();
		const failed = {
			...fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: "prompt is too long: 200000 tokens > 128000 maximum",
				timestamp: now - 500,
			}),
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: usage(128000),
		};
		harness.sessionManager.appendMessage(failed);
		harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
		const summaryCalls = installSummaryStream(harness, "overflow summary");

		const retried = await harness.session._checkCompaction(failed);
		assert.equal(retried, true);
		assert.equal(summaryCalls(), 1);

		assert.deepEqual(harness.eventsOfType("compaction_start"), [{ type: "compaction_start", reason: "overflow" }]);
		const end = harness.eventsOfType("compaction_end").at(-1);
		assert.equal(end.reason, "overflow");
		assert.equal(end.aborted, false);
		assert.equal(end.willRetry, true);
		assert.ok(end.result.summary.includes("overflow summary"));

		const stats = harness.session.getSessionStats();
		assert.equal(stats.compactionCount, 1);
		assert.equal(stats.lastCompaction.reason, "overflow");
		assert.equal(stats.lastCompaction.method, "llm");
	} finally {
		harness.cleanup();
	}
});

test("AgentSession legacy threshold compaction routes through shouldCompress and compress", async () => {
	const harness = await createHarness({ settings: { compaction: { keepRecentTokens: 1 } } });
	try {
		const assistant = seedCompactableSession(harness, 120000);
		const summaryCalls = installSummaryStream(harness, "threshold summary");

		const retried = await harness.session._checkCompaction(assistant);
		assert.equal(retried, false);
		assert.equal(summaryCalls(), 1);

		assert.deepEqual(harness.eventsOfType("compaction_start"), [{ type: "compaction_start", reason: "threshold" }]);
		const end = harness.eventsOfType("compaction_end").at(-1);
		assert.deepEqual(Object.keys(end).sort(), ["aborted", "reason", "result", "type", "willRetry"]);
		assert.equal(end.reason, "threshold");
		assert.equal(end.aborted, false);
		assert.equal(end.willRetry, false);
		assert.ok(end.result.summary.includes("threshold summary"));

		const stats = harness.session.getSessionStats();
		assert.equal(stats.compactionCount, 1);
		assert.equal(stats.lastCompaction.reason, "threshold");
		assert.equal(stats.lastCompaction.method, "llm");
		assert.equal(harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction").length, 1);
	} finally {
		harness.cleanup();
	}
});
