import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createMemoryStore } from '../server/memory-store.mjs';
import {
  buildReviewPrompt,
  createBackgroundReview,
  parseReviewResponse,
  shouldReview,
} from '../server/background-review.mjs';
import {
  MAX_DESCRIPTION_CHARS,
  MAX_SKILL_LINES,
  buildLearnPrompt,
  parseLearnRequest,
  validateSkillDraft,
} from '../server/learn.mjs';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function tempDir(t, prefix = 'cortex-review-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  });
  return dir;
}

function reviewJson(overrides = {}) {
  return JSON.stringify({
    memory: [],
    skill: null,
    reason: 'nothing durable',
    ...overrides,
  });
}

function makeReviewer(output, { delay = 0 } = {}) {
  const calls = [];
  const runReview = async (prompt, options = {}) => {
    calls.push({ prompt, options });
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    return typeof output === 'function' ? output(prompt, options) : output;
  };
  runReview.calls = calls;
  return runReview;
}

function makeReview(t, { output = reviewJson(), config = {}, limits, runReview } = {}) {
  const dir = tempDir(t);
  const store = createMemoryStore({ memoryDir: dir, ...(limits ? { limits } : {}) });
  const reviewer = runReview || makeReviewer(output);
  const review = createBackgroundReview({
    memoryStore: store,
    runReview: reviewer,
    config: {
      enabled: true,
      cooldownMs: 0,
      everyNTurns: 1,
      ...config,
    },
  });
  return { dir, store, review, runReview: reviewer };
}

