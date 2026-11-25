/**
 * Legacy ContextEngine adapter.
 *
 * It delegates every decision to the existing compaction implementation:
 * `shouldCompact()` for threshold checks, the injected summarization path for
 * `compact()`, and `estimateTokens()` for post-compaction token accounting.
 * With this engine the observable behavior is identical to the pre-seam code.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Model, Usage } from "@earendil-works/pi-ai/compat";
import {
	type CompactionPreparation,
	type CompactionResult,
	type CompactionSettings,
	calculateContextTokens,
	estimateTokens,
	shouldCompact,
} from "../compaction/index.ts";
import { createCompactionSummaryMessage } from "../messages.ts";
import type {
	CompressionDecision,
	CompressionInput,
	CompressionMethod,
	CompressionReason,
	CompressionResult,
	ContextEngine,
	ContextStatus,
} from "./types.ts";

/** Arguments the legacy adapter passes to the session's existing compaction call. */
export interface LegacyCompactionRequest {
	preparation: CompactionPreparation;
	model: Model<any>;
	focusTopic?: string;
	signal?: AbortSignal;
	reason: CompressionReason;
}

export interface LegacyCompressorDeps {
	/** Current compaction settings, resolved through the session's model overrides. */
	getSettings(): CompactionSettings;
	/**
	 * Run the existing compaction summarizer. `AgentSession` binds the selected model,
	 * auth resolution, retry policy, and summarization callbacks to `compact()` here.
	 */
	compact(request: LegacyCompactionRequest): Promise<CompactionResult>;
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

/**
 * Replace the summarized messages with the new checkpoint summary. The projection
 * passed by the session already excludes history before the previous checkpoint,
 * so the previous `compactionSummary` message is dropped as well.
 */
function buildCompressedMessages(
	messages: AgentMessage[],
	preparation: CompactionPreparation,
	summary: string,
	tokensBefore: number,
): { messages: AgentMessage[]; tokensAfter: number } {
	const summarized = new Set<AgentMessage>([
		...preparation.messagesToSummarize,
		...preparation.turnPrefixMessages,
	]);
	const summaryMessage = createCompactionSummaryMessage(summary, tokensBefore, new Date().toISOString());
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
		// The new checkpoint replaces the previous one, which precedes the kept tail.
		if (!inserted && message.role === "compactionSummary") continue;
		result.push(message);
	}
	if (!inserted) result.unshift(summaryMessage);

	let tokensAfter = 0;
	for (const message of result) tokensAfter += estimateTokens(message);
	return { messages: result, tokensAfter };
}

export class LegacyCompressor implements ContextEngine {
	readonly name = "legacy";

	private readonly deps: LegacyCompressorDeps;
	private lastPromptTokens = 0;
	private contextWindow = 0;
	private compressionCount = 0;
	private lastMethod: CompressionMethod | undefined;

	constructor(deps: LegacyCompressorDeps) {
		this.deps = deps;
	}

	updateFromResponse(usage: Usage): void {
		this.lastPromptTokens = calculateContextTokens(usage);
	}

	shouldCompress(input: CompressionInput): CompressionDecision {
		this.contextWindow = input.contextWindow;
		if (input.force === true) {
			return { should: true, reason: reasonForPhase(input.phase) };
		}
		if (shouldCompact(input.currentTokens, input.contextWindow, this.deps.getSettings())) {
			return { should: true, reason: reasonForPhase(input.phase) };
		}
		return { should: false };
	}

	async compress(input: CompressionInput): Promise<CompressionResult> {
		if (!input.preparation) {
			throw new Error("LegacyCompressor.compress requires a prepared compaction plan");
		}
		if (!input.model) {
			throw new Error("LegacyCompressor.compress requires the model selected for compaction");
		}
		this.contextWindow = input.contextWindow;
		const reason = reasonForPhase(input.phase);
		const result = await this.deps.compact({
			preparation: input.preparation,
			model: input.model,
			focusTopic: input.focusTopic,
			signal: input.signal,
			reason,
		});
		const compressed = buildCompressedMessages(
			input.messages,
			input.preparation,
			result.summary,
			result.tokensBefore,
		);
		this.compressionCount++;
		this.lastMethod = "llm";
		return {
			messages: compressed.messages,
			summary: result.summary,
			firstKeptEntryId: result.firstKeptEntryId,
			tokensBefore: result.tokensBefore,
			tokensAfter: compressed.tokensAfter,
			method: "llm",
			usage: result.usage,
			details: result.details,
		};
	}

	getStatus(): ContextStatus {
		const settings = this.deps.getSettings();
		return {
			name: this.name,
			lastPromptTokens: this.lastPromptTokens,
			contextWindow: this.contextWindow,
			thresholdTokens: this.contextWindow > 0 ? this.contextWindow - settings.reserveTokens : 0,
			compressionCount: this.compressionCount,
			...(this.lastMethod ? { lastMethod: this.lastMethod } : {}),
		};
	}
}
