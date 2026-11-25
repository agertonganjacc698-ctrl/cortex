/**
 * T002-2 — Unified read-only task query view verification suite.
 *
 * Covers all 6 verification groups strictly against isolated temp directories
 * (never touches ~/.cortex, never launches real Bots or real LLM APIs):
 *   1. Strict read-only & zero side effects (incl. WAL + missing companion files + timing)
 *   2. Explicit-foreign-key linkage truth (no traceId/title/sessionId guessing)
 *   3. Profile scoping, legacy default attribution, Handoff 3-party visibility, symlink blocking
 *   4. Error classification (ENOENT vs ENOTDIR vs CORRUPT_JSON vs INVALID_STRUCTURE vs partial failure)
 *   5. Status & evidence honesty (done != verified, automated != manual, null refs, truncation)
 *   6. Composite recordKey collision safety + real HTTP GET /api/tasks/unified route
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { registerTestCore, testCoreFetch as fetch } from './test-support/core-auth.mjs';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { createProfileRegistry } from '../server/profiles.mjs';
import { createKanbanStore } from '../server/kanban-store.mjs';
import { createRunStore, createRunRecord } from '../server/run-store.mjs';
import { createSubagentStore } from '../server/subagent-store.mjs';
import { createProfileHandoffStore } from '../server/profile-handoff.mjs';
import { queryUnifiedTasks } from '../server/unified-task-view.mjs';

const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function makeTmpEnv(prefix = 'cortex-t002-2-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const cortexDir = path.join(root, '.cortex');
  fs.mkdirSync(cortexDir, { recursive: true });
  const registry = createProfileRegistry({ rootDir: cortexDir });
  const createProfile = (id) => {
    registry.create({ id });
    return registry.resolve(id);
  };
  return { root, cortexDir, registry, createProfile };
}

function writeWorkflowFixture(profile, scopeHash, fileName, state) {
  const dir = path.join(profile.stateDir, 'workbench', 'staged-workflows', scopeHash);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, fileName);
  const content = JSON.stringify(state, null, 2);
  fs.writeFileSync(filePath, content, 'utf8');
  return { filePath, content };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

test('Group 1: Strict read-only & zero side effects (fresh Profile, RUNNING workflow, WAL active & missing companions)', (t) => {
  const { root, cortexDir, createProfile } = makeTmpEnv('cortex-utv-g1-');
  try {
    // 1a. Brand-new named Profile: zero files created on read, all sources not_initialized
    const fresh = createProfile('fresh');
    const beforeStateExists = fs.existsSync(fresh.stateDir);
    const resFresh = queryUnifiedTasks({ profile: fresh, cortexDir });
    assert.equal(resFresh.readOnly, true);
    assert.equal(resFresh.snapshotSemantics, 'best_effort_non_atomic');
    assert.equal(resFresh.profileScope, 'fresh');
    assert.equal(resFresh.records.length, 0);
    assert.equal(resFresh.sources.kanban.status, 'not_initialized');
    assert.equal(resFresh.sources.runs.status, 'not_initialized');
    assert.equal(resFresh.sources.stagedWorkflows.status, 'not_initialized');
    assert.equal(resFresh.sources.subagents.status, 'not_initialized');
    assert.equal(resFresh.sources.handoffs.status, 'not_initialized');
    assert.equal(fs.existsSync(fresh.stateDir), beforeStateExists, 'must not create stateDir');
    assert.equal(fs.existsSync(path.join(fresh.stateDir, 'kanban.db')), false, 'must not create kanban.db');

    // 1b. Persisted RUNNING staged workflow is NOT mutated to INTERRUPTED
    const wfProfile = createProfile('wfprof');
    const { filePath: wfPath, content: wfRawBefore } = writeWorkflowFixture(
      wfProfile,
      'scope-a',
      'wf1.json',
      {
        schema: 1,
        workflowId: 'wf-running-1',
        title: '遗留运行中工作流',
        owner: { profileId: 'wfprof', sessionId: 's1', cwd: '/tmp' },
        status: 'RUNNING',
        createdAt: '2026-11-24T10:00:00.000Z',
        updatedAt: '2026-11-24T10:01:00.000Z',
        stages: [{ id: 'st1', label: '阶段一', status: 'RUNNING', tasks: [{ id: 't1', title: '步骤1', status: 'RUNNING', attempts: 1 }] }],
        artifacts: [],
      }
    );
    const resWf = queryUnifiedTasks({ profile: wfProfile, cortexDir });
    assert.equal(resWf.sources.stagedWorkflows.status, 'ok');
    assert.equal(resWf.records.length, 1);
    assert.equal(resWf.records[0].rawStatus, 'RUNNING');
    assert.equal(resWf.records[0].meta.orphanCheckSkipped, true);
    assert.equal(fs.readFileSync(wfPath, 'utf8'), wfRawBefore, 'RUNNING workflow file must not be modified');

    // 1c. Active WAL Kanban DB (50 cards, active RW writer holding -wal/-shm): readOnly query succeeds with zero new files
    const walProf = createProfile('walprof');
    const rwKanban = createKanbanStore({ stateDir: walProf.stateDir });
    for (let i = 1; i <= 50; i += 1) {
      rwKanban.createTask({ title: `WAL Card ${i}`, description: 'bench' });
    }
    const walFilesBefore = fs.readdirSync(walProf.stateDir).sort();
    assert.ok(walFilesBefore.includes('kanban.db-wal'));
    assert.ok(walFilesBefore.includes('kanban.db-shm'));

    const t0 = performance.now();
    const resWalActive = queryUnifiedTasks({ profile: walProf, cortexDir });
    const walReadMs = performance.now() - t0;
    t.diagnostic(`WAL 50-card read-only query latency (local tmp SSD, 1 active writer): ${walReadMs.toFixed(2)}ms`);
    assert.equal(resWalActive.sources.kanban.status, 'ok');
    assert.equal(resWalActive.sources.kanban.count, 50);
    assert.deepEqual(fs.readdirSync(walProf.stateDir).sort(), walFilesBefore);
    assert.ok(Number.isFinite(walReadMs) && walReadMs >= 0);

    // 1d. WAL Kanban DB with MISSING -shm companion: MUST fail closed without creating -shm/-wal!
    const missingShmProf = createProfile('missing-shm');
    fs.mkdirSync(missingShmProf.stateDir, { recursive: true });
    fs.copyFileSync(
      path.join(walProf.stateDir, 'kanban.db'),
      path.join(missingShmProf.stateDir, 'kanban.db')
    );
    fs.copyFileSync(
      path.join(walProf.stateDir, 'kanban.db-wal'),
      path.join(missingShmProf.stateDir, 'kanban.db-wal')
    );
    const beforeMissing = fs.readdirSync(missingShmProf.stateDir).sort();
    assert.deepEqual(beforeMissing, ['kanban.db', 'kanban.db-wal']);
    const resMissingShm = queryUnifiedTasks({ profile: missingShmProf, cortexDir });
    assert.equal(resMissingShm.sources.kanban.status, 'error');
    assert.equal(resMissingShm.sources.kanban.error.code, 'WAL_COMPANION_MISSING');
    assert.deepEqual(
      fs.readdirSync(missingShmProf.stateDir).sort(),
      beforeMissing,
      'strict read-only must never create missing -shm file'
    );

    rwKanban.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Group 2: Explicit linkage truth (Goal Card <-> Run valid vs mismatched profile; no traceId/title/sessionId guessing; Subagent continuation)', () => {
  const { root, cortexDir, createProfile } = makeTmpEnv('cortex-utv-g2-');
  try {
    const alpha = createProfile('alpha');
    const beta = createProfile('beta');
    const runStore = createRunStore(cortexDir);

    const sharedTrace = { traceId: 'trace-same-001', originProfileId: 'alpha' };
    const alphaRun = createRunRecord({
      id: 'run-alpha-1',
      mode: 'goal',
      prompt: '完全相同的标题',
      sessionId: 'sess-shared',
      profileId: 'alpha',
      trace: sharedTrace,
    });
    const betaRun = createRunRecord({
      id: 'run-beta-1',
      mode: 'goal',
      prompt: '完全相同的标题',
      sessionId: 'sess-shared',
      profileId: 'beta',
      trace: sharedTrace,
    });
    runStore.createRun(alphaRun);
    runStore.createRun(betaRun);

    const kanban = createKanbanStore({ stateDir: alpha.stateDir });
    const parentCard = kanban.createTask({ title: '父卡片', description: 'parent' });
    const linkedGoalCard = kanban.createTask({
      title: '完全相同的标题',
      description: 'valid goal card',
      assignee: 'alpha',
      goalMode: true,
      goalAcceptance: ['check alpha goal'],
    });
    const mismatchedGoalCard = kanban.createTask({
      title: '跨Profile错误绑定卡片',
      description: 'mismatched profile',
      assignee: 'beta',
      goalMode: true,
      goalAcceptance: ['check beta goal'],
    });
    kanban.link(parentCard.id, linkedGoalCard.id);
    kanban.linkGoalRun(linkedGoalCard.id, {
      runId: 'run-alpha-1',
      profile: 'alpha',
      workspacePath: root,
    });
    kanban.linkGoalRun(mismatchedGoalCard.id, {
      runId: 'run-beta-1',
      profile: 'beta', // mismatched with alpha board!
      workspacePath: root,
    });

    // Subagents with continuation chain + same sessionId & title (must NOT link to Run/Card)
    const subStore = createSubagentStore(alpha.stateDir);
    const sub1 = subStore.create({
      id: 'sub-root',
      sessionId: 'sess-shared',
      role: 'scout',
      task: '完全相同的标题',
      status: 'completed',
      continuedBy: 'sub-next',
    });
    subStore.create({
      id: 'sub-next',
      sessionId: 'sess-shared',
      role: 'scout',
      task: '续跑子任务',
      status: 'completed',
      continuedFrom: sub1.id,
      rootId: sub1.id,
    });

    // Handoff with same title & traceId (must NOT link to Run/Card)
    const hoStore = createProfileHandoffStore({ stateDir: cortexDir, ownerProfileId: 'shared' });
    hoStore.createHandoff({
      fromProfileId: 'alpha',
      toProfileId: 'beta',
      title: '完全相同的标题',
      briefing: 'same traceId handoff',
      trace: sharedTrace,
    });

    const res = queryUnifiedTasks({
      profile: alpha,
      cortexDir,
      mountedKanbanStore: kanban,
    });
    const byRaw = new Map(res.records.map((r) => [`${r.source}:${r.rawId}`, r]));

    // Valid Goal Card <-> Run bidirectional verified link + Kanban parent-child link
    const cardRec = byRaw.get(`kanban:${linkedGoalCard.id}`);
    const runRec = byRaw.get('run:run-alpha-1');
    assert.ok(
      cardRec.verifiedLinks.some(
        (l) => l.relation === 'drives_goal_run' && l.targetRecordKey === runRec.recordKey
      )
    );
    assert.ok(
      cardRec.verifiedLinks.some(
        (l) => l.relation === 'child_of_kanban_card' && l.targetRecordKey.endsWith(encodeURIComponent(parentCard.id))
      )
    );
    assert.ok(
      runRec.verifiedLinks.some(
        (l) => l.relation === 'driven_by_kanban_card' && l.targetRecordKey === cardRec.recordKey
      )
    );

    // Mismatched goal_run_profile produces ZERO goal link
    const mismatchRec = byRaw.get(`kanban:${mismatchedGoalCard.id}`);
    assert.equal(
      mismatchRec.verifiedLinks.some((l) => l.relation === 'drives_goal_run'),
      false,
      'must not link across mismatched goal_run_profile'
    );

    // Subagent continuation links are continuation relations, NOT parent-child or Run links
    const subNextRec = byRaw.get('subagent:sub-next');
    assert.ok(subNextRec.verifiedLinks.some((l) => l.relation === 'continued_from'));
    assert.ok(subNextRec.verifiedLinks.some((l) => l.relation === 'continuation_root'));
    assert.equal(
      subNextRec.verifiedLinks.some((l) => l.targetRecordKey.startsWith('run:') || l.targetRecordKey.startsWith('kanban:')),
      false
    );

    // Handoff has no fabricated link despite identical traceId and title
    const hoRec = res.records.find((r) => r.source === 'handoff');
    assert.deepEqual(hoRec.verifiedLinks, []);

    kanban.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Group 3: Profile scoping, legacy default attribution, Handoff 3-party visibility, and symlink traversal rejection', () => {
  const { root, cortexDir, registry, createProfile } = makeTmpEnv('cortex-utv-g3-');
  try {
    const defProf = registry.resolve('default');
    const alpha = createProfile('alpha');
    const beta = createProfile('beta');
    const gamma = createProfile('gamma');

    // Legacy Run with NO profileId + explicit alpha/beta runs
    fs.writeFileSync(
      path.join(cortexDir, 'runs.json'),
      JSON.stringify({
        runs: [
          { id: 'run-legacy', mode: 'goal', status: 'paused', goal: { name: '历史无归属任务' } },
          { id: 'run-alpha', profileId: 'alpha', mode: 'plan', status: 'pending_approval', goal: { name: 'Alpha计划' } },
          { id: 'run-beta', profileId: 'beta', mode: 'goal', status: 'running', goal: { name: 'Beta目标' } },
        ],
      }),
      'utf8'
    );

    // Handoff alpha -> beta (gamma must NOT see it)
    const hoStore = createProfileHandoffStore({ stateDir: cortexDir, ownerProfileId: 'shared' });
    const ho = hoStore.createHandoff({
      fromProfileId: 'alpha',
      toProfileId: 'beta',
      title: '调研转选品',
      briefing: '交接材料',
    });

    // Symlink attack inside gamma's stateDir pointing outside to alpha's subagents
    const outsideDir = path.join(root, 'outside-secret');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(
      path.join(outsideDir, 'leak.json'),
      JSON.stringify({ version: 1, sessionId: 's', agents: [{ id: 'sub-secret', task: 'secret', status: 'completed' }] })
    );
    fs.mkdirSync(gamma.stateDir, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(gamma.stateDir, 'subagents'));

    const resDefault = queryUnifiedTasks({ profile: defProf, cortexDir });
    const resAlpha = queryUnifiedTasks({ profile: alpha, cortexDir });
    const resBeta = queryUnifiedTasks({ profile: beta, cortexDir });
    const resGamma = queryUnifiedTasks({ profile: gamma, cortexDir });

    // Legacy run visible ONLY in default with legacy_default attribution
    const legacyInDefault = resDefault.records.find((r) => r.rawId === 'run-legacy');
    assert.ok(legacyInDefault);
    assert.equal(legacyInDefault.profileAttribution, 'legacy_default');
    assert.equal(resAlpha.records.some((r) => r.rawId === 'run-legacy' || r.rawId === 'run-beta'), false);
    assert.equal(resBeta.records.some((r) => r.rawId === 'run-legacy' || r.rawId === 'run-alpha'), false);

    // Handoff visible to alpha (outbound) & beta (inbound) with IDENTICAL recordKey, invisible to gamma
    const hoAlpha = resAlpha.records.find((r) => r.rawId === ho.id);
    const hoBeta = resBeta.records.find((r) => r.rawId === ho.id);
    assert.ok(hoAlpha && hoBeta);
    assert.equal(hoAlpha.recordKey, hoBeta.recordKey, 'Handoff identity must be identical from both sides');
    assert.equal(hoAlpha.meta.direction, 'outbound');
    assert.equal(hoBeta.meta.direction, 'inbound');
    assert.equal(resGamma.records.some((r) => r.source === 'handoff'), false);

    // Symlinked subagents dir in gamma is strictly rejected
    assert.equal(resGamma.sources.subagents.status, 'error');
    assert.equal(resGamma.sources.subagents.error.code, 'SYMLINK_REJECTED');
    assert.equal(resGamma.records.some((r) => r.rawId === 'sub-secret'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Group 4: Error handling (ENOENT vs ENOTDIR vs CORRUPT_JSON vs INVALID_STRUCTURE vs partial multi-file corruption)', () => {
  const { root, cortexDir, createProfile } = makeTmpEnv('cortex-utv-g4-');
  try {
    const prof = createProfile('errprof');
    fs.mkdirSync(prof.stateDir, { recursive: true });

    // 1. runs.json = CORRUPT_JSON
    fs.writeFileSync(path.join(cortexDir, 'runs.json'), '{broken json', 'utf8');

    // 2. handoffs/mailbox.json = valid JSON but wrong structure (array instead of { handoffs: [] })
    fs.mkdirSync(path.join(cortexDir, 'handoffs'), { recursive: true });
    fs.writeFileSync(path.join(cortexDir, 'handoffs', 'mailbox.json'), '[]', 'utf8');

    // 3. ENOTDIR: regular file placed at `workbench` (parent of staged-workflows)
    fs.writeFileSync(path.join(prof.stateDir, 'workbench'), 'not-a-dir', 'utf8');

    // 4. Multi-file partial corruption in subagents/: 1 healthy session + 1 corrupt session
    const subDir = path.join(prof.stateDir, 'subagents');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(
      path.join(subDir, 'healthy.json'),
      JSON.stringify({
        version: 1,
        sessionId: 's-ok',
        agents: [{ id: 'sub-good', role: 'scout', task: '健康记录', status: 'completed' }],
      }),
      'utf8'
    );
    fs.writeFileSync(path.join(subDir, 'corrupt.json'), '{{{not-json', 'utf8');

    const res = queryUnifiedTasks({ profile: prof, cortexDir });

    assert.equal(res.sources.kanban.status, 'not_initialized');
    assert.equal(res.sources.runs.status, 'error');
    assert.equal(res.sources.runs.error.code, 'CORRUPT_JSON');
    assert.equal(res.sources.handoffs.status, 'error');
    assert.equal(res.sources.handoffs.error.code, 'INVALID_STRUCTURE');

    // ENOTDIR MUST be error, never not_initialized!
    assert.equal(res.sources.stagedWorkflows.status, 'error');
    assert.equal(res.sources.stagedWorkflows.error.code, 'ENOTDIR');

    // Partial failure in subagents keeps healthy record, reports partial: true & count === 1
    assert.equal(res.sources.subagents.status, 'error');
    assert.equal(res.sources.subagents.partial, true);
    assert.equal(res.sources.subagents.failedFiles, 1);
    assert.equal(res.sources.subagents.count, 1);
    assert.equal(res.records.length, 1);
    assert.equal(res.records[0].rawId, 'sub-good');

    // Ensure no host absolute paths leaked in any error message
    for (const src of Object.values(res.sources)) {
      if (src.error) {
        assert.equal(src.error.message.includes(root), false, 'must not leak host temp path');
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Group 5: Status & evidence honesty (done != verified, automated != manual, null refs, truncation)', () => {
  const { root, cortexDir, createProfile } = makeTmpEnv('cortex-utv-g5-');
  try {
    const prof = createProfile('honest');
    const kanban = createKanbanStore({ stateDir: prof.stateDir });
    // Done Kanban card with NO verification evidence
    const doneCard = kanban.createTask({ title: '已完成但无验收', description: 'd' });
    kanban.moveTask(doneCard.id, 'done', { force: true });

    // Runs: (1) completed with automated verification only; (2) completed with manual review; (3) completed with NO verification
    const runStore = createRunStore(cortexDir);
    runStore.createRun({
      ...createRunRecord({ id: 'r-auto', mode: 'goal', prompt: '自动验收通过', profileId: 'honest' }),
      status: 'completed',
      verification: { status: 'passed', checks: [{ id: 'c1', status: 'passed' }], passed: 1 },
      review: null,
      completionReport: { generatedAt: '2026-11-24T12:00:00.000Z', status: 'completed' },
    });
    runStore.createRun({
      ...createRunRecord({ id: 'r-manual', mode: 'goal', prompt: '人工验收通过', profileId: 'honest' }),
      status: 'completed',
      verification: { status: 'passed', checks: [{ id: 'c1', status: 'passed' }], passed: 1 },
      review: { approved: true, note: '人工已核对' },
    });
    runStore.createRun({
      ...createRunRecord({ id: 'r-none', mode: 'plan', prompt: '无验证记录', profileId: 'honest' }),
      status: 'completed',
      verification: null,
      review: null,
      authorization: null,
      completionReport: null,
    });

    // Subagent completed with schemaValid=true -> still unknown verificationStatus & review=null
    const subStore = createSubagentStore(prof.stateDir);
    subStore.create({
      id: 'sub-done',
      sessionId: 's1',
      role: 'worker',
      task: '子任务自报完成',
      status: 'completed',
      schemaValid: true,
      text: '',
    });

    const res = queryUnifiedTasks({
      profile: prof,
      cortexDir,
      mountedKanbanStore: kanban,
    });
    const byId = new Map(res.records.map((r) => [r.rawId, r]));

    assert.equal(byId.get(doneCard.id).rawStatus, 'done');
    assert.equal(byId.get(doneCard.id).verificationStatus, 'unknown');
    assert.equal(byId.get(doneCard.id).evidenceRefs.report, null);
    assert.equal(byId.get(doneCard.id).evidenceRefs.review, null);

    assert.equal(byId.get('r-auto').verificationStatus, 'automated_passed');
    assert.equal(byId.get('r-manual').verificationStatus, 'manual_passed');
    assert.equal(byId.get('r-none').verificationStatus, 'unknown');
    assert.equal(byId.get('r-none').evidenceRefs.assignment, null);
    assert.equal(byId.get('r-none').evidenceRefs.report, null);
    assert.equal(byId.get('r-none').evidenceRefs.review, null);

    assert.equal(byId.get('sub-done').rawStatus, 'completed');
    assert.equal(byId.get('sub-done').verificationStatus, 'unknown');
    assert.equal(byId.get('sub-done').evidenceRefs.report, null);
    assert.equal(byId.get('sub-done').evidenceRefs.review, null);

    // Truncation cap honored and flagged
    const capped = queryUnifiedTasks({
      profile: prof,
      cortexDir,
      mountedKanbanStore: kanban,
      limits: { limit: 2 },
    });
    assert.equal(capped.truncated, true);
    assert.equal(capped.totalReturned, 2);
    assert.equal(capped.records.length, 2);
    const sumSourceCounts = Object.values(capped.sources).reduce((acc, s) => acc + s.count, 0);
    assert.equal(sumSourceCounts, capped.records.length);

    kanban.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Group 6: Composite recordKey collision safety & real HTTP GET /api/tasks/unified endpoint', async () => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-utv-http-'));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-utv-ws-'));
  const cortexDir = path.join(tempHome, '.cortex');
  fs.mkdirSync(cortexDir, { recursive: true });

  // Collision check directly on queryUnifiedTasks with identical rawId "dup:1" across scopes/sessions/sources
  const reg = createProfileRegistry({ rootDir: cortexDir });
  reg.create({ id: 'alpha' });
  const alpha = reg.resolve('alpha');
  writeWorkflowFixture(alpha, 'scope-1', 'a.json', {
    schema: 1,
    workflowId: 'dup:1',
    title: 'WF Scope 1',
    owner: { profileId: 'alpha', sessionId: 's1', cwd: '/a' },
    status: 'COMPLETED',
    stages: [],
    artifacts: [],
  });
  writeWorkflowFixture(alpha, 'scope-2', 'b.json', {
    schema: 1,
    workflowId: 'dup:1',
    title: 'WF Scope 2',
    owner: { profileId: 'alpha', sessionId: 's2', cwd: '/b' },
    status: 'COMPLETED',
    stages: [],
    artifacts: [],
  });
  const subStore = createSubagentStore(alpha.stateDir);
  subStore.create({ id: 'dup:1', sessionId: 'sess-A', task: 'Sub A', status: 'completed' });
  subStore.create({ id: 'dup:1', sessionId: 'sess-B', task: 'Sub B', status: 'completed' });
  const runStore = createRunStore(cortexDir);
  runStore.createRun(createRunRecord({ id: 'dup:1', mode: 'goal', prompt: 'Run dup', profileId: 'alpha' }));

  const directRes = queryUnifiedTasks({ profile: alpha, cortexDir });
  const keys = directRes.records.map((r) => r.recordKey);
  assert.equal(keys.length, 5);
  assert.equal(new Set(keys).size, 5, 'all composite recordKeys must be unique despite identical rawId "dup:1"');

  // Boot real isolated cortex-core.mjs HTTP server on ephemeral port
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  registerTestCore(base, tempHome);
  const child = spawn(process.execPath, ['server/cortex-core.mjs'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      HOME: tempHome,
      CORTEX_PORT: String(port),
      CORTEX_WORKSPACE: workspace,
      CORTEX_DASHBOARD: '0',
      CORTEX_ALLOW_MULTI: '1',
      CORTEX_KANBAN_AUTOSTART: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let logs = '';
  child.stdout.on('data', (c) => { logs += c.toString(); });
  child.stderr.on('data', (c) => { logs += c.toString(); });

  try {
    const start = Date.now();
    let healthy = false;
    while (Date.now() - start < 15_000) {
      try {
        const r = await fetch(`${base}/health`);
        if (r.ok) {
          healthy = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(healthy, `core health timeout: ${logs.slice(-1500)}`);

    // Valid profile GET /api/tasks/unified?profile=alpha
    const okResp = await fetch(`${base}/api/tasks/unified?profile=alpha`);
    assert.equal(okResp.status, 200);
    const okData = await okResp.json();
    assert.equal(okData.schemaVersion, 1);
    assert.equal(okData.readOnly, true);
    assert.equal(okData.profileScope, 'alpha');
    assert.equal(okData.sources.kanban.status, 'not_initialized');
    assert.equal(okData.records.length, 5);
    assert.equal(
      fs.existsSync(path.join(alpha.stateDir, 'kanban.db')),
      false,
      'HTTP GET /api/tasks/unified must NOT initialize kanban.db on disk'
    );

    // Unknown profile -> 404
    const missingResp = await fetch(`${base}/api/tasks/unified?profile=does-not-exist`);
    assert.equal(missingResp.status, 404);

    // Empty profile selector -> 400
    const emptyResp = await fetch(`${base}/api/tasks/unified?profile=`);
    assert.equal(emptyResp.status, 400);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      child.once('exit', resolve);
      setTimeout(resolve, 2000);
    });
    fs.rmSync(tempHome, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
