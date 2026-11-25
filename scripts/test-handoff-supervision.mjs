/**
 * T006 regression suite for TRACE-CONTRACT propagation, cross-Profile handoff
 * mailbox, strictly read-only Reviewer gate, and Supervision contracts.
 *
 * Run: node --test scripts/test-handoff-supervision.mjs
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createChildTrace,
  generateTraceId,
  normalizeTraceMeta,
} from '../server/trace-context.mjs';
import { createRunRecord } from '../server/run-store.mjs';
import { createProfileHandoffStore } from '../server/profile-handoff.mjs';
import {
  assertReviewerToolAllowed,
  buildReadOnlyReviewPrompt,
  parseVerificationVerdict,
} from '../server/readonly-reviewer.mjs';

test('TRACE-CONTRACT: generates opaque trace IDs, rejects unsafe values, and propagates immutable root fields', () => {
  const traceId = generateTraceId();
  assert.match(traceId, /^tr_[0-9a-f]{12}$/);

  const root = normalizeTraceMeta({
    traceId,
    originProfileId: 'research',
    originSessionId: 'sess-101',
    originMessageId: 'msg-42',
  });
  assert.equal(root.traceId, traceId);
  assert.equal(root.originProfileId, 'research');

  // Paths / prose / control chars are rejected
  assert.equal(normalizeTraceMeta({ traceId: '/etc/passwd', originProfileId: 'default' }), null);
  assert.equal(normalizeTraceMeta({ traceId: 'has space', originProfileId: 'default' }), null);

  // Child trace preserves immutable root identity while rotating attemptId
  const child = createChildTrace(root, { parentTaskId: 'ho_abc' });
  assert.equal(child.traceId, traceId);
  assert.equal(child.originProfileId, 'research');
  assert.equal(child.originSessionId, 'sess-101');
  assert.equal(child.originMessageId, 'msg-42');
  assert.equal(child.parentTaskId, 'ho_abc');
  assert.match(child.attemptId, /^att_/);

  // RunRecord preserves optional trace and omits it cleanly when absent
  const legacyRun = createRunRecord({ prompt: 'legacy run', profileId: 'default' });
  assert.equal(Object.prototype.hasOwnProperty.call(legacyRun, 'trace'), false);

  const tracedRun = createRunRecord({
    prompt: 'traced run',
    profileId: 'research',
    sessionId: 'sess-101',
    sourceMessageId: 'msg-42',
    trace: { traceId },
  });
  assert.equal(tracedRun.trace.traceId, traceId);
  assert.equal(tracedRun.trace.originProfileId, 'research');
  assert.equal(tracedRun.trace.originMessageId, 'msg-42');
});

test('ProfileHandoffStore: dual authorization, human escalation/answer, stale-attempt guard, and review loop', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-handoff-'));
  try {
    const store = createProfileHandoffStore({
      stateDir: tmp,
      ownerProfileId: 'research',
      isTargetAuthorized: (from, to) => from === 'research' && to === 'product-selection',
    });

    // Self-handoff blocked
    assert.throws(
      () => store.createHandoff({ fromProfileId: 'research', toProfileId: 'research', title: 'x', briefing: 'y' }),
      /同一个 Profile/
    );

    // Source boundary handoffTargets enforced
    assert.throws(
      () =>
        store.createHandoff({
          fromProfileId: 'research',
          toProfileId: 'product-selection',
          title: '选品',
          briefing: '整理 Top 5 候选商品',
          sourceBoundary: { handoffTargets: ['writer'] },
        }),
      /未授权交接给/
    );

    // Receiver authorization enforced
    assert.throws(
      () =>
        store.createHandoff({
          fromProfileId: 'research',
          toProfileId: 'untrusted',
          title: '选品',
          briefing: '整理 Top 5 候选商品',
        }),
      /未授予/
    );

    // Valid cross-Profile handoff: research -> product-selection
    const created = store.createHandoff({
      fromProfileId: 'research',
      toProfileId: 'product-selection',
      title: 'Q4 竞品调研转选品',
      briefing: '基于调研报告筛选 3 个高毛利 SKU 并给出定价建议。',
      artifacts: [{ path: 'reports/q4-research.md', summary: '竞品调研原文' }],
      criteria: ['包含 3 个候选 SKU 与毛利率测算', '注明供应链风险'],
      sourceBoundary: { handoffTargets: ['product-selection'] },
      sessionId: 'sess-research-1',
    });
    assert.equal(created.status, 'queued');
    assert.match(created.trace.traceId, /^tr_/);
    const firstAttemptId = created.attemptId;

    // Worker escalates a concrete human question -> awaiting_human
    store.markRunning(created.id);
    const waiting = store.submitWorkerReport(created.id, {
      attemptId: firstAttemptId,
      status: 'blocked',
      summary: '已完成初步筛选，但需要确认目标售价带。',
      humanQuestion: '目标客单价优先 99-199 元还是 200-399 元？',
    });
    assert.equal(waiting.status, 'awaiting_human');
    assert.match(waiting.pendingHumanQuestion.question, /目标客单价/);

    // Explicit user answer clears pending question and resumes running
    const answered = store.answerHumanQuestion(created.id, { answer: '优先 99-199 元走量款' });
    assert.equal(answered.status, 'running');
    assert.equal(answered.pendingHumanQuestion, null);
    assert.equal(answered.humanResponses.length, 1);

    // Worker finishes -> moves to in_review (requireReview: true)
    const ready = store.submitWorkerReport(created.id, {
      attemptId: firstAttemptId,
      status: 'ready',
      summary: '已选定 3 个 99-199 元 SKU，输出 reports/q4-selection.md。',
      deliverables: ['reports/q4-selection.md'],
    });
    assert.equal(ready.status, 'in_review');

    // Reviewer FAIL -> needs_rework
    const reworked = store.recordReviewVerdict(created.id, {
      verdict: 'FAIL',
      attemptId: firstAttemptId,
      summary: '缺少供应链风险章节',
      reworkNotes: '请补充供应商交付周期与备选方案。',
    });
    assert.equal(reworked.status, 'needs_rework');

    // Start new attempt #2 -> stale attempt #1 submission must be rejected!
    const retried = store.markRunning(created.id, { startNewAttempt: true });
    assert.equal(retried.attemptCount, 2);
    assert.notEqual(retried.attemptId, firstAttemptId);
    assert.throws(
      () =>
        store.submitWorkerReport(created.id, {
          attemptId: firstAttemptId,
          status: 'ready',
          summary: 'late stale report',
        }),
      /attemptId 已过期/
    );

    // Valid attempt #2 report + Reviewer PASS -> completed
    store.submitWorkerReport(created.id, {
      attemptId: retried.attemptId,
      status: 'ready',
      summary: '已补充供应链风险与备选供应商。',
      deliverables: ['reports/q4-selection.md'],
    });
    const completed = store.recordReviewVerdict(created.id, {
      verdict: 'PASS',
      attemptId: retried.attemptId,
      summary: '全部 2 项验收标准均已实证核验通过。',
    });
    assert.equal(completed.status, 'completed');
    assert.equal(completed.review.verdict, 'PASS');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ReadOnlyReviewer: enforces strict read-only tools and rejects vacuous/contradictory PASS verdicts', () => {
  // Read-only tools allowed; write/edit/bash/agent strictly blocked
  assert.equal(assertReviewerToolAllowed('read').allowed, true);
  assert.equal(assertReviewerToolAllowed('grep').allowed, true);
  assert.equal(assertReviewerToolAllowed('find').allowed, true);
  assert.equal(assertReviewerToolAllowed('ls').allowed, true);
  assert.equal(assertReviewerToolAllowed('write').allowed, false);
  assert.equal(assertReviewerToolAllowed('edit').allowed, false);
  assert.equal(assertReviewerToolAllowed('bash', { command: 'rm -rf .' }).allowed, false);
  assert.equal(assertReviewerToolAllowed('agent').allowed, false);

  const prompt = buildReadOnlyReviewPrompt({
    title: '选品报告验收',
    briefing: '输出 3 个 SKU',
    summary: '已完成',
    deliverables: [{ path: 'reports/sku.md' }],
    criteria: [{ id: 'c1', description: '包含毛利率' }],
  });
  assert.match(prompt, /严禁创建、修改或删除/);
  assert.match(prompt, /VERDICT: PASS/);

  // Missing VERDICT line -> automatic FAIL
  const missing = parseVerificationVerdict('Looks great to me!');
  assert.equal(missing.verdict, 'FAIL');
  assert.equal(missing.downgraded, true);

  // Bare vacuous PASS without evidence -> downgraded to FAIL
  const vacuous = parseVerificationVerdict('### Check: SKU report\nEvidence: ok\nResult: PASS\n\nVERDICT: PASS');
  assert.equal(vacuous.verdict, 'FAIL');
  assert.equal(vacuous.downgraded, true);

  // Failed mechanical check overrides model PASS -> downgraded to FAIL
  const mechFail = parseVerificationVerdict(
    '### Check: Report exists\nEvidence: Read reports/sku.md lines 1-40 with 3 SKUs and margin table.\nResult: PASS\n\nVERDICT: PASS',
    { mechanicalChecks: [{ id: 'file_exists', description: 'reports/sku.md exists', passed: false }] }
  );
  assert.equal(mechFail.verdict, 'FAIL');
  assert.equal(mechFail.downgraded, true);

  // Substantive evidence-backed PASS succeeds
  const solid = parseVerificationVerdict(
    '### Check: SKU margin & risk\nEvidence: Verified reports/sku.md lines 12-45 contain 3 SKUs (129/159/189 RMB), gross margins 48%-54%, and backup supplier lead times.\nResult: PASS\n\nVERDICT: PASS'
  );
  assert.equal(solid.verdict, 'PASS');
  assert.equal(solid.downgraded, false);
  assert.equal(solid.checks.length, 1);

  // PARTIAL preserves PARTIAL verdict for human review
  const partial = parseVerificationVerdict(
    '### Check: External supplier API\nEvidence: Sandbox has no network access to query supplier quote API.\nResult: FAIL\n\nVERDICT: PARTIAL'
  );
  assert.equal(partial.verdict, 'PARTIAL');
  assert.equal(partial.downgraded, false);
});
