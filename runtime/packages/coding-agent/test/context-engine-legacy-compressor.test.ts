import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getModel, type Usage } from "@earendil-works/pi-ai/compat";
import { describe, expect, it, vi } from "vitest";
import {
	type CompactionPreparation,
	DEFAULT_COMPACTION_SETTINGS,
	estimateTokens,
	shouldCompact,
} from "../src/core/compaction/index.ts";
import { LegacyCompressor } from "../src/core/context-engine/legacy-compressor.ts";
import { createCompactionSummaryMessage } from "../src/core/messages.ts";
import { DEFAULT_COMPACTION_ENGINE, SettingsManager } from "../src/core/settings-manager.ts";
import type { Settings } from "../src/core/settings-schema.ts";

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

function user(text: string, timestamp = 1): AgentMessage {
	return { role: "user", content: text, timestamp };
}

function preparation(
	messagesToSummarize: AgentMessage[],
	turnPrefixMessages: AgentMessage[] = [],
): CompactionPreparation {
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

const model = getModel("anthropic", "claude-sonnet-4-5")!;

function createCompressor(settings = DEFAULT_COMPACTION_SETTINGS) {
	return new LegacyCompressor({
		getSettings: () => settings,
		compact: vi.fn(),
	});
}

describe("LegacyCompressor.shouldCompress", () => {
	it("matches shouldCompact at and around the default threshold", () => {
		const compressor = createCompressor();
		const contextWindow = 128_000;
		const threshold = contextWindow - DEFAULT_COMPACTION_SETTINGS.reserveTokens;

		for (const tokens of [threshold - 1, threshold, threshold + 1, contextWindow]) {
			const expected = shouldCompact(tokens, contextWindow, DEFAULT_COMPACTION_SETTINGS);
			const decision = compressor.shouldCompress({
				messages: [],
				currentTokens: tokens,
				contextWindow,
				phase: "preflight",
			});
			expect(decision.should).toBe(expected);
			if (expected) expect(decision.reason).toBe("threshold");
		}
	});

	it("matches shouldCompact for disabled and custom reserve settings", () => {
		const contextWindow = 200_000;
		const cases = [
			{ ...DEFAULT_COMPACTION_SETTINGS, enabled: false },
			{ ...DEFAULT_COMPACTION_SETTINGS, reserveTokens: 0 },
			{ ...DEFAULT_COMPACTION_SETTINGS, reserveTokens: 4096 },
		];
		for (const settings of cases) {
			const compressor = createCompressor(settings);
			for (const tokens of [0, 195_904, 195_905, 199_999, 200_000]) {
				expect(
					compressor.shouldCompress({ messages: [], currentTokens: tokens, contextWindow, phase: "post_response" })
						.should,
				).toBe(shouldCompact(tokens, contextWindow, settings));
			}
		}
	});

	it("lets manual force compaction bypass the threshold", () => {
		const compressor = createCompressor();
		const decision = compressor.shouldCompress({
			messages: [],
			currentTokens: 1,
			contextWindow: 128_000,
			phase: "manual",
			force: true,
		});
		expect(decision).toEqual({ should: true, reason: "manual" });
	});

	it("maps overflow phase to the overflow reason", () => {
		const compressor = createCompressor({ ...DEFAULT_COMPACTION_SETTINGS, enabled: false });
		expect(
			compressor.shouldCompress({ messages: [], currentTokens: 1, contextWindow: 128_000, phase: "overflow" }),
		).toEqual({ should: false });
		expect(
			compressor.shouldCompress({
				messages: [],
				currentTokens: 1,
				contextWindow: 128_000,
				phase: "overflow",
				force: true,
			}),
		).toEqual({ should: true, reason: "overflow" });
	});
});

describe("LegacyCompressor.compress", () => {
	it("delegates to the injected existing compaction path with the prepared plan", async () => {
		const summarized = user("old");
		const kept = user("new", 2);
		const prepared = preparation([summarized]);
		const signal = new AbortController().signal;
		const compact = vi.fn(async () => ({
			summary: "summary text",
			firstKeptEntryId: "entry-keep",
			tokensBefore: 1000,
			usage: usage(5),
			details: { readFiles: [], modifiedFiles: [] },
		}));
		const compressor = new LegacyCompressor({ getSettings: () => DEFAULT_COMPACTION_SETTINGS, compact });

		const result = await compressor.compress({
			messages: [summarized, kept],
			currentTokens: 1000,
			contextWindow: 128_000,
			phase: "manual",
			focusTopic: "focus",
			force: true,
			signal,
			model,
			preparation: prepared,
		});

		expect(compact).toHaveBeenCalledTimes(1);
		expect(compact).toHaveBeenCalledWith({
			preparation: prepared,
			model,
			focusTopic: "focus",
			signal,
			reason: "manual",
		});
		expect(result.summary).toBe("summary text");
		expect(result.firstKeptEntryId).toBe("entry-keep");
		expect(result.tokensBefore).toBe(1000);
		expect(result.method).toBe("llm");
		expect(result.usage).toEqual(usage(5));
		expect(result.messages).toContainEqual(
			expect.objectContaining({ role: "compactionSummary", summary: "summary text" }),
		);
		expect(result.messages).not.toContain(summarized);
		expect(result.messages).toContain(kept);
		expect(result.tokensAfter).toBeGreaterThan(0);
	});

	it("replaces the previous checkpoint summary", async () => {
		const previousSummary = createCompactionSummaryMessage("old summary", 10, new Date(0).toISOString());
		const summarized = user("old");
		const kept = user("new", 2);
		const compressor = new LegacyCompressor({
			getSettings: () => DEFAULT_COMPACTION_SETTINGS,
			compact: async () => ({
				summary: "new summary",
				firstKeptEntryId: "entry-keep",
				tokensBefore: 1000,
			}),
		});

		const result = await compressor.compress({
			messages: [previousSummary, summarized, kept],
			currentTokens: 1000,
			contextWindow: 128_000,
			phase: "post_response",
			model,
			preparation: preparation([summarized]),
		});

		const summaries = result.messages.filter((message) => message.role === "compactionSummary");
		expect(summaries).toHaveLength(1);
		expect(summaries[0]).toMatchObject({ summary: "new summary" });
	});

	it("requires the session-prepared plan and selected model", async () => {
		const compressor = createCompressor();
		await expect(
			compressor.compress({ messages: [], currentTokens: 0, contextWindow: 128_000, phase: "manual", model }),
		).rejects.toThrow("prepared compaction plan");
		await expect(
			compressor.compress({
				messages: [],
				currentTokens: 0,
				contextWindow: 128_000,
				phase: "manual",
				preparation: preparation([]),
			}),
		).rejects.toThrow("model selected for compaction");
	});

	it("tracks prompt tokens, threshold, compression count, and method", async () => {
		const old = user("old");
		const compressor = new LegacyCompressor({
			getSettings: () => DEFAULT_COMPACTION_SETTINGS,
			compact: async () => ({ summary: "s", firstKeptEntryId: "keep", tokensBefore: 1000 }),
		});
		compressor.updateFromResponse(usage(12_345));
		expect(compressor.getStatus()).toMatchObject({
			name: "legacy",
			lastPromptTokens: 12_345,
			contextWindow: 0,
			thresholdTokens: 0,
			compressionCount: 0,
		});

		await compressor.compress({
			messages: [old],
			currentTokens: 1000,
			contextWindow: 128_000,
			phase: "manual",
			model,
			preparation: preparation([old]),
		});
		expect(compressor.getStatus()).toMatchObject({
			contextWindow: 128_000,
			thresholdTokens: 128_000 - DEFAULT_COMPACTION_SETTINGS.reserveTokens,
			compressionCount: 1,
			lastMethod: "llm",
		});
	});
});

describe("SettingsManager compaction engine", () => {
	it("defaults to legacy", () => {
		expect(DEFAULT_COMPACTION_ENGINE).toBe("legacy");
		expect(SettingsManager.inMemory().getCompactionEngine()).toBe("legacy");
	});

	it("accepts cortex and clamps unknown stored values to legacy", () => {
		const manager = SettingsManager.inMemory();
		manager.setCompactionEngine("cortex");
		expect(manager.getCompactionEngine()).toBe("cortex");

		const invalid = SettingsManager.inMemory({
			compaction: { engine: "unknown" } as unknown as Settings["compaction"],
		});
		expect(invalid.getCompactionEngine()).toBe("legacy");
	});
});

describe("LegacyCompressor token estimation", () => {
	it("uses the existing estimateTokens path for tokensAfter", async () => {
		const summarized = user("old");
		const kept = user("new", 2);
		const compressor = new LegacyCompressor({
			getSettings: () => DEFAULT_COMPACTION_SETTINGS,
			compact: async () => ({ summary: "s", firstKeptEntryId: "keep", tokensBefore: 1000 }),
		});

		const result = await compressor.compress({
			messages: [summarized, kept],
			currentTokens: 1000,
			contextWindow: 128_000,
			phase: "manual",
			model,
			preparation: preparation([summarized]),
		});

		expect(result.tokensAfter).toBe(result.messages.reduce((total, message) => total + estimateTokens(message), 0));
	});
});
