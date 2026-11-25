/**
 * Cortex tool-call loop guardrail (pure policy + per-turn controller).
 *
 * Detection ideas and threshold constants are adapted from Hermes Agent
 * (https://github.com/NousResearch/hermes-agent, MIT license),
 * `agent/tool_guardrails.py`. This is a JavaScript re-implementation of the
 * policy, not a line-by-line port of the Python module. No Python source is
 * copied here.
 *
 * The controller is side-effect free: callers feed it tool calls/results and
 * decide whether a decision becomes warning guidance, a synthetic blocked
 * result, or an early turn stop. It never records raw arguments or raw tool
 * output, only SHA-256 hashes, tool names, and counts.
 */

import crypto from 'node:crypto';

export const GUARDRAIL_VERSION = 1;
export const GUARDRAIL_MARKER = '[cortex-guardrail]';

// A streak of 3 tolerates one deliberate double-check; the hard stop fires on
// the call that would reach the configured threshold (5 by default).
export const DEFAULT_WARN_AFTER = 3;
export const DEFAULT_BLOCK_AFTER = 5;
export const DEFAULT_SAME_TOOL_FAILURE_WARN_AFTER = 3;
export const DEFAULT_SAME_TOOL_FAILURE_HALT_AFTER = 8;
// Longest cycle period detected. Period 1 (one identical call) is the
// consecutive-streak detector's job.
export const DEFAULT_MAX_CYCLE_PERIOD = 4;
// Enough history for several laps of the longest cycle.
export const DEFAULT_HISTORY_LIMIT = 64;

// Read-only tools whose repeated identical result means no progress. Mutating
// tools are intentionally excluded: repeating an edit after a test is normal.
export const IDEMPOTENT_TOOL_NAMES = Object.freeze(['read', 'grep', 'find', 'ls']);

// Legitimate pollers: re-invoking them with identical arguments is waiting,
// not a loop. The identical-call notice never fires for them.
export const POLLER_TOOL_NAMES = Object.freeze(['process_manage']);
export const POLLER_TOOL_SUFFIXES = Object.freeze(['_get_result', '_poll']);

// A successful call to one of these is progress: it clears failure and
// no-progress counters so edit -> re-test workflows are not mistaken for loops.
export const PROGRESS_TOOL_NAMES = Object.freeze(['write', 'edit']);

const TRUE_WORDS = new Set(['1', 'true', 'yes', 'on', 'enabled']);
const FALSE_WORDS = new Set(['0', 'false', 'no', 'off', 'disabled']);

function positiveInteger(value, fallback, minimum = 1) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  const integer = Math.trunc(parsed);
  return integer >= minimum ? integer : fallback;
}

function booleanValue(value, fallback) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const word = value.trim().toLowerCase();
    if (TRUE_WORDS.has(word)) return true;
    if (FALSE_WORDS.has(word)) return false;
  }
  return fallback;
}

function envInteger(value, fallback, minimum = 1) {
  if (value === undefined || value === null || value === '') return fallback;
  return positiveInteger(value, fallback, minimum);
}

function nameList(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (value instanceof Set) return [...value].map(String);
  if (Array.isArray(value)) return value.map(String);
  return fallback;
}

