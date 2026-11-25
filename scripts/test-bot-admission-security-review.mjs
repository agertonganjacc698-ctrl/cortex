import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ADMISSION_DEFAULTS,
  createBotAdmissionStore,
  createCatchupSchedulerStore,
  evaluateBotAdmission,
  isDeterministicNoiseText,
} from '../server/bot-admission-guard.mjs';
import {
  extractAddedDiffLines,
  reviewDiffSecurity,
} from '../server/diff-security-review.mjs';

// --- 1. Bot Admission Deterministic Pre-Filter & Matrix ---

test('deterministic noise filter blocks empty, acks, and pure emoji', () => {
  assert.equal(isDeterministicNoiseText('   ').noisy, true);
  assert.equal(isDeterministicNoiseText('收到！').noisy, true);
  assert.equal(isDeterministicNoiseText('ok.').noisy, true);
  assert.equal(isDeterministicNoiseText('👍🎉').noisy, true);
  assert.equal(isDeterministicNoiseText('请帮我看下构建为什么失败了').noisy, false);
});

test('admission guard suppresses self-loop, duplicates in window, and unaddressed noise with zero LLM cost', () => {
  const recent = new Map();
  const policy = {
    listedSenders: ['alice'],
    selfIds: ['bot-ops'],
    dedupeWindowMs: 30_000,
    evalMode: 'auto',
  };

  const selfRes = evaluateBotAdmission(
    { botId: 'bot-ops', senderId: 'bot-ops', addressed: true, text: 'hello' },
    policy,
    { now: 1000, recentFingerprints: recent },
  );
  assert.equal(selfRes.decision, 'ignore');
  assert.equal(selfRes.reason, 'self_loop');
  assert.equal(selfRes.filtered, true);

  const noiseRes = evaluateBotAdmission(
    { botId: 'bot-ops', senderId: 'alice', addressed: false, text: '收到' },
    policy,
    { now: 2000, recentFingerprints: recent },
  );
  assert.equal(noiseRes.decision, 'ignore');
  assert.equal(noiseRes.reason, 'low_signal_ack_or_emoji');
  assert.equal(noiseRes.filtered, true);

  const first = evaluateBotAdmission(
    { botId: 'bot-ops', channelId: 'c1', senderId: 'alice', addressed: true, text: '部署检查' },
    policy,
    { now: 3000, recentFingerprints: recent },
  );
  assert.equal(first.decision, 'accept');
  assert.equal(first.strength, 'explicit');

  const dup = evaluateBotAdmission(
    { botId: 'bot-ops', channelId: 'c1', senderId: 'alice', addressed: true, text: '部署检查' },
    policy,
    { now: 5000, recentFingerprints: recent },
  );
  assert.equal(dup.decision, 'ignore');
  assert.equal(dup.reason, 'duplicate_within_window');
  assert.equal(dup.filtered, true);

  const afterWindow = evaluateBotAdmission(
    { botId: 'bot-ops', channelId: 'c1', senderId: 'alice', addressed: true, text: '部署检查' },
    policy,
    { now: 40_000, recentFingerprints: recent },
  );
  assert.equal(afterWindow.decision, 'accept');
});

test('3-cell admission matrix respects defaults and evalMode (auto / observe / off)', () => {
  assert.deepEqual(ADMISSION_DEFAULTS, {
    listedUnaddressed: 'inferred',
    unlistedAddressed: 'ignore',
    unlistedUnaddressed: 'ignore',
  });

  const basePolicy = { listedSenders: ['alice'], evalMode: 'observe' };

  // listed + unaddressed -> inferred -> in observe mode becomes would_accept
  const observeRes = evaluateBotAdmission(
    { senderId: 'alice', addressed: false, text: '上线前帮我看一下 PR' },
    basePolicy,
  );
  assert.equal(observeRes.cell, 'listedUnaddressed');
  assert.equal(observeRes.decision, 'would_accept');
  assert.equal(observeRes.strength, 'inferred');

  // evalMode = off disables inferred
  const offRes = evaluateBotAdmission(
    { senderId: 'alice', addressed: false, text: '上线前帮我看一下 PR' },
    { ...basePolicy, evalMode: 'off' },
  );
  assert.equal(offRes.decision, 'ignore');
  assert.equal(offRes.reason, 'inferred_disabled_by_eval_mode');

  // unlisted + addressed defaults to ignore
  const unlistedRes = evaluateBotAdmission(
    { senderId: 'stranger', addressed: true, text: '帮我查数据库' },
    basePolicy,
  );
  assert.equal(unlistedRes.cell, 'unlistedAddressed');
  assert.equal(unlistedRes.decision, 'ignore');

  // explicit override on unlistedAddressed allows it
  const unlistedAllowed = evaluateBotAdmission(
    { senderId: 'stranger', addressed: true, text: '帮我查数据库' },
    { ...basePolicy, unlistedAddressed: 'explicit' },
  );
  assert.equal(unlistedAllowed.decision, 'accept');
  assert.equal(unlistedAllowed.strength, 'explicit');
});

