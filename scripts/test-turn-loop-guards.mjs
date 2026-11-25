/**
 * T004 regression suite for empty_response_guard, unified TurnBudget, and
 * structured onTurnSettled pipeline (`server/turn-loop-guards.mjs`).
 *
 * Run: node --test scripts/test-turn-loop-guards.mjs
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_EMPTY_RETRY_BUDGET,
  REDUCED_EMPTY_RETRY_BUDGET,
  createEmptyResponseGuard,
  createRetryHealthTracker,
  createTokenBudgetContinuationGuard,
  createTurnBudget,
  isBudgetFailure,
  normalizeBudgetWarningRatio,
  runTurnSettledPipeline,
  runTurnSettledPipelineSync,
} from '../server/turn-loop-guards.mjs';

test('empty_response_guard: 2 consecutive deterministic empties skip remaining retries and trigger fallback', () => {
  const guard = createEmptyResponseGuard();

  const first = guard.recordAttempt({
    model: 'claude-sonnet-4-5',
    provider: 'anthropic',
    finishReason: 'stop',
    usage: { inputTokens: 12_000, outputTokens: 0 },
    observedGeneration: false,
  });
  assert.equal(first.action, 'retry');
  assert.equal(first.deterministicEmpty, false);
  assert.equal(first.budget, DEFAULT_EMPTY_RETRY_BUDGET);

  const second = guard.recordAttempt({
    model: 'claude-sonnet-4-5',
    provider: 'anthropic',
    finishReason: 'stop',
    usage: { inputTokens: 12_000, outputTokens: 0 },
    observedGeneration: false,
  });
  assert.equal(second.action, 'fallback');
  assert.equal(second.reason, 'deterministic_empty');
  assert.equal(second.deterministicEmpty, true);
  assert.ok(second.notice);

  // Reset clears the streak cleanly
  guard.reset();
  assert.equal(guard.getStatus().attempts, 0);
  assert.equal(guard.getStatus().deterministicEmpty, false);
});

test('empty_response_guard: reasoning tokens or mixed signatures fail open to full retry budget', () => {
  const guard = createEmptyResponseGuard();

  // Reasoning tokens prove genuine generation -> NOT deterministic empty
  const r1 = guard.recordAttempt({
    model: 'deepseek-reasoner',
    provider: 'deepseek',
    finishReason: 'stop',
    usage: { inputTokens: 5000, outputTokens: 0, reasoningTokens: 420 },
    observedGeneration: true,
  });
  const r2 = guard.recordAttempt({
    model: 'deepseek-reasoner',
    provider: 'deepseek',
    finishReason: 'stop',
    usage: { inputTokens: 5000, outputTokens: 0, reasoningTokens: 310 },
    observedGeneration: true,
  });
  assert.equal(r1.action, 'retry');
  assert.equal(r2.action, 'retry');
  assert.equal(r2.deterministicEmpty, false);

  // Third attempt hits normal retry budget (3)
  const r3 = guard.recordAttempt({
    model: 'deepseek-reasoner',
    provider: 'deepseek',
    finishReason: 'stop',
    usage: { inputTokens: 5000, outputTokens: 0, reasoningTokens: 200 },
    observedGeneration: true,
  });
  assert.equal(r3.action, 'fallback');
  assert.equal(r3.reason, 'retry_budget_exhausted');
});

test('empty_response_guard: high per-attempt cost >= $0.25 reduces retry budget from 3 to 1', () => {
  const guard = createEmptyResponseGuard({ costThresholdUsd: 0.25 });

  const expensive = guard.recordAttempt({
    model: 'claude-opus-4-6',
    provider: 'anthropic',
    finishReason: 'stop',
    usage: { inputTokens: 90_000, outputTokens: 0 },
    observedGeneration: false,
    estimatedCostUsd: 0.32,
  });
  assert.equal(expensive.action, 'fallback');
  assert.equal(expensive.reason, 'cost_budget_exhausted');
  assert.equal(expensive.budget, REDUCED_EMPTY_RETRY_BUDGET);
  assert.equal(expensive.costReduced, true);
  assert.equal(expensive.streakCostUsd, 0.32);

  // Disabled guard fails open to full budget even at high cost
  const disabled = createEmptyResponseGuard({ enabled: false, costThresholdUsd: 0.25 });
  const attempt = disabled.recordAttempt({
    model: 'claude-opus-4-6',
    provider: 'anthropic',
    finishReason: 'stop',
    estimatedCostUsd: 1.5,
  });
  assert.equal(attempt.action, 'retry');
  assert.equal(attempt.budget, DEFAULT_EMPTY_RETRY_BUDGET);
});

test('TurnBudget: consume/refund accounting, one-shot wrap-up warning at ratio, and hard exhaustion', () => {
  assert.equal(normalizeBudgetWarningRatio(0.8), 0.8);
  assert.equal(normalizeBudgetWarningRatio(0), null);
  assert.equal(normalizeBudgetWarningRatio(1), null);
  assert.equal(normalizeBudgetWarningRatio(true), null);

  const budget = createTurnBudget({ maxIterations: 5, warningRatio: 0.8 });
  assert.equal(budget.consume().warningMessage, null); // 1/5
  assert.equal(budget.consume().warningMessage, null); // 2/5
  assert.equal(budget.consume().warningMessage, null); // 3/5

  // 4/5 = 0.80 -> emits one-shot wrap-up notice
  const warned = budget.consume();
  assert.equal(warned.allowed, true);
  assert.equal(warned.nearLimit, true);
  assert.ok(warned.warningMessage);

  // Refunding and re-consuming does not spam duplicate warnings
  budget.refund();
  const reConsumed = budget.consume();
  assert.equal(reConsumed.warningMessage, null);

  // 5/5 hits exhaustion, 6th is denied
  const fifth = budget.consume();
  assert.equal(fifth.allowed, true);
  assert.equal(fifth.exhausted, true);
  const sixth = budget.consume();
  assert.equal(sixth.allowed, false);
  assert.equal(sixth.remainingIterations, 0);

  budget.reset();
  assert.equal(budget.getStatus().usedIterations, 0);
});

test('onTurnSettled pipeline (async & sync): isolates stage errors so terminal done always executes', async () => {
  const order = [];
  const asyncReport = await runTurnSettledPipeline([
    {
      name: 'checkpoint',
      run: async () => {
        order.push('checkpoint');
        throw new Error('disk full');
      },
    },
    {
      name: 'doneEvent',
      run: () => {
        order.push('doneEvent');
        return 'emitted';
      },
    },
  ]);

  assert.deepEqual(order, ['checkpoint', 'doneEvent']);
  assert.equal(asyncReport.stages[0].ok, false);
  assert.match(asyncReport.stages[0].error, /disk full/);
  assert.equal(asyncReport.stages[1].ok, true);
  assert.equal(asyncReport.results.doneEvent, 'emitted');

  const syncOrder = [];
  const syncReport = runTurnSettledPipelineSync([
    {
      name: 'badStage',
      run: () => {
        syncOrder.push('badStage');
        throw new Error('boom');
      },
    },
    {
      name: 'finalStage',
      run: () => {
        syncOrder.push('finalStage');
        return 42;
      },
    },
  ]);
  assert.deepEqual(syncOrder, ['badStage', 'finalStage']);
  assert.equal(syncReport.stages[0].ok, false);
  assert.equal(syncReport.stages[1].ok, true);
  assert.equal(syncReport.results.finalStage, 42);
});

test('TokenBudgetContinuationGuard: stops on diminishing returns (<500 delta twice after 3 continuations) or >=90% budget', () => {
  const guard = createTokenBudgetContinuationGuard({ budgetTokens: 10_000 });

  assert.equal(guard.check(2_000).action, 'continue'); // #1 delta 2000
  assert.equal(guard.check(4_000).action, 'continue'); // #2 delta 2000
  assert.equal(guard.check(4_200).action, 'continue'); // #3 delta 200 (<500, prev was 2000)

  // #4: continuationCount === 3, delta 150 (<500) AND lastDelta 200 (<500) -> diminishing returns stop!
  const stopped = guard.check(4_350);
  assert.equal(stopped.action, 'stop');
  assert.equal(stopped.completionEvent.diminishingReturns, true);
  assert.equal(stopped.completionEvent.continuationCount, 3);

  // Separate guard hitting 90% budget stops cleanly without diminishing flag
  const capGuard = createTokenBudgetContinuationGuard({ budgetTokens: 10_000 });
  assert.equal(capGuard.check(5_000).action, 'continue');
  const atCap = capGuard.check(9_100);
  assert.equal(atCap.action, 'stop');
  assert.equal(atCap.completionEvent.diminishingReturns, false);
  assert.equal(atCap.completionEvent.pct, 91);
});

test('isBudgetFailure & RetryHealthTracker: distinguishes budget_exceeded from 429/401 and enforces monotonic seq', () => {
  assert.equal(isBudgetFailure({ status: 429, code: 'RATE_LIMIT', message: 'Budget has been exceeded' }), false);
  assert.equal(isBudgetFailure({ status: 401, code: 'AUTH_ERROR' }), false);
  assert.equal(isBudgetFailure({ code: 'budget_exceeded' }), true);
  assert.equal(isBudgetFailure({ message: 'Error 400: {"error":{"type":"budget_exceeded"}}' }), true);
  assert.equal(isBudgetFailure({ message: 'Budget has been exceeded.' }), true);

  const tracker = createRetryHealthTracker();
  tracker.observe('s1', {
    type: 'llm/retry',
    seq: 10,
    time: 1_700_000_000_000,
    data: { retryId: 'r1', provider: 'anthropic', retry: 1, failure: { code: 'budget_exceeded' } },
  });
  assert.equal(tracker.get('s1').attempts, 1);
  assert.equal(tracker.list().length, 1);

  // Out-of-order older seq is ignored
  tracker.observe('s1', {
    type: 'turn/end',
    seq: 9,
    time: 1_700_000_001_000,
    data: {},
  });
  assert.equal(tracker.get('s1').attempts, 1);

  // Newer turn/end clears active retry wait
  tracker.observe('s1', {
    type: 'turn/end',
    seq: 11,
    time: 1_700_000_002_000,
    data: {},
  });
  assert.equal(tracker.get('s1'), null);
});