function formatOrdinal(count) {
  const mod100 = count % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${count}th`;
  switch (count % 10) {
    case 1:
      return `${count}st`;
    case 2:
      return `${count}nd`;
    case 3:
      return `${count}rd`;
    default:
      return `${count}th`;
  }
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

const OMIT = Symbol('omit');

/**
 * Recursively sort object keys so argument order never changes the identity of
 * a tool call. Mirrors JSON semantics: undefined/function/symbol object values
 * are omitted, array holes become null, bigint becomes its decimal string.
 */
function sortJsonValue(value) {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return value;
  if (type === 'number') return Number.isFinite(value) ? value : null;
  if (type === 'bigint') return value.toString();
  if (type === 'undefined' || type === 'function' || type === 'symbol') return OMIT;
  if (Array.isArray(value)) {
    return value.map((item) => {
      const sorted = sortJsonValue(item);
      return sorted === OMIT ? null : sorted;
    });
  }
  const out = {};
  for (const key of Object.keys(value).sort()) {
    const sorted = sortJsonValue(value[key]);
    if (sorted !== OMIT) out[key] = sorted;
  }
  return out;
}

/** Canonical compact JSON with object keys sorted at every depth. */
export function canonicalJson(value) {
  try {
    const sorted = sortJsonValue(value);
    return JSON.stringify(sorted === OMIT ? null : sorted) ?? 'null';
  } catch {
    return JSON.stringify(String(value));
  }
}

/** Stable hash of tool arguments. Raw values never leave this function. */
export function hashToolArgs(args) {
  return sha256(canonicalJson(args ?? {}));
}

function normalizeContentPart(part) {
  if (part === null || part === undefined) return '';
  if (typeof part === 'string') return part;
  if (part.type === 'text') return String(part.text ?? '');
  if (part.type === 'image') {
    const data = String(part.data ?? '');
    return `[image ${part.mimeType || 'unknown'} ${sha256(data).slice(0, 16)}]`;
  }
  return canonicalJson(part);
}

/**
 * Flatten a tool result into stable text. Accepts a raw string, a content
 * array, or an object shaped like { content, structuredContent, isError }.
 */
export function normalizeToolResult(result) {
  if (result === null || result === undefined) return '';
  if (typeof result === 'string') return result;
  if (Array.isArray(result)) {
    return result.map(normalizeContentPart).filter((part) => part !== '').join('\n');
  }
  if (typeof result === 'object') {
    if (Array.isArray(result.content)) {
      const content = result.content
        .map(normalizeContentPart)
        .filter((part) => part !== '')
        .join('\n');
      const meta = {};
      if (result.structuredContent !== undefined) meta.structuredContent = result.structuredContent;
      if (typeof result.isError === 'boolean') meta.isError = result.isError;
      return Object.keys(meta).length > 0
        ? `${content}\n${canonicalJson(meta)}`.trim()
        : content;
    }
    return canonicalJson(result);
  }
  return String(result);
}

/** Stable hash of a tool result; JSON payloads hash by canonical shape. */
export function hashToolResult(result) {
  const text = normalizeToolResult(result);
  try {
    return sha256(canonicalJson(JSON.parse(text)));
  } catch {
    return sha256(text);
  }
}

/** Infer failure from an explicit flag first, then a leading error marker. */
export function inferResultFailure(result) {
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    if (typeof result.isError === 'boolean') return result.isError;
    if (typeof result.success === 'boolean') return !result.success;
  }
  const text = normalizeToolResult(result).trimStart();
  if (!text) return false;
  return /^(?:\[error\]|error:|failed:)/i.test(text);
}

/**
 * A guardrail refusal is a synthetic blocked result. It must not feed failure
 * or repetition counters, otherwise the refusal itself causes a harder one.
 */
export function isGuardrailRefusal(result) {
  const text = normalizeToolResult(result);
  if (!text) return false;
  if (/\[(?:cortex|tool)-guardrail\]\s*(?:Blocked|Halted)\b/i.test(text)) return true;
  const trimmed = text.trimStart();
  if (!trimmed.startsWith('{')) return false;
  try {
    const parsed = JSON.parse(trimmed);
    return Boolean(parsed && typeof parsed === 'object' && (parsed.guardrail || parsed.guardrail_refusal));
  } catch {
    return false;
  }
}

function normalizeGuardrailConfig(input = {}) {
  const warnAfter = positiveInteger(input.warnAfter, DEFAULT_WARN_AFTER);
  const blockAfter = Math.max(warnAfter, positiveInteger(input.blockAfter, DEFAULT_BLOCK_AFTER));
  const sameToolFailureWarnAfter = positiveInteger(
    input.sameToolFailureWarnAfter,
    DEFAULT_SAME_TOOL_FAILURE_WARN_AFTER
  );
  const sameToolFailureHaltAfter = Math.max(
    sameToolFailureWarnAfter,
    positiveInteger(input.sameToolFailureHaltAfter, DEFAULT_SAME_TOOL_FAILURE_HALT_AFTER)
  );
  return {
    warnAfter,
    blockAfter,
    sameToolFailureWarnAfter,
    sameToolFailureHaltAfter,
    hardStopEnabled: booleanValue(
      input.hardStopEnabled,
      booleanValue(input.hardStop, false)
    ),
    unattended: booleanValue(input.unattended, false),
    maxCyclePeriod: Math.min(8, positiveInteger(input.maxCyclePeriod, DEFAULT_MAX_CYCLE_PERIOD, 2)),
    historyLimit: Math.max(16, positiveInteger(input.historyLimit, DEFAULT_HISTORY_LIMIT, 16)),
    idempotentTools: nameList(input.idempotentTools, IDEMPOTENT_TOOL_NAMES),
    pollerTools: nameList(input.pollerTools, POLLER_TOOL_NAMES),
    pollerSuffixes: nameList(input.pollerSuffixes, POLLER_TOOL_SUFFIXES),
    progressTools: nameList(input.progressTools, PROGRESS_TOOL_NAMES),
  };
}

const DEFAULT_CONFIG = Object.freeze(normalizeGuardrailConfig({}));

/**
 * Resolve configuration from Cortex env vars and optional overrides (CLI
 * flags). Hard stop defaults off for interactive sessions and on when the
 * process is unattended: run-approved, subagent, or explicitly marked
 * CORTEX_UNATTENDED=1 (also used by Kanban workers).
 */
export function resolveGuardrailConfig(env = {}, overrides = {}) {
  const unattended =
    booleanValue(env.CORTEX_UNATTENDED, false) ||
    booleanValue(env.CORTEX_RUN_APPROVED, false) ||
    booleanValue(env.CORTEX_SUBAGENT, false);
  const merged = {
    warnAfter: envInteger(env.CORTEX_GUARDRAIL_WARN_AFTER, DEFAULT_WARN_AFTER),
    blockAfter: envInteger(env.CORTEX_GUARDRAIL_BLOCK_AFTER, DEFAULT_BLOCK_AFTER),
    sameToolFailureWarnAfter: envInteger(
      env.CORTEX_GUARDRAIL_FAILURE_WARN_AFTER,
      DEFAULT_SAME_TOOL_FAILURE_WARN_AFTER
    ),
    sameToolFailureHaltAfter: envInteger(
      env.CORTEX_GUARDRAIL_FAILURE_HALT_AFTER,
      DEFAULT_SAME_TOOL_FAILURE_HALT_AFTER
    ),
    hardStopEnabled: booleanValue(env.CORTEX_GUARDRAIL_HARD_STOP, unattended),
    unattended,
  };
  for (const [key, value] of Object.entries(overrides || {})) {
    if (value !== undefined) merged[key] = value;
  }
  return normalizeGuardrailConfig(merged);
}

/** Whether a tool is exempt from the identical-call/cycle notices. */
export function isPollerTool(toolName, config = DEFAULT_CONFIG) {
  const name = String(toolName || '');
  if (config.pollerTools.includes(name)) return true;
  return config.pollerSuffixes.some((suffix) => name.endsWith(suffix));
}

/** Whether a tool is read-only and therefore eligible for no-progress checks. */
export function isIdempotentTool(toolName, config = DEFAULT_CONFIG) {
  return config.idempotentTools.includes(String(toolName || ''));
}

/**
 * Detect the smallest repeating trailing cycle (period 2..maxPeriod) whose
 * laps have identical tool, arguments, and results at every position. Returns
 * { period, laps } once at least two laps exist; callers compare laps against
 * warn/block thresholds. A cycle made only of pollers is ignored.
 */
export function detectIdenticalCycle(history, maxPeriod = DEFAULT_MAX_CYCLE_PERIOD) {
  const items = Array.isArray(history) ? history : [];
  for (let period = 2; period <= maxPeriod; period += 1) {
    if (items.length < period * 2) continue;
    let laps = 1;
    while (true) {
      const base = items.length - period * (laps + 1);
      if (base < 0) break;
      let equal = true;
      for (let index = 0; index < period; index += 1) {
        const left = items[base + index];
        const right = items[items.length - period + index];
        if (
          !left ||
          !right ||
          left.toolName !== right.toolName ||
          left.argsHash !== right.argsHash ||
          left.resultHash !== right.resultHash
        ) {
          equal = false;
          break;
        }
      }
      if (!equal) break;
      laps += 1;
    }
    if (laps < 2) continue;
    const tail = items.slice(items.length - period);
    if (tail.every((item) => item.repeatable)) continue;
    return { period, laps };
  }
  return null;
}

function actionRank(action) {
  switch (action) {
    case 'halt':
      return 3;
    case 'block':
      return 2;
    case 'warn':
      return 1;
    default:
      return 0;
  }
}

function describeDecision(kind, action, { toolName, count, period, phase }) {
  const leading =
    action === 'warn'
      ? 'Tool loop warning'
      : action === 'halt'
        ? 'Tool loop hard stop'
        : 'Tool loop block';
  switch (kind) {
    case 'identical_call_streak':
      return phase === 'call'
        ? `${leading}: this would be the ${formatOrdinal(count)} consecutive call to ${toolName} with identical arguments. The previous ${count - 1} returned the same result. Change the arguments or query, use a different tool, or use the result already returned.`
        : `${leading}: the same ${toolName} call with identical arguments returned the same result ${count} times in a row. Change the arguments or query, use a different tool, or use the result already returned.`;
    case 'identical_cycle':
      return phase === 'call'
        ? `${leading}: this call would continue a repeating cycle of ${period} tool calls for lap ${count}, with identical arguments and results in every prior lap. Break the cycle by changing at least one call, use a different tool, or summarize what is already known.`
        : `${leading}: a cycle of ${period} tool calls has repeated ${count} laps with identical arguments and results. Break the cycle by changing at least one call, use a different tool, or summarize what is already known.`;
    case 'same_tool_failure':
      return `${leading}: ${toolName} has failed ${count} times this turn. Inspect the latest error, try different arguments or a different tool, or report the external blocker instead of retrying.`;
    case 'idempotent_no_progress':
      return phase === 'call'
        ? `${leading}: this would be repetition ${count} of the same read-only ${toolName} call with the same arguments. Use the result already returned or change the query/path instead of repeating it.`
        : `${leading}: the read-only ${toolName} call has returned the same result ${count} times with the same arguments. Use the result already returned or change the query/path instead of repeating it.`;
    default:
      return leading;
  }
}

function makeDecision(action, kind, { toolName, count, argsHash, resultHash, period, phase, message }) {
  const suffix = action === 'warn' ? 'warning' : action;
  const decision = {
    action,
    code: `${kind}_${suffix}`,
    kind,
    toolName: toolName || '',
    count: Number(count) || 0,
    argsHash: argsHash || '',
    message: message || describeDecision(kind, action, { toolName, count, period, phase }),
  };
  if (resultHash) decision.resultHash = resultHash;
  if (period) decision.period = period;
  return decision;
}

function makeAllowDecision(toolName, argsHash, { ignored = false } = {}) {
  return {
    action: 'allow',
    code: 'allow',
    kind: 'allow',
    toolName: toolName || '',
    count: 0,
    argsHash: argsHash || '',
    message: '',
    ...(ignored ? { ignored: true } : {}),
  };
}

function freshState(turn) {
  return {
    turn,
    calls: 0,
    failures: 0,
    warnings: 0,
    blocks: 0,
    halts: 0,
    ignoredRefusals: 0,
    consecutive: null,
    noProgress: new Map(),
    sameToolFailures: new Map(),
    history: [],
    pendingHalt: null,
    lastDecision: null,
  };
}

function signatureKey(toolName, argsHash) {
  return `${toolName}\u0000${argsHash}`;
}

function serializeDecision(decision) {
  if (!decision) return null;
  return {
    action: decision.action,
    code: decision.code,
    kind: decision.kind,
    toolName: decision.toolName,
    count: decision.count,
    argsHash: decision.argsHash,
    ...(decision.resultHash ? { resultHash: decision.resultHash } : {}),
    ...(decision.period ? { period: decision.period } : {}),
  };
}

/**
 * Create a per-turn tool-call loop controller.
 *
 * @param {{config?: object}} [options]
 * @returns {{
 *   beginTurn(): void,
 *   reset(): void,
 *   onToolCall(input: {toolName: string, args?: unknown}): object,
 *   onToolResult(input: {toolName: string, args?: unknown, result?: unknown, failed?: boolean}): object,
 *   getStatus(): object
 * }}
 */
export function createToolGuardrailController(options = {}) {
  const config = normalizeGuardrailConfig(options.config || {});
  let turn = 0;
  let state = freshState(turn);

  function hardAction() {
    return config.unattended ? 'halt' : 'block';
  }

  function record(decision) {
    if (!decision || decision.action === 'allow') return decision;
    state.lastDecision = decision;
    if (decision.action === 'warn') state.warnings += 1;
    if (decision.action === 'block') state.blocks += 1;
    if (decision.action === 'halt') state.halts += 1;
    if (decision.action === 'block' || decision.action === 'halt') {
      state.pendingHalt = decision;
    }
    return decision;
  }

  function beginTurn() {
    turn += 1;
    state = freshState(turn);
  }

  function reset() {
    turn = 0;
    state = freshState(turn);
  }

  function pendingMatches(pending, toolName, argsHash) {
    switch (pending.kind) {
      case 'same_tool_failure':
        return pending.toolName === toolName;
      case 'identical_cycle': {
        if (!pending.period) return false;
        const expected = state.history[state.history.length - pending.period];
        return Boolean(expected && expected.toolName === toolName && expected.argsHash === argsHash);
      }
      case 'identical_call_streak':
      case 'idempotent_no_progress':
        return pending.toolName === toolName && pending.argsHash === argsHash;
      default:
        return pending.toolName === toolName && pending.argsHash === argsHash;
    }
  }

  function onToolCall({ toolName, args } = {}) {
    const tool = String(toolName || 'unknown');
    const argsHash = hashToolArgs(args ?? {});
    const key = signatureKey(tool, argsHash);
    state.calls += 1;

    // A previous observation already concluded that this pattern must stop.
    if (config.hardStopEnabled && state.pendingHalt && pendingMatches(state.pendingHalt, tool, argsHash)) {
      return record({
        ...state.pendingHalt,
        toolName: tool,
        argsHash,
      });
    }

    if (config.hardStopEnabled) {
      const action = hardAction();

      // Consecutive identical (tool, args, result) streak. Block the call that
      // would reach blockAfter so it never executes.
      const consecutive = state.consecutive;
      if (
        consecutive &&
        !isPollerTool(tool, config) &&
        consecutive.toolName === tool &&
        consecutive.argsHash === argsHash &&
        consecutive.count >= config.blockAfter - 1
      ) {
        return record(
          makeDecision(action, 'identical_call_streak', {
            toolName: tool,
            count: consecutive.count + 1,
            argsHash,
            resultHash: consecutive.resultHash,
            phase: 'call',
          })
        );
      }

      // Repeating multi-call cycle. The current call must be the expected next
      // call of the detected cycle before it is blocked.
      const callCycle = detectIdenticalCycle(state.history, config.maxCyclePeriod);
      if (callCycle && callCycle.laps >= config.blockAfter - 1) {
        const expected = state.history[state.history.length - callCycle.period];
        if (expected && expected.toolName === tool && expected.argsHash === argsHash) {
          return record(
            makeDecision(action, 'identical_cycle', {
              toolName: tool,
              count: callCycle.laps + 1,
              argsHash,
              period: callCycle.period,
              phase: 'call',
            })
          );
        }
      }

      // Idempotent read/search call that keeps returning the same payload,
      // even when separated by unrelated calls.
      if (isIdempotentTool(tool, config)) {
        const noProgress = state.noProgress.get(key);
        if (noProgress && noProgress.count >= config.blockAfter - 1) {
          return record(
            makeDecision(action, 'idempotent_no_progress', {
              toolName: tool,
              count: noProgress.count + 1,
              argsHash,
              resultHash: noProgress.resultHash,
              phase: 'call',
            })
          );
        }
      }
    }

    // Warnings never prevent execution, including after the block threshold
    // when hard stop is disabled (interactive warn-only mode).
    const consecutive = state.consecutive;
    if (
      consecutive &&
      !isPollerTool(tool, config) &&
      consecutive.toolName === tool &&
      consecutive.argsHash === argsHash &&
      consecutive.count >= config.warnAfter - 1
    ) {
      return record(
        makeDecision('warn', 'identical_call_streak', {
          toolName: tool,
          count: consecutive.count + 1,
          argsHash,
          resultHash: consecutive.resultHash,
          phase: 'call',
        })
      );
    }

    const callCycle = detectIdenticalCycle(state.history, config.maxCyclePeriod);
    if (callCycle && callCycle.laps >= config.warnAfter - 1) {
      const expected = state.history[state.history.length - callCycle.period];
      if (expected && expected.toolName === tool && expected.argsHash === argsHash) {
        return record(
          makeDecision('warn', 'identical_cycle', {
            toolName: tool,
            count: callCycle.laps + 1,
            argsHash,
            period: callCycle.period,
            phase: 'call',
          })
        );
      }
    }

    if (isIdempotentTool(tool, config)) {
      const noProgress = state.noProgress.get(key);
      if (noProgress && noProgress.count >= config.warnAfter - 1) {
        return record(
          makeDecision('warn', 'idempotent_no_progress', {
            toolName: tool,
            count: noProgress.count + 1,
            argsHash,
            resultHash: noProgress.resultHash,
            phase: 'call',
          })
        );
      }
    }

    return makeAllowDecision(tool, argsHash);
  }

  function onToolResult({ toolName, args, result, failed } = {}) {
    const tool = String(toolName || 'unknown');
    const argsHash = hashToolArgs(args ?? {});
    const key = signatureKey(tool, argsHash);
    const resultHash = hashToolResult(result);
    const failedFlag = typeof failed === 'boolean' ? failed : inferResultFailure(result);

    // Refusals are harness output, not new evidence. Excluding them prevents a
    // guardrail from feeding the streak that triggers a harder one.
    if (isGuardrailRefusal(result)) {
      state.ignoredRefusals += 1;
      return makeAllowDecision(tool, argsHash, { ignored: true });
    }

    if (failedFlag) state.failures += 1;

    const previousConsecutive = state.consecutive;
    if (
      previousConsecutive &&
      previousConsecutive.toolName === tool &&
      previousConsecutive.argsHash === argsHash &&
      previousConsecutive.resultHash === resultHash
    ) {
      previousConsecutive.count += 1;
    } else {
      state.consecutive = {
        toolName: tool,
        argsHash,
        resultHash,
        count: 1,
      };
    }

    state.history.push({
      toolName: tool,
      argsHash,
      resultHash,
      repeatable: isPollerTool(tool, config),
    });
    if (state.history.length > config.historyLimit) {
      state.history.splice(0, state.history.length - config.historyLimit);
    }

    if (failedFlag) {
      state.sameToolFailures.set(tool, (state.sameToolFailures.get(tool) || 0) + 1);
      state.noProgress.delete(key);
    } else {
      state.sameToolFailures.delete(tool);
      if (config.progressTools.includes(tool)) {
        // A successful mutation changes the world: earlier failures and
        // no-progress reads are stale, and a pending block should not keep
        // firing after the model changed approach.
        state.sameToolFailures.clear();
        state.noProgress.clear();
        state.pendingHalt = null;
      }
      if (isIdempotentTool(tool, config)) {
        const previous = state.noProgress.get(key);
        const count =
          previous && previous.resultHash === resultHash ? previous.count + 1 : 1;
        state.noProgress.set(key, {
          toolName: tool,
          argsHash,
          resultHash,
          count,
        });
      } else {
        state.noProgress.delete(key);
      }
    }

    let best = null;

    const consider = (decision) => {
      if (!decision) return;
      if (!best || actionRank(decision.action) > actionRank(best.action)) {
        best = decision;
      }
    };

    if (failedFlag) {
      const failureCount = state.sameToolFailures.get(tool) || 0;
      if (config.hardStopEnabled && failureCount >= config.sameToolFailureHaltAfter) {
        consider(
          makeDecision(hardAction(), 'same_tool_failure', {
            toolName: tool,
            count: failureCount,
            argsHash,
            phase: 'result',
          })
        );
      } else if (failureCount >= config.sameToolFailureWarnAfter) {
        consider(
          makeDecision('warn', 'same_tool_failure', {
            toolName: tool,
            count: failureCount,
            argsHash,
            phase: 'result',
          })
        );
      }
    }

    const consecutive = state.consecutive;
    if (consecutive && !isPollerTool(tool, config)) {
      if (config.hardStopEnabled && consecutive.count >= config.blockAfter) {
        consider(
          makeDecision(hardAction(), 'identical_call_streak', {
            toolName: tool,
            count: consecutive.count,
            argsHash,
            resultHash,
            phase: 'result',
          })
        );
      } else if (consecutive.count >= config.warnAfter) {
        consider(
          makeDecision('warn', 'identical_call_streak', {
            toolName: tool,
            count: consecutive.count,
            argsHash,
            resultHash,
            phase: 'result',
          })
        );
      }
    }

    const cycle = detectIdenticalCycle(state.history, config.maxCyclePeriod);
    if (cycle) {
      if (config.hardStopEnabled && cycle.laps >= config.blockAfter) {
        consider(
          makeDecision(hardAction(), 'identical_cycle', {
            toolName: tool,
            count: cycle.laps,
            argsHash,
            resultHash,
            period: cycle.period,
            phase: 'result',
          })
        );
      } else if (cycle.laps >= config.warnAfter) {
        consider(
          makeDecision('warn', 'identical_cycle', {
            toolName: tool,
            count: cycle.laps,
            argsHash,
            resultHash,
            period: cycle.period,
            phase: 'result',
          })
        );
      }
    }

    if (!failedFlag && isIdempotentTool(tool, config)) {
      const noProgress = state.noProgress.get(key);
      if (noProgress) {
        if (config.hardStopEnabled && noProgress.count >= config.blockAfter) {
          consider(
            makeDecision(hardAction(), 'idempotent_no_progress', {
              toolName: tool,
              count: noProgress.count,
              argsHash,
              resultHash,
              phase: 'result',
            })
          );
        } else if (noProgress.count >= config.warnAfter) {
          consider(
            makeDecision('warn', 'idempotent_no_progress', {
              toolName: tool,
              count: noProgress.count,
              argsHash,
              resultHash,
              phase: 'result',
            })
          );
        }
      }
    }

    if (best) return record(best);
    return makeAllowDecision(tool, argsHash);
  }

  function getStatus() {
    const cycle = detectIdenticalCycle(state.history, config.maxCyclePeriod);
    return {
      version: GUARDRAIL_VERSION,
      turn: state.turn,
      config: {
        warnAfter: config.warnAfter,
        blockAfter: config.blockAfter,
        sameToolFailureWarnAfter: config.sameToolFailureWarnAfter,
        sameToolFailureHaltAfter: config.sameToolFailureHaltAfter,
        hardStopEnabled: config.hardStopEnabled,
        unattended: config.unattended,
        maxCyclePeriod: config.maxCyclePeriod,
        historyLimit: config.historyLimit,
      },
      counts: {
        calls: state.calls,
        failures: state.failures,
        warnings: state.warnings,
        blocks: state.blocks,
        halts: state.halts,
        ignoredRefusals: state.ignoredRefusals,
      },
      consecutive: state.consecutive
        ? {
            toolName: state.consecutive.toolName,
            argsHash: state.consecutive.argsHash,
            resultHash: state.consecutive.resultHash,
            count: state.consecutive.count,
          }
        : null,
      cycle: cycle ? { period: cycle.period, laps: cycle.laps } : null,
      noProgress: [...state.noProgress.values()]
        .sort((left, right) => right.count - left.count)
        .slice(0, 8)
        .map((entry) => ({
          toolName: entry.toolName,
          argsHash: entry.argsHash,
          resultHash: entry.resultHash,
          count: entry.count,
        })),
      sameToolFailures: Object.fromEntries(state.sameToolFailures),
      pendingHalt: serializeDecision(state.pendingHalt),
      lastDecision: serializeDecision(state.lastDecision),
      recentCalls: state.history.slice(-8).map((entry) => ({
        toolName: entry.toolName,
        argsHash: entry.argsHash,
        resultHash: entry.resultHash,
      })),
    };
  }

  return {
    beginTurn,
    reset,
    onToolCall,
    onToolResult,
    getStatus,
  };
}

/** Human-readable reason for a blocked/halted tool call (no raw arguments). */
export function buildBlockedReason(decision) {
  if (!decision) return `${GUARDRAIL_MARKER} Blocked: tool loop guardrail`;
  const verb = decision.action === 'halt' ? 'Halted' : 'Blocked';
  return `${GUARDRAIL_MARKER} ${verb} ${decision.toolName || 'tool'}: ${decision.message}`;
}

/** Notice appended to a tool result for warn/block/halt observations. */
export function formatGuardrailNotice(decision) {
  if (!decision || decision.action === 'allow') return null;
  const label =
    decision.action === 'halt'
      ? 'hard stop'
      : decision.action === 'block'
        ? 'block'
        : 'warning';
  return `\n\n${GUARDRAIL_MARKER} Tool loop ${label} (${decision.code}, count=${decision.count}): ${decision.message}`;
}