test('Bot admission store persists policy, redacts secrets in audit preview, and bounds entries', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-t008-adm-'));
  try {
    const store = createBotAdmissionStore({ stateDir: tmpDir, maxAuditEntries: 3 });
    store.setPolicy({ listedSenders: ['alice'], evalMode: 'auto' });

    const entry = store.evaluateAndRecord({
      botId: 'ops-bot',
      senderId: 'alice',
      addressed: true,
      text: 'rotate key sk-supersecretvalue1234567890 right now',
    });
    assert.equal(entry.decision, 'accept');
    assert.ok(!entry.preview.includes('sk-supersecretvalue'));
    assert.ok(entry.preview.includes('[REDACTED]'));

    // Add 3 more distinct events to test ring buffer bound (max 3)
    store.evaluateAndRecord({ botId: 'ops-bot', senderId: 'alice', addressed: true, text: 'task 2' });
    store.evaluateAndRecord({ botId: 'ops-bot', senderId: 'alice', addressed: true, text: 'task 3' });
    store.evaluateAndRecord({ botId: 'ops-bot', senderId: 'alice', addressed: true, text: 'task 4' });

    // Reload from disk to verify atomic persistence
    const reloaded = createBotAdmissionStore({ stateDir: tmpDir, maxAuditEntries: 3 });
    const audit = reloaded.listAudit({ botId: 'ops-bot' });
    assert.equal(audit.entries.length, 3);
    assert.deepEqual(audit.policy.listedSenders, ['alice']);
    assert.equal(audit.stats.accepted, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// --- 2. Sleep / Downtime Catch-Up Queue ---

test('sleep catch-up coalesces missed ticks, drops stale runs, and deduplicates via idempotencyKey', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-t008-cup-'));
  try {
    const store = createCatchupSchedulerStore({ stateDir: tmpDir });
    const HOUR = 3600_000;
    const now = 100 * HOUR;

    const scan1 = store.evaluateMissedRuns(
      [
        // Missed 5 hourly runs -> coalesced to 1 most recent slot (99h)
        { id: 'job-digest', botId: 'b1', label: 'Hourly Digest', intervalMs: HOUR, lastRunAt: 95 * HOUR },
        // Missed 1 daily run 40h ago -> stale (> 24h maxLateMs) -> skipped
        { id: 'job-stale', botId: 'b1', label: 'Very Old', intervalMs: 50 * HOUR, lastRunAt: 10 * HOUR },
        // Disabled job -> ignored
        { id: 'job-off', botId: 'b1', enabled: false, intervalMs: HOUR, lastRunAt: 90 * HOUR },
      ],
      { now, maxCatchupPerJob: 1, maxLateMs: 24 * HOUR },
    );

    assert.equal(scan1.enqueued.length, 1);
    assert.equal(scan1.enqueued[0].jobId, 'job-digest');
    assert.equal(scan1.enqueued[0].scheduledFor, 100 * HOUR);
    assert.equal(scan1.enqueued[0].coalescedMissedTicks, 4);
    assert.equal(scan1.skippedStale.length, 1);
    assert.equal(scan1.skippedStale[0].jobId, 'job-stale');

    // Re-scanning at same timestamp does not enqueue duplicate
    const scan2 = store.evaluateMissedRuns(
      [{ id: 'job-digest', botId: 'b1', intervalMs: HOUR, lastRunAt: 95 * HOUR }],
      { now },
    );
    assert.equal(scan2.enqueued.length, 0);

    // Claim & complete, then reload store and verify idempotencyKey persists
    const claimed = store.claimNextCatchup({ now });
    assert.equal(claimed.jobId, 'job-digest');
    assert.equal(claimed.status, 'running');

    const completed = store.completeCatchup(claimed.id, { ok: true, summary: 'done', now });
    assert.equal(completed.status, 'completed');

    const reloaded = createCatchupSchedulerStore({ stateDir: tmpDir });
    const scan3 = reloaded.evaluateMissedRuns(
      [{ id: 'job-digest', botId: 'b1', intervalMs: HOUR, lastRunAt: 95 * HOUR }],
      { now },
    );
    assert.equal(scan3.enqueued.length, 0);
    assert.equal(reloaded.listQueue().completedCount, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// --- 3. Deterministic Read-Only Diff Security Reviewer ---

test('diff security review scans ONLY added lines and detects high-confidence vulnerabilities', () => {
  const sampleDiff = [
    'diff --git a/server/handler.mjs b/server/handler.mjs',
    '--- a/server/handler.mjs',
    '+++ b/server/handler.mjs',
    '@@ -10,6 +10,15 @@ export function handle(req, res) {',
    ' // existing context: eval(oldStuff)',
    '-const oldLeak = "sk-deleted1234567890abcdef1234567890";',
    '+// comment mentioning eval(x) should be ignored',
    '+const safePlaceholder = "sk-example-placeholder-1234567890abcdef";',
    '+execSync(`rm -rf ${req.query.dir}`);',
    '+const q = `SELECT * FROM users WHERE id = ${req.params.id}`;',
    '+const file = fs.readFileSync(req.query.path, "utf8");',
    '+const agent = new https.Agent({ rejectUnauthorized: false });',
    '+const liveKey = "sk-live9876543210abcdef9876543210";',
    '+const sessionToken = Math.random().toString(36).slice(2);',
    '+element.innerHTML = userBio;',
    '+const fn = eval(req.body.expr);',
  ].join('\n');

  const extracted = extractAddedDiffLines(sampleDiff);
  assert.equal(extracted.files.length, 1);
  assert.equal(extracted.files[0], 'server/handler.mjs');
  assert.equal(extracted.addedLines.length, 10);

  const report = reviewDiffSecurity(sampleDiff);
  assert.equal(report.readOnly, true);
  assert.equal(report.summary.riskLevel, 'high');

  const categories = new Set(report.findings.map((f) => f.category));
  assert.ok(categories.has('command_injection'), 'detects command injection');
  assert.ok(categories.has('sql_injection'), 'detects SQL injection');
  assert.ok(categories.has('path_traversal'), 'detects path traversal');
  assert.ok(categories.has('crypto_and_secrets'), 'detects TLS bypass, secret, weak PRNG');
  assert.ok(categories.has('xss'), 'detects DOM XSS');
  assert.ok(categories.has('code_execution'), 'detects eval');

  // Verify deleted secret & placeholder secret were NOT flagged and real secret snippet is redacted
  for (const f of report.findings) {
    assert.ok(!f.snippet.includes('sk-deleted'), 'never flags deleted lines');
    assert.ok(!f.snippet.includes('sk-example'), 'never flags placeholder secrets');
    assert.ok(!f.snippet.includes('sk-live9876543210abcdef9876543210'), 'redacts secret in snippet');
  }
  const secretFinding = report.findings.find((f) => f.ruleId === 'hardcoded_secret_credential');
  assert.ok(secretFinding, 'finds real hardcoded secret');
  assert.ok(secretFinding.snippet.includes('***'), 'secret snippet is masked');
});

test('diff security review lowers confidence for test files and returns clean for safe diffs', () => {
  const testFileDiff = [
    'diff --git a/scripts/test-demo.mjs b/scripts/test-demo.mjs',
    '+++ b/scripts/test-demo.mjs',
    '@@ -1,0 +1,2 @@',
    '+const out = eval("1 + 1");',
  ].join('\n');

  const defaultReport = reviewDiffSecurity(testFileDiff);
  assert.equal(defaultReport.summary.total, 0, 'test file eval suppressed below 0.8 threshold by default');
  assert.equal(defaultReport.summary.riskLevel, 'clean');

  const verboseReport = reviewDiffSecurity(testFileDiff, { includeLowConfidence: true });
  assert.equal(verboseReport.summary.total, 1);
  assert.ok(verboseReport.findings[0].confidence < 0.8);

  const safeUntrackedDiff = [
    '+import { execFileSync } from "node:child_process";',
    '+export function getGitStatus(cwd) {',
    '+  return execFileSync("git", ["status", "--short"], { cwd, encoding: "utf8" });',
    '+}',
  ].join('\n');
  const cleanReport = reviewDiffSecurity(safeUntrackedDiff, { filePath: 'server/safe.mjs' });
  assert.equal(cleanReport.summary.total, 0);
  assert.equal(cleanReport.summary.riskLevel, 'clean');
  assert.equal(cleanReport.scannedAddedLines, 4);
});
