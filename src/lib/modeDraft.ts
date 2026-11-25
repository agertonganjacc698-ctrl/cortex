/**
 * Pending Goal/Plan composer mode lives in the existing draft string as a
 * canonical slash prefix (`/目标 ` or `/计划 `). The textarea renders only the
 * body, so whatever owns the draft also owns the pending mode: no separate
 * mode store, persistence or session-scoping logic is needed.
 */
export type PendingMode = 'goal' | 'plan';

export interface ParsedModeDraft {
  mode: PendingMode | null;
  /** Body text the user sees in the textarea. */
  body: string;
}

export interface ModeDraftInputResult extends ParsedModeDraft {
  /** Canonical draft to persist (command prefix + body). */
  raw: string;
  selectionStart: number;
  selectionEnd: number;
  /** True when this edit turned a typed slash prefix into the mode chip. */
  converted: boolean;
}

export interface ModeDraftSelectionResult extends ParsedModeDraft {
  raw: string;
  selectionStart: number;
  selectionEnd: number;
}

const MODE_PREFIX: Record<PendingMode, string> = {
  goal: '/目标 ',
  plan: '/计划 ',
};

export const MODE_PLACEHOLDERS: Record<PendingMode, string> = {
  goal: '描述要达成的明确结果，以及可衡量的验收标准…',
  plan: '描述需要规划的任务、范围与约束…',
};

// Consume exactly one separator so a canonical prefix + body always
// round-trips, even when the body itself starts with whitespace. Both scripts
// require the separator before the visual chip appears: this keeps IME
// candidate text and the legacy no-space Chinese form (`/目标任务`, still
// handled by the submit parser) in the textarea until it is actually committed.
const GOAL_CN_RE = /^\/目标\s/;
const PLAN_CN_RE = /^\/计划\s/;
const GOAL_EN_RE = /^\/goal\s/i;
const PLAN_EN_RE = /^\/plan\s/i;

const clamp = (value: number, min: number, max: number) =>
  Math.max(min, Math.min(max, value));

export function parseModeDraft(raw: string): ParsedModeDraft {
  const goal = raw.match(GOAL_CN_RE) || raw.match(GOAL_EN_RE);
  if (goal) return { mode: 'goal', body: raw.slice(goal[0].length) };
  const plan = raw.match(PLAN_CN_RE) || raw.match(PLAN_EN_RE);
  if (plan) return { mode: 'plan', body: raw.slice(plan[0].length) };
  return { mode: null, body: raw };
}

export function composeModeDraft(mode: PendingMode, body: string): string {
  return `${MODE_PREFIX[mode]}${body}`;
}

/**
 * Interpret one textarea change. While a mode is pending the textarea value is
 * the body, so edits are stored under the same prefix. Otherwise a committed
 * slash prefix is converted into a chip and the caret is shifted with it.
 */
export function applyModeDraftInput(
  previousRaw: string,
  value: string,
  selectionStart: number,
  selectionEnd: number,
  isComposing: boolean
): ModeDraftInputResult {
  const previous = parseModeDraft(previousRaw);
  if (previous.mode) {
    // A delayed IME/commit event can still carry the raw draft (prefix
    // included) after the chip was created; never append it to the body.
    if (!isComposing && value === previousRaw) {
      return {
        raw: previousRaw,
        mode: previous.mode,
        body: previous.body,
        selectionStart: previous.body.length,
        selectionEnd: previous.body.length,
        converted: false,
      };
    }
    return {
      raw: composeModeDraft(previous.mode, value),
      mode: previous.mode,
      body: value,
      selectionStart,
      selectionEnd,
      converted: false,
    };
  }
  // IME candidate text is not committed yet; never turn it into a chip.
  if (isComposing) {
    return { raw: value, mode: null, body: value, selectionStart, selectionEnd, converted: false };
  }
  const parsed = parseModeDraft(value);
  if (parsed.mode) {
    // The prefix disappears from the visible value; move the caret with it.
    const prefixLength = value.length - parsed.body.length;
    return {
      raw: composeModeDraft(parsed.mode, parsed.body),
      mode: parsed.mode,
      body: parsed.body,
      selectionStart: clamp(selectionStart - prefixLength, 0, parsed.body.length),
      selectionEnd: clamp(selectionEnd - prefixLength, 0, parsed.body.length),
      converted: true,
    };
  }
  return { raw: value, mode: null, body: value, selectionStart, selectionEnd, converted: false };
}

/** Stage a mode without sending; `replaceBody` drops a palette slash query. */
export function selectModeDraft(
  raw: string,
  mode: PendingMode,
  selectionStart: number,
  selectionEnd: number,
  replaceBody: boolean
): ModeDraftSelectionResult {
  const parsed = parseModeDraft(raw);
  const body = replaceBody ? '' : parsed.mode ? parsed.body : raw;
  return {
    raw: composeModeDraft(mode, body),
    mode,
    body,
    selectionStart: replaceBody ? 0 : clamp(selectionStart, 0, body.length),
    selectionEnd: replaceBody ? 0 : clamp(selectionEnd, 0, body.length),
  };
}

/** Drop only a pending mode; the body and any live goal/plan state remain. */
export function clearModeDraft(
  raw: string,
  selectionStart: number,
  selectionEnd: number
): ModeDraftSelectionResult {
  const parsed = parseModeDraft(raw);
  if (!parsed.mode) {
    return { raw, mode: null, body: raw, selectionStart, selectionEnd };
  }
  return {
    raw: parsed.body,
    mode: null,
    body: parsed.body,
    selectionStart: clamp(selectionStart, 0, parsed.body.length),
    selectionEnd: clamp(selectionEnd, 0, parsed.body.length),
  };
}
