import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  AUTOCOMPACT_BUFFER_TOKENS,
  MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES,
  MAX_OUTPUT_TOKENS_FOR_SUMMARY,
  buildCompactPreservationContext,
  calculateContextWatermarks,
  createCompactionController,
  getEffectiveContextWindowSize,
  isPromptTooLongError,
  shouldTriggerTimeBasedMicrocompact,
} from '../server/context-compaction-controller.mjs';

test('effective window & 4-tier watermarks match Claude Code autoCompact.ts formulas', () => {
  // 128K window: 128K - 20K summary reserve = 108K effective
  // autoCompact = 108K - 13K = 95K (74.2%), warning = 95K - 20K = 75K, blocking = 108K - 3K = 105K (82.0%)
  assert.equal(getEffectiveContextWindowSize(128_000), 108_000);
  const w128 = calculateContextWatermarks(96_000, 128_000);
  assert.equal(w128.effectiveWindow, 108_000);
  assert.equal(w128.warningThreshold, 75_000);
  assert.equal(w128.autoCompactThreshold, 95_000);
  assert.equal(w128.blockingLimit, 105_000);
  assert.equal(w128.isAboveWarning, true);
  assert.equal(w128.isAboveAutoCompact, true);
  assert.equal(w128.isAtBlockingLimit, false);

  const wBlocking = calculateContextWatermarks(106_000, 128_000);
  assert.equal(wBlocking.isAtBlockingLimit, true);

  // 200K window: effective = 180K, autoCompact = 167K, blocking = 177K
  const w200 = calculateContextWatermarks(170_000, 200_000);
  assert.equal(w200.effectiveWindow, 200_000 - MAX_OUTPUT_TOKENS_FOR_SUMMARY);
  assert.equal(w200.autoCompactThreshold, 180_000 - AUTOCOMPACT_BUFFER_TOKENS);
  assert.equal(w200.isAboveAutoCompact, true);
  assert.equal(w200.isAtBlockingLimit, false);

  // Small 32K model never underflows
  const w32 = calculateContextWatermarks(20_000, 32_000);
  assert.ok(w32.effectiveWindow > 0);
  assert.ok(w32.autoCompactThreshold > 0 && w32.autoCompactThreshold < w32.blockingLimit);

  // pctOverride can tighten threshold but never loosen beyond effective - buffer
  const tightened = calculateContextWatermarks(70_000, 128_000, { pctOverride: 0.6 });
  assert.equal(tightened.autoCompactThreshold, Math.floor(108_000 * 0.6));
  assert.equal(tightened.isAboveAutoCompact, true);
});

test('time-based microcompact triggers only after cache TTL expires and above warning line', () => {
  const MIN = 60_000;
  // 5m cache tier: 3m gap -> do not break warm cache
  assert.equal(
    shouldTriggerTimeBasedMicrocompact({
      lastAssistantAt: 1000,
      now: 1000 + 3 * MIN,
      cacheTier: '5m',
      tokens: 80_000,
      contextWindow: 128_000,
    }),
    false,
  );
  // 5m cache tier: 8m gap + above warning (75K) -> zero-loss shrink
  assert.equal(
    shouldTriggerTimeBasedMicrocompact({
      lastAssistantAt: 1000,
      now: 1000 + 8 * MIN,
      cacheTier: '5m',
      tokens: 80_000,
      contextWindow: 128_000,
    }),
    true,
  );
  // 1h cache tier: 30m gap -> cache still warm, skip!
  assert.equal(
    shouldTriggerTimeBasedMicrocompact({
      lastAssistantAt: 1000,
      now: 1000 + 30 * MIN,
      cacheTier: '1h',
      tokens: 80_000,
      contextWindow: 128_000,
    }),
    false,
  );
  // 1h cache tier: 65m gap -> cache expired, trigger!
  assert.equal(
    shouldTriggerTimeBasedMicrocompact({
      lastAssistantAt: 1000,
      now: 1000 + 65 * MIN,
      cacheTier: '1h',
      tokens: 80_000,
      contextWindow: 128_000,
    }),
    true,
  );
  // Below warning watermark -> no need to compact even after long idle
  assert.equal(
    shouldTriggerTimeBasedMicrocompact({
      lastAssistantAt: 1000,
      now: 1000 + 90 * MIN,
      cacheTier: '1h',
      tokens: 20_000,
      contextWindow: 128_000,
    }),
    false,
  );
});

