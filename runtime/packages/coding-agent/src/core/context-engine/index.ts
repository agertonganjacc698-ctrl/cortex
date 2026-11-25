/**
 * ContextEngine factory and public exports.
 *
 * The engine is selected per session from `compaction.engine`. `"legacy"` keeps the
 * pre-seam compaction path byte-for-byte; `"cortex"` constructs `CortexCompressor`.
 * Construction failures (including a supplied `cortex` factory that throws) fall
 * back to the legacy adapter so a session never fails to start over engine wiring.
 */

import { CortexCompressor, type CortexCompressorOptions } from "./cortex-compressor.ts";
import { LegacyCompressor, type LegacyCompressorDeps } from "./legacy-compressor.ts";
import type { CompactionEngine, ContextEngine } from "./types.ts";

export * from "./types.ts";
export { LegacyCompressor, type LegacyCompactionRequest, type LegacyCompressorDeps } from "./legacy-compressor.ts";
export {
	CortexCompressor,
	createFileGuardStateStore,
	type CortexCompressorOptions,
	type CortexContextStatus,
	type CortexGuardState,
	type CortexGuardStateStore,
	type SummaryFailureClass,
} from "./cortex-compressor.ts";

export interface CreateContextEngineOptions {
	/** Engine name resolved from settings. Unknown values resolve to `"legacy"` in SettingsManager. */
	engine: CompactionEngine;
	/** Dependencies for the legacy adapter. Required because it is also the fallback. */
	legacy: LegacyCompressorDeps;
	/** Override factory for the Cortex engine, used by tests or hosts with custom deps. */
	cortex?: () => ContextEngine;
	/** Options for the default Cortex engine constructed when `cortex` is omitted. */
	cortexOptions?: CortexCompressorOptions;
}

/** Create the context engine for a session. */
export function createContextEngine(options: CreateContextEngineOptions): ContextEngine {
	if (options.engine === "cortex") {
		try {
			if (options.cortex) return options.cortex();
			return new CortexCompressor(options.legacy, options.cortexOptions);
		} catch {
			// A Cortex construction failure must not fail the session; the legacy path is safe.
			return new LegacyCompressor(options.legacy);
		}
	}
	return new LegacyCompressor(options.legacy);
}
