/**
 * Cortex Turn Loop Guards, Unified Turn Budget & Structured onTurnSettled Pipeline (T004).
 *
 * Policy provenance (Hermes Agent, MIT; reimplemented cleanly in JS):
 * - Empty response guard (`empty_response_guard.py`):
 *   1. Deterministic-empty: >= 2 consecutive empties from the exact same
 *      `(model, provider, finishReason)` where either usage proves zero output
 *      (`inputTokens > 0 && outputTokens + reasoningTokens === 0`) OR usage is
 *      absent and no content/reasoning was observed -> skip remaining retries
 *      and trigger fallback/stop immediately.
 *   2. Cost-aware retry budget: when a single empty attempt's estimated USD
 *      cost meets or exceeds `costThresholdUsd` (default $0.25), reduce retry
 *      budget from 3 to 1. Unknown pricing or mixed evidence fail open.
 * - Iteration / Turn budget (`iteration_budget.py`):
 *   Unified consume/refund budget counter with a one-shot wrap-up notice once
 *   usage crosses `warningRatio` (default 0.80).
 * - Structured `onTurnSettled` pipeline:
 *   Deterministic sequential settlement runner with per-stage error isolation
 *   so non-critical post-turn hooks (checkpoints, background review) can never
 *   block or break the terminal `done` event.
 */

export const DEFAULT_EMPTY_RETRY_BUDGET = 3;
export const REDUCED_EMPTY_RETRY_BUDGET = 1;
export const DEFAULT_EMPTY_COST_THRESHOLD_USD = 0.25;

export const DEFAULT_TURN_MAX_ITERATIONS = 60;
export const DEFAULT_BUDGET_WARNING_RATIO = 0.8;

