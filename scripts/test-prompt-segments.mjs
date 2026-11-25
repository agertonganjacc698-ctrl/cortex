/**
 * T003 regression suite for Static/Dynamic prompt cache splitting and
 * adaptive prompt cache TTL lifecycle (`server/prompt-segments.mjs`).
 *
 * Run: node --test scripts/test-prompt-segments.mjs
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CACHE_TIER_START,
  CACHE_TIER_UPGRADE_AFTER_MS,
  CACHE_TIER_UPGRADED,
  DYNAMIC_BOUNDARY_MARKER,
  assembleSegmentedPrompt,
  computePromptPrefixHash,
  createAdaptiveCacheTierTracker,
  createPromptCacheBreakDetector,
  createPromptSectionResolver,
  detectVolatileTokensInStaticPrefix,
  splitSegmentedPrompt,
  systemPromptSection,
  uncachedSystemPromptSection,
} from '../server/prompt-segments.mjs';

test('Static/Dynamic split: mutating dynamic turn context keeps staticPrefix & staticHash byte-identical', () => {
  const staticSections = {
    identity: 'You are Cortex, an autonomous engineering assistant.',
    rules: '- Always verify edits with tests.\n- Keep responses concise.',
    tools: 'Available tools: read, edit, bash, grep.',
    frozenMemory: '## User Profile\nPrefers Chinese explanations and small incremental slices.',
  };

  const turn1 = assembleSegmentedPrompt({
    staticSections,
    dynamicSections: {
      currentTime: '2026-11-24T10:00:00Z',
      gitStatus: 'branch: main, dirty: 3',
      activeGoal: 'Finish T003',
      turnHints: 'Turn 1',
    },
  });

  const turn2 = assembleSegmentedPrompt({
    staticSections,
    dynamicSections: {
      currentTime: '2026-11-24T10:15:42Z',
      gitStatus: 'branch: main, dirty: 7',
      activeGoal: 'Run verify:core',
      turnHints: 'Turn 9',
    },
  });

  assert.equal(turn1.staticPrefix, turn2.staticPrefix);
  assert.equal(turn1.staticHash, turn2.staticHash);
  assert.equal(turn1.staticHash, computePromptPrefixHash(turn1.staticPrefix));
  assert.notEqual(turn1.dynamicSuffix, turn2.dynamicSuffix);
  assert.notEqual(turn1.dynamicHash, turn2.dynamicHash);
  assert.ok(turn1.fullPrompt.includes(DYNAMIC_BOUNDARY_MARKER));
  assert.deepEqual(turn1.sections.staticKeys, ['identity', 'rules', 'tools', 'frozenMemory']);
  assert.deepEqual(turn1.sections.dynamicKeys, ['currentTime', 'gitStatus', 'activeGoal', 'turnHints']);

  const roundTrip = splitSegmentedPrompt(turn2.fullPrompt);
  assert.equal(roundTrip.hasBoundary, true);
  assert.equal(roundTrip.staticPrefix, turn2.staticPrefix);
  assert.equal(roundTrip.dynamicSuffix, turn2.dynamicSuffix);
  assert.equal(roundTrip.staticHash, turn1.staticHash);
});

test('splitSegmentedPrompt without boundary marker treats full text as static prefix', () => {
  const plain = 'Static system prompt only.\nNo dynamic suffix.';
  const split = splitSegmentedPrompt(plain);
  assert.equal(split.hasBoundary, false);
  assert.equal(split.staticPrefix, plain);
  assert.equal(split.dynamicSuffix, '');
  assert.equal(split.staticHash, computePromptPrefixHash(plain));
});

test('detectVolatileTokensInStaticPrefix flags leaked timestamps and counters but passes clean prompts', () => {
  const clean = assembleSegmentedPrompt({
    staticSections: {
      identity: 'You are Cortex.',
      rules: 'Never leak timestamps into static prompt prefix.',
      frozenMemory: 'Project root: /Users/zy/Desktop/cortex',
    },
  }).staticPrefix;
  assert.deepEqual(detectVolatileTokensInStaticPrefix(clean), []);

  const polluted = [
    'You are Cortex.',
    'Generated at 2026-11-24T10:30:00Z',
    '当前时间：2026-11-24 10:30',
    'turn_index=14',
  ].join('\n');
  const findings = detectVolatileTokensInStaticPrefix(polluted);
  const kinds = new Set(findings.map((item) => item.kind));
  assert.ok(kinds.has('iso_timestamp'));
  assert.ok(kinds.has('current_time_label'));
  assert.ok(kinds.has('turn_counter'));
});

test('Adaptive cache TTL tracker: starts on 5m, stays 5m during rapid loop, upgrades to 1h after >=300s pause', () => {
  let clock = 1_000_000;
  const tracker = createAdaptiveCacheTierTracker({
    upgradeAfterMs: CACHE_TIER_UPGRADE_AFTER_MS,
    now: () => clock,
  });

  // First turn starts on 5m with no idle warming
  const t1 = tracker.resolveTier('sess-1');
  assert.equal(t1.tier, CACHE_TIER_START);
  assert.equal(t1.upgraded, false);
  assert.equal(t1.justUpgraded, false);
  assert.equal(t1.idleWarmingAllowed, false);

  // Back-to-back tool loops (every 30s) stay on 5m
  clock += 30_000;
  const t2 = tracker.resolveTier('sess-1');
  assert.equal(t2.tier, CACHE_TIER_START);
  assert.equal(t2.justUpgraded, false);

  clock += 299_000;
  const t3 = tracker.resolveTier('sess-1');
  assert.equal(t3.tier, CACHE_TIER_START);
  assert.equal(t3.justUpgraded, false);

  // First human pause >= 300s upgrades permanently to 1h
  clock += CACHE_TIER_UPGRADE_AFTER_MS;
  const t4 = tracker.resolveTier('sess-1');
  assert.equal(t4.tier, CACHE_TIER_UPGRADED);
  assert.equal(t4.upgraded, true);
  assert.equal(t4.justUpgraded, true);
  assert.equal(t4.idleWarmingAllowed, true);

  // Subsequent rapid requests stay on 1h
  clock += 5_000;
  const t5 = tracker.resolveTier('sess-1');
  assert.equal(t5.tier, CACHE_TIER_UPGRADED);
  assert.equal(t5.justUpgraded, false);

  // Compaction child inherits 1h upgrade
  assert.equal(tracker.carryTier('sess-1', 'sess-1-child'), true);
  assert.equal(tracker.getStatus('sess-1-child').tier, CACHE_TIER_UPGRADED);
  assert.equal(tracker.carryTier('unknown-session', 'sess-2-child'), false);

  // Explicit pins & machine-paced runs bypass adaptive upgrades
  const pinned5m = tracker.resolveTier('sess-1', { mode: '5m' });
  assert.equal(pinned5m.tier, '5m');
  assert.equal(pinned5m.adaptive, false);

  const pinned1h = tracker.resolveTier('sess-fresh', { mode: '1h' });
  assert.equal(pinned1h.tier, '1h');
  assert.equal(pinned1h.adaptive, false);

  tracker.resolveTier('cron-1', { humanPaced: false });
  clock += 600_000;
  const cronNext = tracker.resolveTier('cron-1', { humanPaced: false });
  assert.equal(cronNext.tier, CACHE_TIER_START);
  assert.equal(cronNext.upgraded, false);

  // Restoring from stored clock preserves 1h across restart
  tracker.restoreFromClock('sess-resumed', '1h', clock - 10_000);
  assert.equal(tracker.resolveTier('sess-resumed').tier, CACHE_TIER_UPGRADED);

  // Resetting starts fresh on 5m
  tracker.reset('sess-1');
  assert.equal(tracker.resolveTier('sess-1').tier, CACHE_TIER_START);
});

test('Adaptive cache TTL tracker enforces bounded LRU eviction', () => {
  const tracker = createAdaptiveCacheTierTracker({ maxSessions: 3 });
  tracker.resolveTier('s1');
  tracker.resolveTier('s2');
  tracker.resolveTier('s3');
  tracker.resolveTier('s4');
  assert.equal(tracker.size(), 3);
  assert.equal(tracker.getStatus('s1').lastTouchedAt, null);
  assert.notEqual(tracker.getStatus('s4').lastTouchedAt, null);
});

test('Memoized prompt section resolver: static sections compute once until clear(), uncached recomputes every turn', async () => {
  let staticCalls = 0;
  let dynamicCalls = 0;

  assert.throws(
    () => uncachedSystemPromptSection('clock', () => 'now', ''),
    /requires an explicit reason/
  );

  const sections = [
    systemPromptSection('identity', () => {
      staticCalls += 1;
      return `identity-v${staticCalls}`;
    }),
    uncachedSystemPromptSection(
      'turnState',
      () => {
        dynamicCalls += 1;
        return `turn-${dynamicCalls}`;
      },
      'per-turn active goal state'
    ),
  ];

  const resolver = createPromptSectionResolver();
  const r1 = await resolver.resolve(sections);
  const r2 = await resolver.resolve(sections);
  assert.equal(r1.identity, 'identity-v1');
  assert.equal(r2.identity, 'identity-v1');
  assert.equal(staticCalls, 1);
  assert.equal(r1.turnState, 'turn-1');
  assert.equal(r2.turnState, 'turn-2');
  assert.equal(dynamicCalls, 2);

  // Explicit clear (on /clear or /compact) allows fresh static recompute
  resolver.clear();
  const r3 = await resolver.resolve(sections);
  assert.equal(r3.identity, 'identity-v2');
  assert.equal(staticCalls, 2);
});

test('PromptCacheBreakDetector: attributes tool schema changes, TTL expiry, and suppresses intentional prune drops', () => {
  let clock = 10_000_000;
  const detector = createPromptCacheBreakDetector({
    minDropTokens: 2000,
    now: () => clock,
  });

  const baseTools = [
    { name: 'read', description: 'Read file', parameters: { path: 'string' } },
    { name: 'bash', description: 'Run command', parameters: { cmd: 'string' } },
  ];

  // Turn 1: establish baseline
  detector.recordRequest('s1', { staticHash: 'h1', tools: baseTools, model: 'claude-sonnet', cacheTier: '5m' });
  const c1 = detector.checkResponse('s1', { cacheReadTokens: 20_000, cacheCreationTokens: 0 });
  assert.equal(c1.broke, false);

  // Turn 2: mutate `bash` tool schema -> drop of 15,000 tokens attributed directly to `bash`
  clock += 10_000;
  detector.recordRequest('s1', {
    staticHash: 'h1',
    tools: [
      baseTools[0],
      { name: 'bash', description: 'Run command v2 (changed!)', parameters: { cmd: 'string' } },
    ],
    model: 'claude-sonnet',
    cacheTier: '5m',
  });
  const c2 = detector.checkResponse('s1', { cacheReadTokens: 5_000, cacheCreationTokens: 15_000 });
  assert.equal(c2.broke, true);
  assert.ok(c2.causes.includes('tool_schema_changed'));
  assert.deepEqual(c2.changedTools, ['bash']);

  // Turn 3: rebuild cache to 18,000, then intentional prune reduces read to 10,000 -> NOT flagged as unexpected break
  clock += 10_000;
  detector.recordRequest('s1', { staticHash: 'h1', tools: baseTools, model: 'claude-sonnet', cacheTier: '5m' });
  detector.checkResponse('s1', { cacheReadTokens: 18_000, cacheCreationTokens: 0 });

  clock += 10_000;
  detector.notifyIntentionalPrune('s1');
  detector.recordRequest('s1', { staticHash: 'h1', tools: baseTools, model: 'claude-sonnet', cacheTier: '5m' });
  const c4 = detector.checkResponse('s1', { cacheReadTokens: 10_000, cacheCreationTokens: 2_000 });
  assert.equal(c4.broke, false);
  assert.equal(c4.intentional, true);
  assert.ok(c4.causes.includes('intentional_prune'));

  // Turn 4: 6 minutes idle on 5m tier -> attributed to ttl_expired_5m
  clock += 6 * 60 * 1000;
  detector.recordRequest('s1', { staticHash: 'h1', tools: baseTools, model: 'claude-sonnet', cacheTier: '5m' });
  const c5 = detector.checkResponse('s1', { cacheReadTokens: 0, cacheCreationTokens: 10_000 });
  assert.equal(c5.broke, true);
  assert.ok(c5.causes.includes('ttl_expired_5m'));
});