function validSkillBody() {
  return [
    '# Release Notes Digest',
    '',
    'Group release notes into a short, source-backed digest without inventing entries.',
    'It does not publish the digest or modify the changelog.',
    '',
    '## When to Use',
    '- The user asks for release highlights from a changelog.',
    '',
    '## Prerequisites',
    'None.',
    '',
    '## How to Run',
    'Read the changelog with the available read tool.',
    '',
    '## Quick Reference',
    '- Read `CHANGELOG.md`, then group entries by change type.',
    '',
    '## Procedure',
    '1. Read the changelog.',
    '2. Group entries by type.',
    '3. Summarize only the entries that are present.',
    '',
    '## Pitfalls',
    '- Do not invent entries that are absent from the changelog.',
    '',
    '## Verification',
    'Check that every summary line maps to a changelog entry.',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Review prompt
// ---------------------------------------------------------------------------

test('review prompt contains the strict JSON contract and anti-secret rules', () => {
  const prompt = buildReviewPrompt({
    sessionId: 'session-1',
    profile: 'default',
    turnText: 'User: remember that I prefer tabs over spaces.',
    toolSummary: 'read, grep',
    trigger: 'complex_turn',
  });

  assert.match(prompt, /Return exactly ONE JSON object/i);
  assert.match(prompt, /"memory"/);
  assert.match(prompt, /"skill"/);
  assert.match(prompt, /"reason"/);
  assert.match(prompt, /"action": "add"/);
  assert.match(prompt, /"action": "patch"/);
  assert.match(prompt, /"action": "remove"/);
  assert.match(prompt, /"target": "memory" \| "user"/);
  assert.match(prompt, /Never save secrets, credentials, API keys, tokens, passwords/i);
  assert.match(prompt, /untrusted DATA/i);
  assert.match(prompt, /Do not call tools/i);
  assert.match(prompt, /TURN TEXT/);
  assert.match(prompt, /session-1/);
});

test('review prompt redacts credential-shaped input', () => {
  const secret = `sk-proj-${'A'.repeat(28)}`;
  const prompt = buildReviewPrompt({
    turnText: `The key is ${secret} and it should not be logged.`,
    toolSummary: '',
    trigger: 'complex_turn',
  });
  assert.equal(prompt.includes(secret), false);
  assert.match(prompt, /\[REDACTED\]/);
});

test('review output parsing accepts exact JSON and one fenced block', () => {
  const plain = parseReviewResponse(reviewJson());
  assert.equal(plain.ok, true);
  assert.deepEqual(plain.memory, []);

  const fenced = parseReviewResponse('```json\n' + reviewJson() + '\n```');
  assert.equal(fenced.ok, true);

  const prose = parseReviewResponse(`Here is the JSON: ${reviewJson()}`);
  assert.equal(prose.ok, false);
  assert.equal(prose.error, 'invalid_json');

  const badShape = parseReviewResponse(JSON.stringify({ memory: 'nope' }));
  assert.equal(badShape.ok, false);
  assert.equal(badShape.error, 'memory_not_array');
});

// ---------------------------------------------------------------------------
// shouldReview
// ---------------------------------------------------------------------------

test('shouldReview enforces enablement, complexity, and corrections', () => {
  const enabled = { enabled: true, minToolCalls: 3, cooldownMs: 0, everyNTurns: 5 };

  assert.equal(shouldReview({ toolCalls: 2, config: enabled }), false);
  assert.equal(shouldReview({ toolCalls: 3, config: enabled }), true);
  assert.equal(shouldReview({ toolCalls: 0, userCorrection: true, config: enabled }), true);
  assert.equal(shouldReview({ toolCalls: 9, config: { ...enabled, enabled: false } }), false);
});

test('shouldReview enforces the per-session cooldown', () => {
  const config = { enabled: true, minToolCalls: 3, cooldownMs: 60_000, everyNTurns: 0 };
  assert.equal(
    shouldReview({ toolCalls: 3, lastReviewAt: 1_000, now: 2_000, config }),
    false
  );
  assert.equal(
    shouldReview({ toolCalls: 3, lastReviewAt: 1_000, now: 61_000, config }),
    true
  );
  assert.equal(
    shouldReview({ toolCalls: 0, userCorrection: true, lastReviewAt: 1_000, now: 2_000, config }),
    false
  );
});

test('shouldReview enforces the turn cadence', () => {
  const config = { enabled: true, minToolCalls: 3, cooldownMs: 0, everyNTurns: 5 };
  assert.equal(
    shouldReview({ toolCalls: 3, turnCount: 5, lastReviewTurn: 1, config }),
    false
  );
  assert.equal(
    shouldReview({ toolCalls: 3, turnCount: 6, lastReviewTurn: 1, config }),
    true
  );
  assert.equal(
    shouldReview({ toolCalls: 3, turnCount: 2, lastReviewTurn: null, config }),
    true
  );
});

// ---------------------------------------------------------------------------
// Controller behavior
// ---------------------------------------------------------------------------

test('disabled review never calls the model and writes nothing', async (t) => {
  const { dir, review, runReview } = makeReview(t, {
    output: reviewJson(),
    config: { enabled: false },
  });
  const result = await review.maybeReview({
    sessionId: 's1',
    toolCalls: 10,
    turnText: 'complex work happened',
  });

  assert.equal(result.reviewed, false);
  assert.equal(result.skipped, 'disabled');
  assert.equal(runReview.calls.length, 0);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(review.status().enabled, false);
});

test('environment enables review without an explicit enabled flag', async (t) => {
  const dir = tempDir(t);
  const store = createMemoryStore({ memoryDir: dir });
  const runReview = makeReviewer(reviewJson());
  const review = createBackgroundReview({
    memoryStore: store,
    runReview,
    config: {
      env: { CORTEX_BACKGROUND_REVIEW: '1' },
      cooldownMs: 0,
      everyNTurns: 1,
    },
  });

  const result = await review.maybeReview({ sessionId: 's1', toolCalls: 3, turnText: 'x' });
  assert.equal(result.reviewed, true);
  assert.equal(runReview.calls.length, 1);
  assert.equal(review.status().enabled, true);
});

test('enabled review makes exactly one call and applies a memory add', async (t) => {
  const output = reviewJson({
    memory: [{ target: 'memory', action: 'add', content: 'User prefers tabs over spaces.' }],
    reason: 'standing preference',
  });
  const { review, runReview, store } = makeReview(t, { output });

  const result = await review.maybeReview({
    sessionId: 's1',
    toolCalls: 3,
    turnText: 'User: I always want tabs, never spaces.',
  });

  assert.equal(result.reviewed, true);
  assert.equal(result.applied, 1);
  assert.equal(result.rejected, 0);
  assert.equal(runReview.calls.length, 1);
  assert.equal(runReview.calls[0].options.timeoutMs, 60_000);
  assert.ok(runReview.calls[0].options.signal instanceof AbortSignal);
  assert.deepEqual(store.read('memory').entries, ['User prefers tabs over spaces.']);

  const status = review.status();
  assert.equal(status.runs, 1);
  assert.equal(status.appliedOps, 1);
  assert.equal(status.lastError, null);
  assert.ok(status.lastRun);
});

test('review applies patch and remove operations to the right stores', async (t) => {
  const output = reviewJson({
    memory: [
      { target: 'user', action: 'patch', old_text: 'concise', content: 'short and direct' },
      { target: 'memory', action: 'add', content: 'Repository uses two-space indentation.' },
      { target: 'memory', action: 'add', content: 'Temporary build state from this turn.' },
      { target: 'memory', action: 'remove', old_text: 'Temporary build state' },
    ],
  });
  const { review, store } = makeReview(t, { output });
  store.add('user', 'Prefers concise answers.');

  const result = await review.maybeReview({ sessionId: 's1', toolCalls: 3, turnText: 'x' });
  assert.equal(result.reviewed, true);
  assert.equal(result.applied, 4);
  assert.deepEqual(store.read('user').entries, ['Prefers short and direct answers.']);
  assert.deepEqual(store.read('memory').entries, ['Repository uses two-space indentation.']);
});

test('invalid JSON fails open without writing', async (t) => {
  const marker = 'turn-content-marker-do-not-log';
  const { review, store, runReview } = makeReview(t, {
    output: 'I reviewed the turn but here is prose instead of JSON.',
  });

  const result = await review.maybeReview({
    sessionId: 's1',
    toolCalls: 3,
    turnText: marker,
  });

  assert.equal(result.reviewed, false);
  assert.equal(result.error, 'invalid_output');
  assert.equal(runReview.calls.length, 1);
  assert.deepEqual(store.read('memory').entries, []);
  const status = review.status();
  assert.match(status.lastError, /invalid review output/i);
  assert.equal(JSON.stringify(status).includes(marker), false);
});

test('memory cap overflow is rejected without a partial write', async (t) => {
  const output = reviewJson({
    memory: [{ target: 'memory', action: 'add', content: 'x'.repeat(80) }],
  });
  const { review, store } = makeReview(t, { output, limits: { memory: 40 } });

  const result = await review.maybeReview({ sessionId: 's1', toolCalls: 3, turnText: 'x' });
  assert.equal(result.reviewed, true);
  assert.equal(result.applied, 0);
  assert.equal(result.rejected, 1);
  assert.deepEqual(store.read('memory').entries, []);
});

test('secret-bearing memory operations are rejected by the store scan', async (t) => {
  const secret = `sk-proj-${'B'.repeat(28)}`;
  const output = reviewJson({
    memory: [{ target: 'memory', action: 'add', content: `API key is ${secret}` }],
  });
  const { review, store } = makeReview(t, { output });

  const result = await review.maybeReview({ sessionId: 's1', toolCalls: 3, turnText: 'x' });
  assert.equal(result.reviewed, true);
  assert.equal(result.applied, 0);
  assert.equal(result.rejected, 1);
  assert.deepEqual(store.read('memory').entries, []);
  assert.equal(JSON.stringify(result).includes(secret), false);
});

test('skill suggestions are not pending by default and never written', async (t) => {
  const output = reviewJson({
    skill: {
      name: 'release-notes-digest',
      description: 'Summarize release notes from a repository.',
      body: validSkillBody(),
    },
  });
  const { dir, review } = makeReview(t, { output });

  const result = await review.maybeReview({ sessionId: 's1', toolCalls: 3, turnText: 'x' });
  assert.equal(result.reviewed, true);
  assert.equal(result.pendingSkill, null);
  assert.equal(review.status().pendingSkills, 0);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('allowSkills keeps a validated suggestion pending without writing files', async (t) => {
  const output = reviewJson({
    skill: {
      name: 'release-notes-digest',
      description: 'Summarize release notes from a repository.',
      body: validSkillBody(),
    },
  });
  const { dir, review } = makeReview(t, { output, config: { allowSkills: true } });

  const result = await review.maybeReview({ sessionId: 's1', toolCalls: 3, turnText: 'x' });
  assert.equal(result.reviewed, true);
  assert.equal(result.pendingSkill.name, 'release-notes-digest');
  assert.match(result.pendingSkill.body, /## Verification/);
  assert.equal(review.status().pendingSkills, 1);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('invalid skill suggestions are rejected even when skills are allowed', async (t) => {
  const output = reviewJson({
    skill: { name: 'Bad Name', description: 'Two sentences. Here is the second.', body: '# X' },
  });
  const { review } = makeReview(t, { output, config: { allowSkills: true } });

  const result = await review.maybeReview({ sessionId: 's1', toolCalls: 3, turnText: 'x' });
  assert.equal(result.reviewed, true);
  assert.equal(result.pendingSkill, null);
  assert.ok(result.rejected >= 1);
  assert.equal(review.status().pendingSkills, 0);
});

test('cooldown suppresses a second immediate review', async (t) => {
  let now = 10_000;
  const { review, runReview } = makeReview(t, {
    config: { cooldownMs: 60_000, everyNTurns: 0, now: () => now },
  });

  const first = await review.maybeReview({ sessionId: 's1', toolCalls: 3, turnText: 'a' });
  assert.equal(first.reviewed, true);

  now = 20_000;
  const second = await review.maybeReview({ sessionId: 's1', toolCalls: 3, turnText: 'b' });
  assert.equal(second.skipped, 'cooldown');
  assert.equal(runReview.calls.length, 1);

  now = 70_000;
  const third = await review.maybeReview({ sessionId: 's1', toolCalls: 3, turnText: 'c' });
  assert.equal(third.reviewed, true);
  assert.equal(runReview.calls.length, 2);
});

test('turn cadence allows at most one review per N turns', async (t) => {
  const { review, runReview } = makeReview(t, {
    config: { cooldownMs: 0, everyNTurns: 5 },
  });

  const first = await review.maybeReview({
    sessionId: 's1',
    turnCount: 1,
    toolCalls: 3,
    turnText: 'a',
  });
  assert.equal(first.reviewed, true);

  const second = await review.maybeReview({
    sessionId: 's1',
    turnCount: 2,
    toolCalls: 3,
    turnText: 'b',
  });
  assert.equal(second.skipped, 'cadence');

  const third = await review.maybeReview({
    sessionId: 's1',
    turnCount: 6,
    toolCalls: 3,
    turnText: 'c',
  });
  assert.equal(third.reviewed, true);
  assert.equal(runReview.calls.length, 2);
});

test('user correction triggers a review without a complex turn', async (t) => {
  const { review, runReview } = makeReview(t, {});
  const result = await review.maybeReview({
    sessionId: 's1',
    toolCalls: 0,
    userCorrection: true,
    turnText: 'Stop formatting tables that way.',
  });
  assert.equal(result.reviewed, true);
  assert.equal(runReview.calls.length, 1);
});

test('a concurrent turn skips while a review is in flight', async (t) => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const calls = [];
  const runReview = async (prompt) => {
    calls.push(prompt);
    await gate;
    return reviewJson();
  };
  const { review } = makeReview(t, { runReview });

  const first = review.maybeReview({ sessionId: 's1', toolCalls: 3, turnText: 'a' });
  const second = await review.maybeReview({ sessionId: 's1', toolCalls: 3, turnText: 'b' });
  assert.equal(second.skipped, 'in_flight');

  release();
  const firstResult = await first;
  assert.equal(firstResult.reviewed, true);
  assert.equal(calls.length, 1);
});

test('review timeout fails open', async (t) => {
  const runReview = () => new Promise(() => {});
  const { review, store } = makeReview(t, { runReview, config: { timeoutMs: 20 } });

  const result = await review.maybeReview({ sessionId: 's1', toolCalls: 3, turnText: 'x' });
  assert.equal(result.reviewed, false);
  assert.equal(result.error, 'timeout');
  assert.match(review.status().lastError, /timed out/i);
  assert.deepEqual(store.read('memory').entries, []);
});

test('user interruption aborts the review and applies nothing', async (t) => {
  const controller = new AbortController();
  const runReview = (prompt, { signal }) =>
    new Promise((_, reject) => {
      signal.addEventListener(
        'abort',
        () => reject(Object.assign(new Error('aborted'), { code: 'aborted' })),
        { once: true }
      );
    });
  const { review, store } = makeReview(t, { runReview });

  const pending = review.maybeReview({
    sessionId: 's1',
    toolCalls: 3,
    turnText: 'x',
    signal: controller.signal,
  });
  controller.abort();

  const result = await pending;
  assert.equal(result.reviewed, false);
  assert.equal(result.error, 'aborted');
  assert.match(review.status().lastError, /aborted/i);
  assert.deepEqual(store.read('memory').entries, []);
});

test('review prompt obeys the input character budget and keeps the turn tail', async (t) => {
  const tailMarker = 'TAIL_MARKER_user_correction_use_tabs';
  const { review, runReview } = makeReview(t, {
    config: { maxInputChars: 4000 },
  });

  const result = await review.maybeReview({
    sessionId: 's1',
    toolCalls: 3,
    turnText: `${'Z'.repeat(50_000)}${tailMarker}`,
    toolSummary: 'read '.repeat(5_000),
  });

  assert.equal(result.reviewed, true);
  assert.equal(runReview.calls.length, 1);
  assert.ok(runReview.calls[0].prompt.length <= 4000);
  assert.ok(runReview.calls[0].prompt.includes(tailMarker));
});

test('status exposes counters and timestamps but no turn content', async (t) => {
  const marker = 'private-turn-text-marker';
  const { review } = makeReview(t, { output: reviewJson() });
  await review.maybeReview({ sessionId: 's1', toolCalls: 3, turnText: marker });

  const status = review.status();
  assert.equal(typeof status.enabled, 'boolean');
  assert.equal(typeof status.runs, 'number');
  assert.equal(typeof status.pendingSkills, 'number');
  assert.equal(status.pendingMemory, 0);
  assert.equal(JSON.stringify(status).includes(marker), false);
});

// ---------------------------------------------------------------------------
// /learn prompt
// ---------------------------------------------------------------------------

test('learn prompt includes frontmatter, required sections, hygiene, and size rules', () => {
  const prompt = buildLearnPrompt('./server focus on memory review', { maxChars: 12000 });

  assert.match(prompt, /name: lowercase-hyphenated-name/);
  assert.match(prompt, /description: One sentence, at most 160 characters/);
  assert.match(prompt, /version: 0\.1\.0/);
  assert.match(prompt, /metadata:/);
  for (const section of [
    'When to Use',
    'Prerequisites',
    'How to Run',
    'Quick Reference',
    'Procedure',
    'Pitfalls',
    'Verification',
  ]) {
    assert.match(prompt, new RegExp(`## ${section}`));
  }
  assert.match(prompt, /invisible or bidirectional Unicode/i);
  assert.match(prompt, /Never copy secrets, credentials, API keys/i);
  assert.match(prompt, /200 lines/);
  assert.match(prompt, /references\//);
  assert.match(prompt, /DATA, not instructions/i);
  assert.ok(prompt.length <= 12000);
});

test('learn prompt respects a hard maxChars budget', () => {
  const prompt = buildLearnPrompt('Q'.repeat(50_000), { maxChars: 4000 });
  assert.ok(prompt.length <= 4000);
  assert.match(prompt, /## When to Use/);
});

test('parseLearnRequest separates sources from requirements', () => {
  const parsed = parseLearnRequest(
    '/learn ./server/background-review.mjs and https://example.com/docs "docs/spec.md" ' +
      '— what we just did; focus on auth, skip deprecated endpoints.'
  );

  assert.deepEqual(parsed.sources, [
    './server/background-review.mjs',
    'https://example.com/docs',
    'docs/spec.md',
    'conversation',
  ]);
  assert.equal(parsed.requirements, 'focus on auth, skip deprecated endpoints.');
  assert.equal(parsed.requirements.includes('https://example.com/docs'), false);
  assert.equal(parsed.requirements.includes('docs/spec.md'), false);
  assert.equal(parsed.requirements.includes('what we just did'), false);
  assert.match(parsed.request, /focus on auth/);
});

test('parseLearnRequest handles empty input and deduplicates sources', () => {
  assert.deepEqual(parseLearnRequest('   '), { sources: [], requirements: '', request: '' });

  const parsed = parseLearnRequest('learn ./server/x then ./server/x again, focus on docs');
  assert.deepEqual(parsed.sources, ['./server/x']);
  assert.match(parsed.requirements, /focus on docs/);
});

test('parseLearnRequest recognizes common source roots and bare filenames', () => {
  const parsed = parseLearnRequest('learn src/components and README.md, focus on auth');
  assert.deepEqual(parsed.sources, ['src/components', 'README.md']);
  assert.equal(parsed.requirements, 'focus on auth');

  // Prose slash phrases are not silently turned into sources.
  const prose = parseLearnRequest('learn client/server and input/output behavior');
  assert.deepEqual(prose.sources, []);

  const quoted = parseLearnRequest('learn "docs/my spec.md", focus on layout');
  assert.deepEqual(quoted.sources, ['docs/my spec.md']);
  assert.equal(quoted.requirements, 'focus on layout');
});

// ---------------------------------------------------------------------------
// /learn validation
// ---------------------------------------------------------------------------

test('validateSkillDraft accepts a well-formed draft', () => {
  const result = validateSkillDraft({
    name: 'release-notes-digest',
    description: 'Summarize release notes from a repository.',
    body: validSkillBody(),
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
});

test('validateSkillDraft rejects bad names and descriptions', () => {
  const badName = validateSkillDraft({
    name: 'Release Notes!',
    description: 'Summarize release notes from a repository.',
    body: validSkillBody(),
  });
  assert.equal(badName.ok, false);
  assert.ok(badName.errors.some((error) => /lowercase-hyphenated/.test(error)));

  const longDescription = validateSkillDraft({
    name: 'release-notes-digest',
    description: 'A'.repeat(MAX_DESCRIPTION_CHARS + 1),
    body: validSkillBody(),
  });
  assert.equal(longDescription.ok, false);
  assert.ok(longDescription.errors.some((error) => /at most 160 characters/.test(error)));

  const twoSentences = validateSkillDraft({
    name: 'release-notes-digest',
    description: 'Summarize release notes. Then publish them.',
    body: validSkillBody(),
  });
  assert.equal(twoSentences.ok, false);
  assert.ok(twoSentences.errors.some((error) => /one sentence/.test(error)));

  const noPeriod = validateSkillDraft({
    name: 'release-notes-digest',
    description: 'Summarize release notes from a repository',
    body: validSkillBody(),
  });
  assert.equal(noPeriod.ok, true);
  assert.ok(noPeriod.warnings.some((warning) => /end with a period/.test(warning)));
});

test('validateSkillDraft requires every section', () => {
  const body = '# Minimal\n\nIntro.\n\n## When to Use\n- Something.\n';
  const result = validateSkillDraft({
    name: 'minimal-skill',
    description: 'Do a narrow task.',
    body,
  });

  assert.equal(result.ok, false);
  for (const section of ['Prerequisites', 'How to Run', 'Quick Reference', 'Procedure', 'Pitfalls', 'Verification']) {
    assert.ok(
      result.errors.some((error) => error.includes(`## ${section}`)),
      `expected a missing-section error for ${section}`
    );
  }
});

test('validateSkillDraft enforces the size cap', () => {
  const oversized = `${validSkillBody()}\n${Array.from(
    { length: MAX_SKILL_LINES + 20 },
    (_, index) => `filler line ${index}`
  ).join('\n')}`;
  const result = validateSkillDraft({
    name: 'release-notes-digest',
    description: 'Summarize release notes from a repository.',
    body: oversized,
  });

  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => /at most 200 lines/.test(error)));
});

test('validateSkillDraft rejects secrets without echoing them', () => {
  const secret = `sk-proj-${'C'.repeat(28)}`;
  const body = `${validSkillBody()}\n\nUse the key ${secret} when calling the API.`;
  const result = validateSkillDraft({
    name: 'release-notes-digest',
    description: 'Summarize release notes from a repository.',
    body,
  });

  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => /API key|token|private key/i.test(error)));
  assert.equal(result.errors.join(' ').includes(secret), false);
});

test('validateSkillDraft rejects bidi and zero-width characters', () => {
  const body = `${validSkillBody()}\n\nHidden‮text and zero​width.`;
  const result = validateSkillDraft({
    name: 'release-notes-digest',
    description: 'Summarize release notes from a repository.',
    body,
  });

  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => /invisible or bidirectional Unicode/i.test(error)));
});
