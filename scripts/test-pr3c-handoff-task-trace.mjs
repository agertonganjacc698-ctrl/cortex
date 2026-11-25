import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createProfileRegistry } from '../server/profiles.mjs';
import { createProfileHandoffStore } from '../server/profile-handoff.mjs';
import { createRunStore, createRunRecord } from '../server/run-store.mjs';
import { queryUnifiedTasks } from '../server/unified-task-view.mjs';

test('双 Profile 交接、验收尝试与来源声明保持隔离且只读', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-pr3c-'));
  try {
    const cortexDir = path.join(root, '.cortex');
    fs.mkdirSync(cortexDir);
    const registry = createProfileRegistry({ rootDir: cortexDir });
    registry.create({ id: 'research' });
    registry.create({ id: 'selection' });
    const research = registry.resolve('research');
    const selection = registry.resolve('selection');
    const runs = createRunStore(cortexDir);
    runs.createRun(createRunRecord({ id: 'private-run', profileId: 'research', sessionId: 'original-session', sourceMessageId: 'message-1', mode: 'goal', prompt: '相同标题' }));
    runs.createRun(createRunRecord({ id: 'other-run', profileId: 'selection', sessionId: 'original-session', mode: 'goal', prompt: '相同标题' }));
    const store = createProfileHandoffStore({ stateDir: cortexDir, ownerProfileId: 'shared' });
    const handoff = store.createHandoff({ fromProfileId: 'research', toProfileId: 'selection', title: '相同标题', briefing: '调研转选品', sourceSessionId: 'original-session', sourceRunId: 'private-run' });
    const started = store.claimExecution(handoff.id, { executionId: 'exec-1' }).handoff;
    store.recordWorkerReport(handoff.id, { attemptId: started.attemptId, executionId: 'exec-1', status: 'ready', summary: '选品报告' });
    store.recordReviewVerdict(handoff.id, { attemptId: started.attemptId, verdict: 'FAIL' });
    const retry = store.claimExecution(handoff.id, { startNewAttempt: true, executionId: 'exec-2' }).handoff;
    const mailbox = path.join(cortexDir, 'handoffs', 'mailbox.json');
    const firstRead = queryUnifiedTasks({ profile: research, cortexDir });
    const stale = firstRead.records.find((r) => r.rawId === handoff.id);
    assert.equal(stale.verificationStatus, 'not_reviewed');
    assert.equal(stale.evidenceRefs.report.attemptRelation, 'stale');
    assert.equal(stale.evidenceRefs.report.attemptId, started.attemptId);
    assert.equal(stale.evidenceRefs.assignment.attemptId, retry.attemptId);
    store.recordWorkerReport(handoff.id, { attemptId: retry.attemptId, executionId: 'exec-2', status: 'ready', summary: '返工报告' });
    store.recordReviewVerdict(handoff.id, { attemptId: retry.attemptId, verdict: 'PASS', reviewerProfileId: 'research' });
    store.markResultDelivered(handoff.id, { attemptId: retry.attemptId, sessionId: 'original-session' });
    const data = JSON.parse(fs.readFileSync(mailbox, 'utf8'));
    const base = data.handoffs[0];
    data.handoffs.push(
      { ...base, id: 'partial', review: { verdict: 'PARTIAL', attemptId: retry.attemptId }, resultDelivery: null },
      { ...base, id: 'fail', review: { verdict: 'FAIL', approved: true, attemptId: retry.attemptId }, resultDelivery: null },
      { ...base, id: 'stale-review', review: { verdict: 'PASS', attemptId: started.attemptId }, resultDelivery: null },
      { ...base, id: 'stale-report', report: { attemptId: started.attemptId, summary: '旧报告' }, resultDelivery: null },
      { ...base, id: 'unknown-verdict', review: { verdict: 'OTHER', approved: true, attemptId: retry.attemptId }, resultDelivery: null },
      { ...base, id: 'legacy', attemptId: null, report: null, review: { approved: true }, resultDelivery: null },
      { ...base, id: 'wrong-source', fromProfileId: 'selection', toProfileId: 'research', sourceRunId: 'private-run', sourceSessionId: 'original-session', resultDelivery: null },
      { ...base, id: 'wrong-session', sourceSessionId: 'other-session', resultDelivery: null },
      { ...base, id: 'unrelated', sourceRunId: null, resultDelivery: null }
    );
    fs.writeFileSync(mailbox, JSON.stringify(data));
    const before = fs.readFileSync(mailbox);
    const source = queryUnifiedTasks({ profile: research, cortexDir });
    const receiver = queryUnifiedTasks({ profile: selection, cortexDir });
    assert.deepEqual(fs.readFileSync(mailbox), before);
    const byId = new Map(source.records.map((r) => [r.rawId, r]));
    const current = byId.get(handoff.id);
    assert.equal(current.verificationStatus, 'passed');
    assert.equal(current.evidenceRefs.report.attemptRelation, 'current');
    assert.equal(current.evidenceRefs.report.summary, '返工报告');
    assert.equal(current.evidenceRefs.review.verdict, 'PASS');
    assert.equal(current.evidenceRefs.assignment.sourceSessionId, 'original-session');
    assert.equal(current.evidenceRefs.assignment.deliverySessionId, 'original-session');
    assert.equal(current.evidenceRefs.assignment.deliveredAttemptId, retry.attemptId);
    assert.ok(current.evidenceRefs.assignment.deliveredAt);
    assert.equal(current.evidenceRefs.assignment.declaredSourceRunId, 'private-run');
    assert.equal(current.evidenceRefs.assignment.sourceRunRelation, 'unverified');
    assert.equal(byId.get('private-run').meta.sessionId, 'original-session');
    assert.equal(byId.get('private-run').meta.sourceMessageId, 'message-1');
    assert.equal(byId.get('partial').verificationStatus, 'partial');
    assert.equal(byId.get('fail').verificationStatus, 'failed');
    assert.equal(byId.get('stale-review').verificationStatus, 'stale_review');
    assert.equal(byId.get('stale-report').verificationStatus, 'unknown');
    assert.equal(byId.get('unknown-verdict').verificationStatus, 'unknown');
    assert.equal(byId.get('legacy').verificationStatus, 'passed');
    assert.ok(source.records.every((r) => r.verifiedLinks.length === 0));
    assert.ok(receiver.records.every((r) => r.verifiedLinks.length === 0));
    assert.equal(receiver.records.some((r) => r.source === 'run' && r.rawId === 'private-run'), false);
    assert.equal(JSON.stringify(receiver.records.find((r) => r.rawId === handoff.id)).includes('private-run'), false);
    assert.equal(JSON.stringify(source.records.find((r) => r.rawId === 'wrong-source')).includes('private-run'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
