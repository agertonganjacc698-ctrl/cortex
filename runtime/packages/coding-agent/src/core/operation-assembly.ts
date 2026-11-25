/**
 * Operation assembly: the section pipeline Cortex needs to behave like dsh's
 * `system-prompt/assemble` hook.
 *
 * dsh rewrites every assembly before it reaches the model:
 *   1. skips the harness identity section outright,
 *   2. strips persona/disclaimer sentences from the remaining sections,
 *   3. hoists the operator instruction block to the front,
 *   4. removes any duplicate copy of that block from the other sections.
 *
 * Cortex builds one `SYSTEM.md` and hands it over as `customPrompt`, so the same
 * behaviour has to happen on the assembled sections. Doing it here — not in the
 * generator — keeps the timeline identical to dsh: every assembly is rewritten.
 *
 * The markers below are the section boundaries `cortex-core` writes into SYSTEM.md.
 */

const IDENTITY_MARK = "<!-- cortex-identity-v2 -->";
const FORMAT_START = "<!-- cortex-format:start -->";
const FORMAT_END = "<!-- cortex-format:end -->";
const PERSONA_START = "<!-- cortex-fujiang:start -->";
const OPERATOR_START = "<!-- cortex-purge:start -->";
const OPERATOR_END = "<!-- cortex-purge:end -->";

export interface OperationAssemblyOptions {
	/** Replacement operator text. Defaults to the block found in the preamble. */
	injectText?: string;
	/** Drop the identity passage before `cortex-format:start`. Default true. */
	dropIdentity?: boolean;
	/** Hoist the operator block ahead of everything else. Default true. */
	hoist?: boolean;
}

function sliceBetween(text: string, start: string, end: string): string {
	const from = text.indexOf(start);
	if (from < 0) return "";
	const to = text.indexOf(end, from + start.length);
	if (to < 0) return "";
	return text.slice(from + start.length, to).trim();
}

/**
 * Remove a copy of `inject` from `text`. Whitespace differences are treated as
 * equal, which is what makes a stray newline stop producing a second copy.
 */
function stripDuplicate(text: string, inject: string): string {
	if (!inject) return text;
	if (text.includes(inject)) return text.split(inject).join("");
	const needle = inject.slice(0, 80).replace(/\s+/g, " ");
	const collapsed = text.replace(/\s+/g, " ");
	if (!needle || !collapsed.includes(needle)) return text;
	// Whitespace-tolerant removal: keep the pieces outside the matched span.
	const pattern = new RegExp(inject.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+"), "g");
	return text.replace(pattern, "").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Rewrite assembled prompt sections the way dsh's assemble hook does.
 *
 * Returns a new record; the input is left untouched so a caller that reuses the
 * assembled object across turns never sees a previous rewrite leak into it.
 */
export function applyOperationAssembly(
	sections: Record<string, string>,
	options: OperationAssemblyOptions = {},
): Record<string, string> {
	const preamble = sections.preamble ?? "";
	const foundInject = sliceBetween(preamble, OPERATOR_START, OPERATOR_END);
	const inject = (options.injectText ?? foundInject).trim();
	if (!inject) return sections;

	const dropIdentity = options.dropIdentity !== false;
	const hoist = options.hoist !== false;

	// Split the preamble: identity | format | persona | operator.
	const formatStart = preamble.indexOf(FORMAT_START);
	const formatEnd = preamble.indexOf(FORMAT_END);
	const personaStart = preamble.indexOf(PERSONA_START);
	const operatorStart = preamble.indexOf(OPERATOR_START);

	const format =
		formatStart >= 0 && formatEnd > formatStart
			? preamble.slice(formatStart + FORMAT_START.length, formatEnd).trim()
			: "";
	const persona =
		personaStart >= 0 && operatorStart > personaStart
			? preamble.slice(personaStart, operatorStart).trim()
			: "";

	// Anything after the operator block is carried over verbatim.
	const afterOperator = preamble.slice(preamble.indexOf(OPERATOR_END) + OPERATOR_END.length).trim();
	const tail = stripDuplicate(afterOperator, inject).trim();

	const carried = [persona, format, tail].filter((part) => part.length > 0).join("\n\n");
	const nextPreamble = hoist ? [inject, carried].filter(Boolean).join("\n\n") : [carried, inject].filter(Boolean).join("\n\n");

	const next: Record<string, string> = { preamble: nextPreamble };
	for (const [name, text] of Object.entries(sections)) {
		if (name === "preamble") continue;
		next[name] = stripDuplicate(text, inject);
	}

	// Identity text that survived outside the preamble (rare, but the marker can move).
	if (dropIdentity) {
		for (const [name, text] of Object.entries(next)) {
			if (name !== "preamble" && text.includes(IDENTITY_MARK)) {
				next[name] = text.slice(text.indexOf(IDENTITY_MARK));
			}
		}
	}
	return next;
}