test('consecutive failure circuit breaker trips at 3 failures and resets on manual override or success', () => {
  let clock = 100_000;
  const ctrl = createCompactionController({ cooldownMs: 1000, now: () => clock });
  ctrl.observeUsage({ tokens: 98_000, contextWindow: 128_000, at: clock });

  for (let i = 1; i <= MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES; i += 1) {
    ctrl.beginTurn();
    clock += 5000;
    const post = ctrl.evaluatePostTurn();
    assert.equal(post.shouldCompact, true);
    ctrl.markCompactStarted({ at: clock });
    const failed = ctrl.markCompactFailed({ isManual: false });
    assert.equal(failed.consecutiveFailures, i);
    assert.equal(failed.circuitOpen, i >= MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES);
  }

  // Circuit is now open: auto-compact must NOT trigger again
  ctrl.beginTurn();
  clock += 10_000;
  const blocked = ctrl.evaluatePostTurn();
  assert.equal(blocked.shouldCompact, false);
  assert.equal(blocked.circuitOpen, true);

  // Manual reset restores automatic compaction
  ctrl.resetManualCircuit();
  const resumed = ctrl.evaluatePostTurn();
  assert.equal(resumed.shouldCompact, true);
});

test('pre-request blocking gate, reactive PTL single-shot recovery, and post-compact preservation', () => {
  let clock = 1_000_000;
  const ctrl = createCompactionController({ now: () => clock });
  ctrl.trackFile('server/cortex-core.mjs');
  ctrl.trackFile('/Users/test/.env.local'); // must be excluded
  ctrl.trackSkill('release-preflight');

  // Blocking limit triggers pre-request compaction
  ctrl.observeUsage({ tokens: 107_000, contextWindow: 128_000, at: clock });
  const pre = ctrl.evaluatePreRequest({ cacheTier: '5m', at: clock + 1000 });
  assert.equal(pre.shouldCompact, true);
  assert.equal(pre.reason, 'blocking_limit');

  // Intentional prune callback & post-compact attachment preserve plan + safe files + skills
  let intentionalPruneCalled = false;
  ctrl.markCompactStarted({ at: clock + 1000 });
  ctrl.markCompactSucceeded({
    tokensAfter: 35_000,
    activePlan: {
      mode: 'goal',
      status: 'running',
      title: '完成压缩机制对齐',
      steps: [{ title: '接入前置保护线', status: 'completed' }],
    },
    onIntentionalPrune: () => {
      intentionalPruneCalled = true;
    },
  });
  assert.equal(intentionalPruneCalled, true);

  const attach1 = ctrl.consumePostCompactAttachment();
  assert.ok(attach1.includes('<post_compact_context>'));
  assert.ok(attach1.includes('完成压缩机制对齐'));
  assert.ok(attach1.includes('server/cortex-core.mjs'));
  assert.ok(attach1.includes('release-preflight'));
  assert.ok(!attach1.includes('.env.local'), 'secret-like file paths must never be re-attached');

  // One-shot consumption: second call is empty, while invokedSkills remain retained for next compact
  assert.equal(ctrl.consumePostCompactAttachment(), '');
  assert.deepEqual(ctrl.getSnapshot().invokedSkills, ['release-preflight']);

  // Reactive PTL detection & single-shot retry cap
  assert.equal(isPromptTooLongError('400 prompt_too_long: input is too long for model'), true);
  assert.equal(isPromptTooLongError("This model's maximum context length is 128000 tokens"), true);
  assert.equal(isPromptTooLongError('429 rate limit exceeded'), false);

  ctrl.beginTurn();
  const r1 = ctrl.evaluateReactiveRecovery('context_length_exceeded: too many tokens');
  assert.equal(r1.shouldRecover, true);
  assert.equal(r1.attempt, 1);

  const r2 = ctrl.evaluateReactiveRecovery('context_length_exceeded: too many tokens');
  assert.equal(r2.shouldRecover, false);
  assert.equal(r2.reason, 'retry_exhausted');
});

test('Core wires all 6 Claude Code compaction mechanisms end-to-end', () => {
  const coreSrc = fs.readFileSync(
    path.resolve(import.meta.dirname, '..', 'server', 'cortex-core.mjs'),
    'utf8',
  );
  assert.ok(coreSrc.includes('createCompactionController('));
  assert.ok(coreSrc.includes('compactionCtrl.evaluatePreRequest('));
  assert.ok(coreSrc.includes('compactionCtrl.evaluateReactiveRecovery('));
  assert.ok(coreSrc.includes('compactionCtrl.consumePostCompactAttachment('));
  assert.ok(coreSrc.includes('cacheBreakDetector.notifyIntentionalPrune('));
  assert.ok(coreSrc.includes('compactionCtrl.resetManualCircuit('));
});