function finitePositiveNumber(value, fallback) {
  if (value === null || value === undefined || typeof value === 'boolean') return fallback;
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

function positiveInt(value, fallback) {
  if (value === null || value === undefined || typeof value === 'boolean') return fallback;
  const num = Number(value);
  return Number.isFinite(num) && num >= 1 ? Math.trunc(num) : fallback;
}

/**
 * Normalize a budget warning ratio strictly in `(0, 1)`, or `null` when off/invalid.
 */
export function normalizeBudgetWarningRatio(value) {
  if (value === null || value === undefined || typeof value === 'boolean') return null;
  const num = Number(value);
  return Number.isFinite(num) && num > 0 && num < 1 ? num : null;
}

/**
 * Empty-response streak guard.
 *
 * Call `recordAttempt(...)` on each empty assistant completion, and call
 * `reset()` whenever a turn starts, succeeds with non-empty output, executes a
 * tool, compacts context, or switches to a fallback model.
 */
export function createEmptyResponseGuard({
  enabled = true,
  defaultBudget = DEFAULT_EMPTY_RETRY_BUDGET,
  reducedBudget = REDUCED_EMPTY_RETRY_BUDGET,
  costThresholdUsd = DEFAULT_EMPTY_COST_THRESHOLD_USD,
} = {}) {
  const isEnabled = enabled !== false;
  const maxRetries = positiveInt(defaultBudget, DEFAULT_EMPTY_RETRY_BUDGET);
  const lowRetries = Math.min(maxRetries, positiveInt(reducedBudget, REDUCED_EMPTY_RETRY_BUDGET));
  const thresholdUsd = finitePositiveNumber(costThresholdUsd, DEFAULT_EMPTY_COST_THRESHOLD_USD);

  /** @type {Array<{ model: string, provider: string, finishReason: string, usagePresent: boolean, zeroOutput: boolean, observedGeneration: boolean }>} */
  let attempts = [];
  let streakCostUsd = 0;

  function evaluateZeroOutput(usage) {
    if (!usage || typeof usage !== 'object') {
      return { usagePresent: false, zeroOutput: false };
    }
    const inputTokens = Number(usage.inputTokens ?? usage.input ?? usage.prompt_tokens ?? 0);
    const rawOutput = usage.outputTokens ?? usage.output ?? usage.completion_tokens;
    const reasoningTokens = Number(usage.reasoningTokens ?? usage.reasoning_tokens ?? 0) || 0;
    if (rawOutput === undefined || rawOutput === null || !Number.isFinite(Number(rawOutput))) {
      return { usagePresent: false, zeroOutput: false };
    }
    if (!Number.isFinite(inputTokens) || inputTokens <= 0) {
      // Present-but-empty proxy usage object: no proof, fail open.
      return { usagePresent: false, zeroOutput: false };
    }
    const outputTokens = Number(rawOutput);
    return {
      usagePresent: true,
      zeroOutput: outputTokens + reasoningTokens === 0,
    };
  }

  function isDeterministicEmpty() {
    if (!isEnabled || attempts.length < 2) return false;
    const first = attempts[0];
    const sameSignature = attempts.every(
      (item) =>
        item.model === first.model &&
        item.provider === first.provider &&
        item.finishReason === first.finishReason
    );
    if (!sameSignature) return false;

    const usageProvesEmpty = attempts.every((item) => item.usagePresent && item.zeroOutput);
    const responseProvesEmpty = attempts.every((item) => !item.usagePresent && !item.observedGeneration);
    return usageProvesEmpty || responseProvesEmpty;
  }

  function recordAttempt({
    model = '',
    provider = '',
    finishReason = '',
    usage = null,
    observedGeneration = true,
    estimatedCostUsd = null,
  } = {}) {
    const { usagePresent, zeroOutput } = evaluateZeroOutput(usage);
    attempts.push({
      model: String(model || ''),
      provider: String(provider || ''),
      finishReason: String(finishReason || ''),
      usagePresent,
      zeroOutput,
      observedGeneration: Boolean(observedGeneration),
    });

    const attemptCost =
      estimatedCostUsd !== null &&
      estimatedCostUsd !== undefined &&
      typeof estimatedCostUsd !== 'boolean' &&
      Number.isFinite(Number(estimatedCostUsd)) &&
      Number(estimatedCostUsd) > 0
        ? Number(estimatedCostUsd)
        : null;

    if (attemptCost !== null) {
      streakCostUsd += attemptCost;
    }

    const costReduced = isEnabled && attemptCost !== null && attemptCost >= thresholdUsd;
    const budget = costReduced ? lowRetries : maxRetries;
    const deterministicEmpty = isDeterministicEmpty();

    if (deterministicEmpty) {
      return {
        action: 'fallback',
        reason: 'deterministic_empty',
        attempts: attempts.length,
        budget,
        streakCostUsd: streakCostUsd > 0 ? Number(streakCostUsd.toFixed(6)) : null,
        deterministicEmpty: true,
        costReduced,
        notice: '连续两次收到确定性空回复，已跳过多余重试并切换处理路径。',
      };
    }

    if (attempts.length >= budget) {
      return {
        action: 'fallback',
        reason: costReduced ? 'cost_budget_exhausted' : 'retry_budget_exhausted',
        attempts: attempts.length,
        budget,
        streakCostUsd: streakCostUsd > 0 ? Number(streakCostUsd.toFixed(6)) : null,
        deterministicEmpty: false,
        costReduced,
        notice: costReduced
          ? '单次空回复成本较高，已提前止损避免重复计费。'
          : '空回复重试已达上限，已停止重试。',
      };
    }

    return {
      action: 'retry',
      reason: 'retry_allowed',
      attempts: attempts.length,
      budget,
      streakCostUsd: streakCostUsd > 0 ? Number(streakCostUsd.toFixed(6)) : null,
      deterministicEmpty: false,
      costReduced,
      notice: null,
    };
  }

  function reset() {
    attempts = [];
    streakCostUsd = 0;
  }

  function getStatus() {
    return {
      enabled: isEnabled,
      attempts: attempts.length,
      deterministicEmpty: isDeterministicEmpty(),
      streakCostUsd: streakCostUsd > 0 ? Number(streakCostUsd.toFixed(6)) : null,
      defaultBudget: maxRetries,
      reducedBudget: lowRetries,
      costThresholdUsd: thresholdUsd,
    };
  }

  return {
    recordAttempt,
    reset,
    getStatus,
  };
}

/**
 * Unified per-turn iteration & tool-call budget with one-shot wrap-up notice.
 */
export function createTurnBudget({
  maxIterations = DEFAULT_TURN_MAX_ITERATIONS,
  maxToolCalls = null,
  warningRatio = DEFAULT_BUDGET_WARNING_RATIO,
} = {}) {
  const iterCap = positiveInt(maxIterations, DEFAULT_TURN_MAX_ITERATIONS);
  const toolCap = maxToolCalls === null || maxToolCalls === undefined ? null : positiveInt(maxToolCalls, 1);
  const warnRatio = normalizeBudgetWarningRatio(warningRatio);

  let usedIterations = 0;
  let usedToolCalls = 0;
  let warningEmitted = false;

  function ratioOf(used, cap) {
    return cap > 0 ? Math.min(1, used / cap) : 0;
  }

  function snapshot(justWarned = false) {
    const iterRatio = ratioOf(usedIterations, iterCap);
    const toolRatio = toolCap !== null ? ratioOf(usedToolCalls, toolCap) : 0;
    const ratio = Math.max(iterRatio, toolRatio);
    const exhausted = usedIterations >= iterCap || (toolCap !== null && usedToolCalls >= toolCap);
    const nearLimit = !exhausted && warnRatio !== null && ratio >= warnRatio;
    return {
      usedIterations,
      maxIterations: iterCap,
      remainingIterations: Math.max(0, iterCap - usedIterations),
      usedToolCalls,
      maxToolCalls: toolCap,
      remainingToolCalls: toolCap !== null ? Math.max(0, toolCap - usedToolCalls) : null,
      ratio: Number(ratio.toFixed(4)),
      nearLimit,
      exhausted,
      warningMessage: justWarned
        ? `当前轮次已消耗 ${Math.round(ratio * 100)}% 执行预算（剩余 ${Math.max(0, iterCap - usedIterations)} 步），建议准备收敛并输出最终结果。`
        : null,
    };
  }

  function maybeEmitWarning() {
    if (warningEmitted || warnRatio === null) return false;
    const iterRatio = ratioOf(usedIterations, iterCap);
    const toolRatio = toolCap !== null ? ratioOf(usedToolCalls, toolCap) : 0;
    const exhausted = usedIterations >= iterCap || (toolCap !== null && usedToolCalls >= toolCap);
    if (!exhausted && Math.max(iterRatio, toolRatio) >= warnRatio) {
      warningEmitted = true;
      return true;
    }
    return false;
  }

  function consume(kind = 'iteration') {
    if (kind === 'tool') {
      if (toolCap !== null && usedToolCalls >= toolCap) {
        return { allowed: false, ...snapshot(false) };
      }
      usedToolCalls += 1;
      const justWarned = maybeEmitWarning();
      return { allowed: true, ...snapshot(justWarned) };
    }
    if (usedIterations >= iterCap) {
      return { allowed: false, ...snapshot(false) };
    }
    usedIterations += 1;
    const justWarned = maybeEmitWarning();
    return { allowed: true, ...snapshot(justWarned) };
  }

  function refund(kind = 'iteration') {
    if (kind === 'tool') {
      if (usedToolCalls > 0) usedToolCalls -= 1;
    } else if (usedIterations > 0) {
      usedIterations -= 1;
    }
    return snapshot(false);
  }

  function reset() {
    usedIterations = 0;
    usedToolCalls = 0;
    warningEmitted = false;
  }

  return {
    consume,
    refund,
    reset,
    getStatus: () => snapshot(false),
  };
}

/**
 * Execute an ordered list of end-of-turn settlement stages (`onTurnSettled`).
 *
 * Each stage receives `(context, results)` where `results` maps prior stage names
 * to their return values. A failing stage is captured and isolated so downstream
 * critical stages (such as emitting the terminal `done` event) always run.
 */
export async function runTurnSettledPipeline(stages, context = {}) {
  const startedAt = Date.now();
  const stageReports = [];
  const results = {};

  for (const stage of Array.isArray(stages) ? stages : []) {
    if (!stage || typeof stage.run !== 'function') continue;
    const name = String(stage.name || 'unnamed');
    const stageStart = Date.now();
    try {
      const value = await stage.run(context, results);
      results[name] = value;
      stageReports.push({
        name,
        ok: true,
        durationMs: Date.now() - stageStart,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      stageReports.push({
        name,
        ok: false,
        durationMs: Date.now() - stageStart,
        error: message,
      });
      if (typeof stage.onError === 'function') {
        try {
          stage.onError(error, context);
        } catch {
          // Error handler itself must never break settlement.
        }
      }
    }
  }

  return {
    settledAt: Date.now(),
    totalDurationMs: Date.now() - startedAt,
    stages: stageReports,
    results,
  };
}

/**
 * Synchronous variant of `runTurnSettledPipeline` for event-loop paths (e.g. WS
 * NDJSON handlers) that must emit `turn_file_report` -> `done` -> `releaseTurn()`
 * synchronously before the next frame in the same buffer is processed.
 */
export function runTurnSettledPipelineSync(stages, context = {}) {
  const startedAt = Date.now();
  const stageReports = [];
  const results = {};

  for (const stage of Array.isArray(stages) ? stages : []) {
    if (!stage || typeof stage.run !== 'function') continue;
    const name = String(stage.name || 'unnamed');
    const stageStart = Date.now();
    try {
      const value = stage.run(context, results);
      results[name] = value;
      stageReports.push({
        name,
        ok: true,
        durationMs: Date.now() - stageStart,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      stageReports.push({
        name,
        ok: false,
        durationMs: Date.now() - stageStart,
        error: message,
      });
      if (typeof stage.onError === 'function') {
        try {
          stage.onError(error, context);
        } catch {
          // Error handler itself must never break settlement.
        }
      }
    }
  }

  return {
    settledAt: Date.now(),
    totalDurationMs: Date.now() - startedAt,
    stages: stageReports,
    results,
  };
}

/**
 * Diminishing-returns continuation guard for token-budgeted turns.
 * Adapted from `claude-code/src/query/tokenBudget.ts`:
 * stops auto-continuation once either `>= 90%` of budget is consumed OR after
 * `minContinuationsForDiminishing` (default 3) continuations when two
 * consecutive continuations each produce fewer than `diminishingThreshold`
 * (default 500) tokens.
 */
export function createTokenBudgetContinuationGuard({
  budgetTokens = null,
  completionThreshold = 0.9,
  diminishingThreshold = 500,
  minContinuationsForDiminishing = 3,
  now = () => Date.now(),
} = {}) {
  const budget = finitePositiveNumber(budgetTokens, null);
  let continuationCount = 0;
  let lastDeltaTokens = 0;
  let lastTotalTokens = 0;
  let startedAt = now();

  function check(globalTurnTokens) {
    if (budget === null || budget <= 0) {
      return { action: 'stop', completionEvent: null };
    }
    const turnTokens = Math.max(0, Number(globalTurnTokens) || 0);
    const pct = Math.round((turnTokens / budget) * 100);
    const deltaSinceLast = Math.max(0, turnTokens - lastTotalTokens);

    const isDiminishing =
      continuationCount >= minContinuationsForDiminishing &&
      deltaSinceLast < diminishingThreshold &&
      lastDeltaTokens < diminishingThreshold;

    if (!isDiminishing && turnTokens < budget * completionThreshold) {
      continuationCount += 1;
      lastDeltaTokens = deltaSinceLast;
      lastTotalTokens = turnTokens;
      return {
        action: 'continue',
        continuationCount,
        pct,
        turnTokens,
        budget,
        deltaTokens: deltaSinceLast,
      };
    }

    return {
      action: 'stop',
      completionEvent:
        isDiminishing || continuationCount > 0
          ? {
              continuationCount,
              pct,
              turnTokens,
              budget,
              diminishingReturns: isDiminishing,
              durationMs: Math.max(0, now() - startedAt),
            }
          : null,
    };
  }

  function reset() {
    continuationCount = 0;
    lastDeltaTokens = 0;
    lastTotalTokens = 0;
    startedAt = now();
  }

  return { check, reset };
}

/**
 * Identify structured model budget exhaustion without misclassifying auth,
 * rate-limit (429), or context-window errors.
 * Adapted from `dsh-superagent-prototype/src/app/retry-health.ts`.
 */
export function isBudgetFailure(failure) {
  if (!failure || typeof failure !== 'object' || Array.isArray(failure)) return false;
  const status = Number(failure.status);
  if ([401, 403, 429].includes(status)) return false;
  if (typeof failure.code === 'string' && /AUTH|RATE_LIMIT|CONTEXT|TOKEN_LIMIT/i.test(failure.code)) {
    return false;
  }
  if (failure.type === 'budget_exceeded' || failure.code === 'budget_exceeded') return true;
  if (typeof failure.message !== 'string') return false;
  const msg = failure.message.slice(0, 8192);
  const brace = msg.indexOf('{');
  if (brace >= 0) {
    try {
      const parsed = JSON.parse(msg.slice(brace));
      const inner = parsed && typeof parsed.error === 'object' ? parsed.error : parsed;
      if (inner?.type === 'budget_exceeded' || inner?.code === 'budget_exceeded') return true;
    } catch {
      // Plain-text fallback below.
    }
  }
  return /\bBudget has been exceeded(?:!|[.:]|$)/i.test(msg);
}

/**
 * Per-session retry health tracker with monotonic sequence watermark.
 * Adapted from `dsh-superagent-prototype/src/app/retry-health.ts`.
 */
export function createRetryHealthTracker() {
  const sessions = new Map();

  function observe(sessionId, event) {
    if (!sessionId || !event || typeof event !== 'object') return;
    if (!Number.isSafeInteger(event.seq) || event.seq < 0) return;
    if (!Number.isFinite(event.time) || event.time < 0) return;

    let state = sessions.get(sessionId);
    if (!state) {
      state = { seq: -1, active: null };
      sessions.set(sessionId, state);
    }
    if (event.seq <= state.seq) return;
    state.seq = event.seq;

    if (event.type === 'turn/end' || event.type === 'assistant/message') {
      state.active = null;
      return;
    }
    if (event.type !== 'llm/retry') return;

    const data = event.data && typeof event.data === 'object' ? event.data : null;
    if (!data || typeof data.retryId !== 'string' || !data.retryId) return;
    if (!Number.isInteger(data.retry) || data.retry < 1) return;
    if (!isBudgetFailure(data.failure)) {
      state.active = null;
      return;
    }

    const provider =
      typeof data.provider === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(data.provider)
        ? data.provider
        : 'unknown';
    const previous =
      state.active && state.active.retryId === data.retryId && state.active.provider === provider
        ? state.active
        : null;
    if (previous && data.retry <= previous.attempts) return;

    const at = new Date(event.time).toISOString();
    state.active = {
      retryId: data.retryId,
      sessionId,
      provider,
      attempts: data.retry,
      since: previous ? previous.since : at,
      lastAt: at,
    };
  }

  function clear(sessionId) {
    const state = sessions.get(sessionId);
    if (state) state.active = null;
  }

  function get(sessionId) {
    const active = sessions.get(sessionId)?.active;
    return active ? { ...active } : null;
  }

  function list() {
    const out = [];
    for (const state of sessions.values()) {
      if (state.active) out.push({ ...state.active });
    }
    return out;
  }

  return { observe, clear, get, list };
}
