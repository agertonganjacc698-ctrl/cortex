import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createRunStore,
  createRunRecord,
  mergePlanTasks,
  recoverInterruptedRuns,
  computeGoalProgress,
  normalizeContract,
  renderContractBlock,
  normalizeSubgoals,
  MAX_SUBGOALS,
} from '../server/run-store.mjs';
import {
  normalizeCriteria,
  verifyRun,
  applyManualReview,
  criteriaFingerprint,
  canonicalWorkspacePath,
} from '../server/run-verifier.mjs';
import { createRunExecutor, buildTaskPrompt } from '../server/run-executor.mjs';

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Synthetic host scope used only by command-verification fixtures.
function commandFixture(workspace) {
  return { commandSandboxScope: { workspace, scratch: tempDir('cortex-command-scratch-'), hostHome: os.homedir(),
    profileId: 'default', sessionId: 'session-test', turnId: 'verification-test', readOnly: false, noShell: false },
    authorizeCommand: () => ({ allowed: true }) };
}

function makeTask(overrides = {}) {
  return {
    id: 'task-1',
    title: '生成结果',
    description: '生成 out/result.txt',
    agentRole: 'worker',
    dependsOn: [],
    status: 'pending',
    attempts: 0,
    maxRetries: 1,
    ...overrides,
  };
}

function makeRun(store, overrides = {}) {
  const run = createRunRecord({
    mode: 'goal',
    prompt: 'test goal',
    sessionId: 'session-test',
    goalName: '测试目标',
    goalDescription: '生成并验证结果文件',
    successCriteria: overrides.successCriteria,
    budget: overrides.budget,
    workspacePath: overrides.workspacePath,
    contract: overrides.contract,
    subgoals: overrides.subgoals,
  });
  store.createRun(run);
  return store.getRun(run.id);
}

function approvePlan(store, run, tasks, acceptance, extra = {}) {
  const now = new Date().toISOString();
  const plan = {
    id: `plan-${run.id}`,
    version: 1,
    summary: '测试计划',
    acceptance,
    tasks,
    createdAt: now,
  };
  const goal = { ...run.goal, status: 'running', successCriteria: acceptance };
  // The authorization is bound to the exact plan version, acceptance set and
  // canonical workspace the user would see at approval time.
  const approved = { ...run, plan, approvedPlanVersion: 1, goal };
  const authorization = {
    approvedAt: now,
    planVersion: 1,
    approvedBy: 'user',
    permissionMode: 'full',
    criteriaHash: criteriaFingerprint(approved),
    workspacePath: canonicalWorkspacePath(run.workspacePath),
  };
  return store.updateRun(run.id, {
    status: 'running',
    plan,
    approvedPlanVersion: 1,
    authorization,
    goal,
    usage: { ...run.usage, startedAt: now, lastProgressAt: now },
    ...extra,
  });
}

/**
 * Attach a minimal approved plan, matching approvedPlanVersion, a criteria
 * fingerprint and the canonical workspace binding expected by verifyRun.
 * Direct verifyRun fixtures must pass the same workspacePath they use here.
 */
function withRunAuthorization(run, workspacePath, overrides = {}) {
  const plan = overrides.plan ?? {
    id: `plan-${run?.goal?.id || 'direct'}`,
    version: overrides.planVersion ?? 1,
    acceptance: overrides.acceptance ?? run?.goal?.successCriteria ?? [],
    tasks: [],
    createdAt: new Date().toISOString(),
  };
  const prepared = {
    ...run,
    plan,
    approvedPlanVersion: plan.version,
    workspacePath,
    authorization: {
      approvedAt: new Date().toISOString(),
      planVersion: plan.version,
      approvedBy: 'user',
      permissionMode: overrides.permissionMode ?? 'full',
      criteriaHash: '',
      workspacePath: canonicalWorkspacePath(workspacePath),
    },
  };
  prepared.authorization.criteriaHash = criteriaFingerprint(prepared);
  return prepared;
}

function makeExecutor(store, workspacePath, runTask) {
  return createRunExecutor({
    store,
    runTask,
    // The run's workspacePath is kept in sync by approvePlan; pass the same
    // effective workspace explicitly in case the executor accepts a default.
    defaultWorkspacePath: workspacePath,
    verify: (run) => verifyRun(run, { workspacePath }),
  });
}

test('store persists runs and updates them atomically', () => {
  const dir = tempDir('cortex-run-store-');
  const store = createRunStore(dir);
  const run = makeRun(store);
  assert.equal(store.getRun(run.id).goal.name, '测试目标');
  const updated = store.updateRun(run.id, { error: 'x' });
  assert.equal(updated.error, 'x');
  const rejected = store.updateRunIf(
    run.id,
    (current) => current.status === 'does-not-exist',
    { error: 'should not apply' }
  );
  assert.equal(rejected, null);
  assert.equal(store.getRun(run.id).error, 'x');
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'runs.json'), 'utf8'));
  assert.equal(raw.runs.length, 1);
  assert.equal(raw.runs[0].id, run.id);
});

test('createRunRecord persists only an explicit valid sourceMessageId', () => {
  const dir = tempDir('cortex-run-source-msg-');
  const store = createRunStore(dir);
  const run = createRunRecord({
    mode: 'goal',
    prompt: '从消息创建目标',
    sessionId: 'session-source-test',
    sourceMessageId: '  user-msg-123  ',
  });
  store.createRun(run);
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'runs.json'), 'utf8'));
  assert.equal(raw.runs[0].sourceMessageId, 'user-msg-123');
  // Provenance stays top-level and never leaks into goal/plan/verification.
  assert.equal(Object.hasOwn(raw.runs[0].goal, 'sourceMessageId'), false);
  assert.equal(Object.hasOwn(raw.runs[0], 'plan'), true);
  assert.equal(raw.runs[0].plan, null);
  assert.equal(Object.hasOwn(raw.runs[0], 'verification'), true);
  assert.equal(raw.runs[0].verification, null);

  // The longest still-valid id is preserved exactly.
  const maxId = 'm'.repeat(200);
  assert.equal(
    createRunRecord({ mode: 'goal', prompt: '边界', sourceMessageId: maxId })
      .sourceMessageId,
    maxId
  );

  // Legacy records (no field) keep the exact old shape.
  const legacy = createRunRecord({ mode: 'goal', prompt: '旧记录' });
  assert.equal(Object.hasOwn(legacy, 'sourceMessageId'), false);

  for (const value of [
    '',
    '   ',
    'bad\nid',
    'bad\u0000id',
    'bad\u007fid',
    'x'.repeat(201),
    42,
    null,
    { id: 'x' },
    ['x'],
  ]) {
    const invalid = createRunRecord({
      mode: 'goal',
      prompt: '非法来源',
      sourceMessageId: value,
    });
    assert.equal(
      Object.hasOwn(invalid, 'sourceMessageId'),
      false,
      `omits invalid sourceMessageId: ${JSON.stringify(value)}`
    );
  }
});

test('mergePlanTasks preserves completed steps and resets changed ones', () => {
  const existing = [
    makeTask({ id: 'task-1', status: 'completed', attempts: 1, output: 'done' }),
    makeTask({ id: 'task-2', title: '第二步', status: 'pending' }),
  ];
  const merged = mergePlanTasks(
    existing,
    [
      { id: 'task-1', title: '生成结果', description: '生成 out/result.txt', dependsOn: [] },
      { id: 'task-2', title: '第二步', description: '新的描述', dependsOn: [0] },
      { title: '第三步', description: '新增步骤', dependsOn: [1] },
    ],
    'goal'
  );
  assert.equal(merged.length, 3);
  assert.equal(merged[0].status, 'completed');
  assert.equal(merged[0].attempts, 1);
  assert.equal(merged[0].output, 'done');
  assert.equal(merged[1].status, 'pending');
  assert.equal(merged[1].attempts, 0);
  assert.deepEqual(merged[1].dependsOn, ['task-1']);
  assert.deepEqual(merged[2].dependsOn, ['task-2']);
});

test('normalizeCriteria treats strings and unknown types as manual', () => {
  const criteria = normalizeCriteria([
    '人工确认结果',
    { description: '结构检查', type: 'not-real' },
    { description: '文件存在', type: 'file_exists', path: 'out/result.txt' },
  ]);
  assert.equal(criteria.length, 3);
  assert.equal(criteria[0].type, 'manual');
  assert.equal(criteria[1].type, 'manual');
  assert.equal(criteria[2].type, 'file_exists');
});

test('verifyRun uses deterministic checks and requires manual review when needed', async () => {
  const workspace = tempDir('cortex-verify-');
  fs.mkdirSync(path.join(workspace, 'out'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'out', 'result.txt'), 'hello cortex', 'utf8');
  fs.writeFileSync(path.join(workspace, 'out', 'data.json'), JSON.stringify({ ok: true }), 'utf8');

  const run = withRunAuthorization(
    {
      goal: {
        successCriteria: [
          { id: 'c1', description: '文件存在', type: 'file_exists', path: 'out/result.txt' },
          { id: 'c2', description: '内容包含', type: 'file_contains', path: 'out/result.txt', contains: 'cortex' },
          { id: 'c3', description: '旧文件不存在', type: 'file_not_exists', path: 'out/old.txt' },
          { id: 'c4', description: 'JSON 字段', type: 'json_field', path: 'out/data.json', field: 'ok', equals: true },
          { id: 'c5', description: '命令通过', type: 'command', command: 'grep -q cortex out/result.txt' },
          { id: 'c6', description: '人工检查', type: 'manual' },
        ],
      },
    },
    workspace
  );
  const verification = await verifyRun(run, { workspacePath: workspace, ...commandFixture(workspace) });
  assert.equal(verification.status, process.platform === 'darwin' ? 'manual' : 'blocked');
  assert.equal(verification.passed, process.platform === 'darwin' ? 5 : 4);
  assert.equal(verification.manual, 1);
  assert.equal(verification.failed, 0);
  assert.equal(verification.blocked, process.platform === 'darwin' ? 0 : 1);
  if (process.platform !== 'darwin') assert.equal(verification.checks.find(check => check.type === 'command').code, 'SANDBOX_UNAVAILABLE');

  const failing = await verifyRun(
    withRunAuthorization(
      { goal: { successCriteria: [{ description: '文件存在', type: 'file_exists', path: 'missing.txt' }] } },
      workspace
    ),
    { workspacePath: workspace }
  );
  assert.equal(failing.status, 'failed');
  assert.equal(failing.checks[0].status, 'failed');

  const outside = await verifyRun(
    withRunAuthorization(
      { goal: { successCriteria: [{ description: '越界', type: 'file_exists', path: '../outside.txt' }] } },
      workspace
    ),
    { workspacePath: workspace }
  );
  assert.equal(outside.status, 'failed');

  const empty = await verifyRun(
    withRunAuthorization({ goal: { successCriteria: [] } }, workspace, {
      acceptance: [],
    }),
    { workspacePath: workspace }
  );
  assert.equal(empty.status, 'manual');
  assert.equal(empty.checks.length, 1);
});

test('weak delivery needs review and cannot override failed file criteria', async () => {
  const workspace = tempDir('cortex-r01-verification-');
  const weak = { id: 'weak', description: '交付说明', type: 'deliverable_ready' };
  const file = { id: 'file', description: '报告内容', type: 'file_contains', path: 'report.txt', contains: 'RESULT=PASS' };
  const tasks = [{ status: 'completed', output: '报告已生成并且正确。This is a sufficiently long self-report claiming the file exists and has passed verification.' }];
  const check = async (criteria) => {
    const run = withRunAuthorization({ goal: { successCriteria: criteria } }, workspace);
    run.plan.tasks = tasks;
    return verifyRun(run, { workspacePath: workspace });
  };
  const weakOnly = await check([weak]);
  assert.equal(weakOnly.status, 'manual');
  assert.equal(weakOnly.checks[0].status, 'manual');
  for (const content of [null, 'RESULT=FAIL']) {
    if (content !== null) fs.writeFileSync(path.join(workspace, 'report.txt'), content);
    const result = await check([file, weak]);
    assert.equal(result.status, 'failed');
    assert.equal(result.checks[0].status, 'failed');
    const reviewed = applyManualReview({ verification: result }, { approved: true, note: 'review' });
    assert.equal(reviewed.status, 'failed');
    assert.equal(reviewed.verification.checks[0].status, 'failed');
  }
  fs.writeFileSync(path.join(workspace, 'report.txt'), 'RESULT=PASS');
  const correct = await check([file]);
  assert.equal(correct.status, 'passed');
  assert.equal(correct.checks[0].status, 'passed');
});

test('applyManualReview only closes manual checks', async () => {
  const run = {
    verification: {
      at: new Date().toISOString(),
      status: 'manual',
      checks: [
        { id: 'a', description: '自动检查', type: 'file_exists', status: 'passed', expected: 'x', actual: 'x' },
        { id: 'b', description: '人工检查', type: 'manual', status: 'manual', expected: 'x', actual: 'x' },
      ],
      passed: 1,
      failed: 0,
      manual: 1,
    },
  };
  const approved = applyManualReview(run, { approved: true, note: '确认' });
  assert.equal(approved.status, 'passed');
  assert.equal(approved.verification.checks[1].status, 'passed');
  assert.equal(approved.verification.checks[0].status, 'passed');

  const rejected = applyManualReview(run, { approved: false, note: '不合格' });
  assert.equal(rejected.status, 'failed');
  assert.equal(rejected.verification.checks[1].status, 'failed');

  // String "false" must never be treated as approval.
  const stringFalse = applyManualReview(run, { approved: 'false' });
  assert.equal(stringFalse.status, 'failed');
  assert.equal(stringFalse.review.approved, false);

  // Blocked outranks manual and passed: a manual review cannot turn a blocked
  // verification into a pass.
  const blockedReview = applyManualReview(
    {
      verification: {
        at: new Date().toISOString(),
        status: 'blocked',
        checks: [
          { id: 'a', description: '自动检查', type: 'file_exists', status: 'passed' },
          { id: 'b', description: '人工检查', type: 'manual', status: 'manual' },
          { id: 'c', description: '被阻止命令', type: 'command', status: 'blocked', attempts: 0 },
        ],
        passed: 1,
        failed: 0,
        manual: 1,
        blocked: 1,
      },
    },
    { approved: true, note: '确认' }
  );
  assert.equal(blockedReview.status, 'blocked');
  assert.equal(blockedReview.verification.passed, 2);
  assert.equal(blockedReview.verification.manual, 0);
  assert.equal(blockedReview.verification.blocked, 1);

  // Empty/weak checks cannot auto-pass.
  const weakWorkspace = tempDir('cortex-verify-weak-');
  const weak = await verifyRun(
    withRunAuthorization(
      {
        goal: {
          successCriteria: [
            { description: '包含', type: 'file_contains', path: 'out/result.txt' },
          ],
        },
      },
      weakWorkspace
    ),
    { workspacePath: weakWorkspace }
  );
  assert.equal(weak.status, 'manual');
  assert.equal(weak.checks[0].status, 'manual');
});

test('recoverInterruptedRuns pauses the run and flags in-flight steps', () => {
  const dir = tempDir('cortex-recover-');
  const store = createRunStore(dir);
  const run = makeRun(store);
  approvePlan(store, run, [makeTask({ status: 'running', attempts: 1 })], []);
  recoverInterruptedRuns(store);
  const recovered = store.getRun(run.id);
  assert.equal(recovered.status, 'paused');
  assert.equal(recovered.plan.tasks[0].status, 'failed');
  assert.equal(recovered.plan.tasks[0].action.effect, 'unknown');
  assert.equal(recovered.plan.tasks[0].needsRecheck, true);
  assert.equal(recovered.recovery.from, 'running');
  assert.ok(recovered.reflections.some((item) => item.trigger === 'interrupted'));

  const progress = computeGoalProgress({
    verification: {
      checks: [{ status: 'passed' }, { status: 'failed' }],
    },
  });
  assert.equal(progress, 50);
});

test('executor completes only when acceptance checks pass', async () => {
  const dir = tempDir('cortex-exec-complete-');
  const workspace = tempDir('cortex-workspace-');
  const store = createRunStore(dir);
  const run = makeRun(store, { workspacePath: workspace });
  const acceptance = [
    { id: 'crit-1', description: '结果文件存在', type: 'file_exists', path: 'out/result.txt' },
  ];
  approvePlan(store, run, [makeTask()], acceptance);
  let calls = 0;
  const executor = makeExecutor(store, workspace, async () => {
    calls += 1;
    fs.mkdirSync(path.join(workspace, 'out'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'out', 'result.txt'), 'ok', 'utf8');
    return { text: '已生成 out/result.txt' };
  });
  await executor.execute(run.id);
  const done = store.getRun(run.id);
  assert.equal(calls, 1);
  assert.equal(done.status, 'completed');
  assert.equal(done.verification.status, 'passed');
  assert.equal(done.goal.progress, 100);
  assert.deepEqual(done.stopReason.verified, ['结果文件存在']);
});

test('tool success with failed acceptance does not mark the goal complete', async () => {
  const dir = tempDir('cortex-exec-fail-verify-');
  const workspace = tempDir('cortex-workspace-');
  const store = createRunStore(dir);
  const run = makeRun(store, { workspacePath: workspace });
  approvePlan(
    store,
    run,
    [makeTask()],
    [{ id: 'crit-1', description: '结果文件存在', type: 'file_exists', path: 'out/result.txt' }]
  );
  const executor = makeExecutor(store, workspace, async () => ({ text: '完成了' }));
  await executor.execute(run.id);
  const done = store.getRun(run.id);
  assert.equal(done.status, 'blocked');
  assert.equal(done.verification.status, 'failed');
  assert.equal(done.stopReason.code, 'acceptance_failed');
  assert.ok(done.reflections.some((item) => item.trigger === 'verification_failure'));
});

test('executor retries a failing step then blocks at the limit', async () => {
  const dir = tempDir('cortex-exec-retry-');
  const workspace = tempDir('cortex-workspace-');
  const store = createRunStore(dir);
  const run = makeRun(store, {
    workspacePath: workspace,
    budget: { maxConsecutiveFailures: 10 },
  });
  approvePlan(store, run, [makeTask({ maxRetries: 1 })], [
    { id: 'crit-1', description: '文件存在', type: 'file_exists', path: 'out/result.txt' },
  ]);
  let calls = 0;
  const executor = makeExecutor(store, workspace, async () => {
    calls += 1;
    return { error: '模拟失败：timeout', effectEvidence: { kind: 'read_only' } };
  });
  await executor.execute(run.id);
  const done = store.getRun(run.id);
  assert.equal(calls, 2);
  assert.equal(done.status, 'blocked');
  assert.equal(done.stopReason.code, 'task_failed');
  assert.equal(done.plan.tasks[0].attempts, 2);
  assert.ok(done.reflections.length >= 2);
});

test('task retry limit falls back to the run budget', async () => {
  const dir = tempDir('cortex-exec-budget-retry-');
  const workspace = tempDir('cortex-workspace-');
  const store = createRunStore(dir);
  const run = makeRun(store, { budget: { maxRetries: 0 }, workspacePath: workspace });
  approvePlan(store, run, [makeTask({ maxRetries: undefined })], []);
  let calls = 0;
  const executor = makeExecutor(store, workspace, async () => {
    calls += 1;
    return { error: '模拟失败' };
  });
  await executor.execute(run.id);
  assert.equal(calls, 1);
  assert.equal(store.getRun(run.id).status, 'blocked');
});

test('executor refuses to run an unapproved plan version', async () => {
  const dir = tempDir('cortex-exec-version-');
  const workspace = tempDir('cortex-workspace-');
  const store = createRunStore(dir);
  const run = makeRun(store, { workspacePath: workspace });
  approvePlan(store, run, [makeTask()], []);
  store.updateRun(run.id, {
    plan: { ...store.getRun(run.id).plan, version: 2 },
  });
  let calls = 0;
  const executor = makeExecutor(store, workspace, async () => {
    calls += 1;
    return { text: '不应执行' };
  });
  await executor.execute(run.id);
  assert.equal(calls, 0);
  assert.equal(store.getRun(run.id).status, 'pending_approval');
});

test('pause leaves the in-flight step unknown and flagged for recheck', async () => {
  const dir = tempDir('cortex-exec-pause-');
  const workspace = tempDir('cortex-workspace-');
  const store = createRunStore(dir);
  const run = makeRun(store, { workspacePath: workspace });
  approvePlan(store, run, [makeTask()], []);
  let started;
  const startedPromise = new Promise((resolve) => {
    started = resolve;
  });
  const executor = makeExecutor(store, workspace, (prompt, ctx) => {
    started();
    return new Promise((resolve) => {
      ctx.control.abort = () =>
        resolve({
          text: '',
          error: null,
          cancelled: true,
          cancelReason: ctx.control.stopReason,
        });
    });
  });
  const execution = executor.execute(run.id);
  await startedPromise;
  executor.requestStop(run.id, 'paused');
  // A resume request waits for this to resolve before starting new work.
  assert.equal(await executor.waitForIdle(run.id, 1000), true);
  await execution;
  const paused = store.getRun(run.id);
  assert.equal(paused.status, 'paused');
  assert.equal(paused.plan.tasks[0].status, 'failed');
  assert.equal(paused.plan.tasks[0].action.effect, 'unknown');
  assert.equal(paused.plan.tasks[0].attempts, 1);
  assert.equal(paused.plan.tasks[0].needsRecheck, true);
});

test('cancel marks the in-flight step cancelled', async () => {
  const dir = tempDir('cortex-exec-cancel-');
  const workspace = tempDir('cortex-workspace-');
  const store = createRunStore(dir);
  const run = makeRun(store, { workspacePath: workspace });
  approvePlan(store, run, [makeTask()], []);
  let started;
  const startedPromise = new Promise((resolve) => {
    started = resolve;
  });
  const executor = makeExecutor(store, workspace, (prompt, ctx) => {
    started();
    return new Promise((resolve) => {
      ctx.control.abort = () =>
        resolve({
          text: '',
          error: null,
          cancelled: true,
          cancelReason: ctx.control.stopReason,
        });
    });
  });
  const execution = executor.execute(run.id);
  await startedPromise;
  executor.requestStop(run.id, 'cancelled');
  await execution;
  const cancelled = store.getRun(run.id);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.plan.tasks[0].status, 'cancelled');
});

test('planning pause reuses the checkpoint mechanism and records a planning stop reason', async () => {
  const dir = tempDir('cortex-exec-planning-pause-');
  const workspace = tempDir('cortex-workspace-');
  const store = createRunStore(dir);
  const run = makeRun(store, { workspacePath: workspace });
  approvePlan(store, run, [makeTask()], []);
  let started;
  const startedPromise = new Promise((resolve) => {
    started = resolve;
  });
  const executor = makeExecutor(store, workspace, (prompt, ctx) => {
    started();
    return new Promise((resolve) => {
      ctx.control.abort = () =>
        resolve({
          text: '',
          error: null,
          cancelled: true,
          cancelReason: ctx.control.stopReason,
        });
    });
  });
  const execution = executor.execute(run.id);
  await startedPromise;
  executor.requestStop(run.id, 'paused', 'planning');
  assert.equal(await executor.waitForIdle(run.id, 1000), true);
  await execution;
  const paused = store.getRun(run.id);
  assert.equal(paused.status, 'paused');
  assert.equal(paused.stopReason.code, 'paused_for_planning');
  assert.match(paused.stopReason.message, /计划模式/);
  assert.equal(paused.plan.tasks[0].status, 'failed');
  assert.equal(paused.plan.tasks[0].action.effect, 'unknown');
  assert.equal(paused.plan.tasks[0].attempts, 1);
  assert.equal(paused.plan.tasks[0].needsRecheck, true);
});

test('a stale task result cannot complete a planning-paused run', async () => {
  const dir = tempDir('cortex-exec-stale-task-');
  const workspace = tempDir('cortex-workspace-');
  const store = createRunStore(dir);
  const run = makeRun(store, { workspacePath: workspace });
  approvePlan(store, run, [makeTask()], []);
  let started;
  const startedPromise = new Promise((resolve) => {
    started = resolve;
  });
  // A worker that ignores the abort and resolves a success result late, like
  // a slow engine child that already wrote its output.
  const executor = makeExecutor(store, workspace, (prompt, ctx) => {
    started();
    return new Promise((resolve) => {
      ctx.control.abort = () => {};
      setTimeout(() => resolve({ text: '步骤完成' }), 150);
    });
  });
  const execution = executor.execute(run.id);
  await startedPromise;
  executor.requestStop(run.id, 'paused', 'planning');
  // Entering planning also persists the paused status immediately, exactly
  // like the core's planning entry does.
  store.updateRun(run.id, {
    status: 'paused',
    goal: { ...store.getRun(run.id).goal, status: 'paused' },
  });
  await execution;
  const latest = store.getRun(run.id);
  assert.equal(latest.status, 'paused');
  assert.equal(latest.plan.tasks[0].status, 'failed');
  assert.equal(latest.plan.tasks[0].action.effect, 'unknown');
  assert.equal(latest.plan.tasks[0].needsRecheck, true);
  assert.equal(latest.plan.tasks[0].output, undefined);
  assert.equal(latest.stopReason.code, 'paused_for_planning');
});

test('a late verifier result cannot complete a planning-paused run', async () => {
  const dir = tempDir('cortex-exec-stale-verify-');
  const workspace = tempDir('cortex-workspace-');
  const store = createRunStore(dir);
  const run = makeRun(store, { workspacePath: workspace });
  approvePlan(store, run, [], [
    { id: 'crit-1', description: '结果文件存在', type: 'file_exists', path: 'out/result.txt' },
  ]);
  let started;
  const startedPromise = new Promise((resolve) => {
    started = resolve;
  });
  let releaseVerify;
  const verifyGate = new Promise((resolve) => {
    releaseVerify = resolve;
  });
  const executor = createRunExecutor({
    store,
    runTask: async () => ({ text: 'ok' }),
    verify: async () => {
      started();
      await verifyGate;
      return {
        at: new Date().toISOString(),
        status: 'passed',
        checks: [
          { id: 'crit-1', description: '结果文件存在', type: 'file_exists', status: 'passed' },
        ],
        passed: 1,
        failed: 0,
        manual: 0,
      };
    },
  });
  const execution = executor.execute(run.id);
  await startedPromise;
  // The verifier is still in flight, so its control must be reachable and the
  // pause must interrupt it rather than letting a late pass complete the run.
  assert.equal(
    executor.requestStop(run.id, 'paused', 'planning'),
    true,
    'requestStop must reach the control while verification is in flight'
  );
  store.updateRun(run.id, {
    status: 'paused',
    goal: { ...store.getRun(run.id).goal, status: 'paused' },
  });
  releaseVerify();
  await execution;
  const latest = store.getRun(run.id);
  assert.equal(latest.status, 'paused');
  assert.equal(latest.goal.status, 'paused');
  assert.equal(latest.verification, null);
  assert.equal(latest.stopReason.code, 'paused_for_planning');
  assert.match(latest.stopReason.message, /计划模式/);
});

test('budget exhaustion blocks the run without calling the model', async () => {
  const dir = tempDir('cortex-exec-budget-');
  const workspace = tempDir('cortex-workspace-');
  const store = createRunStore(dir);
  const run = makeRun(store, { budget: { maxModelCalls: 1 }, workspacePath: workspace });
  const approved = approvePlan(store, run, [makeTask()], []);
  store.updateRun(run.id, {
    usage: { ...approved.usage, modelCalls: 1 },
  });
  let calls = 0;
  const executor = makeExecutor(store, workspace, async () => {
    calls += 1;
    return { text: 'ok' };
  });
  await executor.execute(run.id);
  assert.equal(calls, 0);
  assert.equal(store.getRun(run.id).status, 'blocked');
  assert.equal(store.getRun(run.id).stopReason.code, 'budget_model_calls');
});

test('a failed task blocks completion even if acceptance would pass', async () => {
  const dir = tempDir('cortex-exec-failed-task-');
  const workspace = tempDir('cortex-workspace-');
  fs.mkdirSync(path.join(workspace, 'out'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'out', 'result.txt'), 'ok', 'utf8');
  const store = createRunStore(dir);
  const run = makeRun(store, { workspacePath: workspace });
  approvePlan(store, run, [makeTask({ status: 'failed', attempts: 2 })], [
    { id: 'crit-1', description: '结果文件存在', type: 'file_exists', path: 'out/result.txt' },
  ]);
  let calls = 0;
  const executor = makeExecutor(store, workspace, async () => {
    calls += 1;
    return { text: '不应执行' };
  });
  await executor.execute(run.id);
  const done = store.getRun(run.id);
  assert.equal(calls, 0);
  assert.equal(done.status, 'blocked');
  assert.equal(done.stopReason.code, 'step_failed');
  assert.equal(done.verification, null);
});

test('verification still runs when the last model call exhausts the budget', async () => {
  const dir = tempDir('cortex-exec-budget-last-');
  const workspace = tempDir('cortex-workspace-');
  const store = createRunStore(dir);
  const run = makeRun(store, {
    workspacePath: workspace,
    budget: { maxModelCalls: 1 },
  });
  approvePlan(store, run, [makeTask()], [
    { id: 'crit-1', description: '结果文件存在', type: 'file_exists', path: 'out/result.txt' },
  ]);
  const executor = makeExecutor(store, workspace, async () => {
    fs.mkdirSync(path.join(workspace, 'out'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'out', 'result.txt'), 'ok', 'utf8');
    return { text: '完成' };
  });
  await executor.execute(run.id);
  const done = store.getRun(run.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.verification.status, 'passed');
  assert.equal(done.usage.modelCalls, 1);
});

test('recovery fixes a paused run with a stale running task', () => {
  const dir = tempDir('cortex-recover-paused-');
  const store = createRunStore(dir);
  const run = makeRun(store);
  approvePlan(store, run, [makeTask({ status: 'running', attempts: 2 })], []);
  store.updateRun(run.id, {
    status: 'paused',
    goal: { ...store.getRun(run.id).goal, status: 'paused' },
  });
  recoverInterruptedRuns(store);
  const recovered = store.getRun(run.id);
  assert.equal(recovered.status, 'paused');
  assert.equal(recovered.plan.tasks[0].status, 'failed');
  assert.equal(recovered.plan.tasks[0].action.effect, 'unknown');
  assert.equal(recovered.plan.tasks[0].attempts, 2);
  assert.equal(recovered.plan.tasks[0].needsRecheck, true);
});

test('manual acceptance enters awaiting_review instead of completing', async () => {
  const dir = tempDir('cortex-exec-manual-');
  const workspace = tempDir('cortex-workspace-');
  const store = createRunStore(dir);
  const run = makeRun(store, { workspacePath: workspace });
  approvePlan(store, run, [makeTask()], [
    { id: 'crit-1', description: '人工确认结果', type: 'manual' },
  ]);
  const executor = makeExecutor(store, workspace, async () => ({ text: '完成' }));
  await executor.execute(run.id);
  const done = store.getRun(run.id);
  assert.equal(done.status, 'awaiting_review');
  assert.equal(done.verification.status, 'manual');
  assert.equal(done.stopReason.code, 'manual_review_required');
});

// ---------------------------------------------------------------------------
// Goal enhancements: completion contract, subgoals, command quality gates
// ---------------------------------------------------------------------------

test('completion contract normalizes, caps and persists on run and goal', () => {
  const dir = tempDir('cortex-contract-');
  const store = createRunStore(dir);
  const long = 'x'.repeat(2500);
  const run = makeRun(store, {
    contract: {
      outcome: '  交付结果  ',
      verification: ['文件存在', '命令通过'],
      constraints: '不得修改工作区外文件',
      boundaries: 42,
      stop_when: '需要用户决定',
      unknown: 'ignored',
    },
  });
  assert.equal(run.contract.outcome, '交付结果');
  assert.equal(run.contract.verification, '文件存在\n命令通过');
  assert.equal(run.contract.constraints, '不得修改工作区外文件');
  assert.equal(run.contract.boundaries, undefined);
  assert.equal(run.contract.unknown, undefined);
  assert.equal(run.contract.stopWhen, '需要用户决定');
  assert.deepEqual(run.goal.contract, run.contract);
  assert.deepEqual(store.getRun(run.id).contract, run.contract);

  const capped = normalizeContract({ outcome: long, verification: ['a', 'b'] });
  assert.equal(capped.outcome.length, 2000);
  assert.equal(normalizeContract(null), null);
  assert.equal(normalizeContract('contract'), null);
  assert.equal(
    normalizeContract({ outcome: 42, boundaries: { nope: true } }),
    null
  );
  assert.equal(
    normalizeContract({ stop_when: 'snake', stopWhen: 'camel' }).stopWhen,
    'camel'
  );

  // No contract means no behavior change.
  const plain = makeRun(store);
  assert.equal(plain.contract, null);
  assert.equal(plain.goal.contract, null);
});

test('renderContractBlock renders field order and is used by the worker prompt', () => {
  const contract = {
    outcome: '交付可运行结果',
    verification: '命令通过',
    constraints: ['不修改工作区外文件', '不降低验收标准'],
    boundaries: '仅工作区',
    stopWhen: '权限不足',
  };
  const block = renderContractBlock(contract);
  assert.match(block, /完成契约（Completion Contract）/);
  const order = [
    'Outcome（结果）',
    'Verification（验证方式）',
    'Constraints（约束）',
    'Boundaries（边界）',
    'Stop when blocked（阻塞条件）',
  ].map((label) => block.indexOf(label));
  assert.ok(order.every((index) => index >= 0));
  for (let index = 1; index < order.length; index += 1) {
    assert.ok(order[index - 1] < order[index]);
  }
  assert.match(block, /不修改工作区外文件；不降低验收标准/);
  assert.match(block, /权限不足/);
  assert.equal(renderContractBlock(null), '');
  assert.equal(renderContractBlock({}), '');

  const prompt = buildTaskPrompt(
    {
      contract,
      goal: { description: '目标', successCriteria: [] },
      plan: { version: 1, summary: '计划' },
      subgoals: [{ id: 'subgoal-1', text: '人工确认结果' }],
    },
    makeTask(),
    [],
    null
  );
  assert.match(prompt, /Outcome（结果）/);
  assert.match(prompt, /\[subgoal-1\] 人工确认结果/);
  assert.match(prompt, /人工验收/);
});

test('subgoals normalize with stable ids, dedupe, cap and append', () => {
  const dir = tempDir('cortex-subgoals-');
  const store = createRunStore(dir);
  const run = makeRun(store, {
    subgoals: ['  第一项  ', '第一项', '', '第二项'],
  });
  assert.deepEqual(
    run.subgoals.map(({ id, text }) => ({ id, text })),
    [
      { id: 'subgoal-1', text: '第一项' },
      { id: 'subgoal-2', text: '第二项' },
    ]
  );
  assert.deepEqual(run.goal.subgoals, run.subgoals);
  assert.deepEqual(normalizeSubgoals(run.subgoals), run.subgoals);

  const appended = store.appendSubgoals(run.id, [
    '第二项',
    '第三项',
    '   ',
    '第三项',
  ]);
  assert.equal(appended.ok, true);
  assert.equal(appended.added.length, 1);
  assert.equal(appended.added[0].id, 'subgoal-3');
  assert.equal(
    appended.skipped.filter((entry) => entry.reason === 'duplicate').length,
    2
  );
  const updated = store.getRun(run.id);
  assert.equal(updated.subgoals.length, 3);
  assert.deepEqual(updated.goal.subgoals, updated.subgoals);

  const invalid = store.appendSubgoals(run.id, 42);
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, 'invalid_input');

  const capRun = makeRun(store, {
    subgoals: Array.from({ length: 19 }, (_, index) => `已有-${index + 1}`),
  });
  const capResult = store.appendSubgoals(capRun.id, [
    '新增-1',
    '新增-2',
    '新增-3',
    '新增-4',
  ]);
  assert.equal(capResult.ok, true);
  assert.equal(capResult.added.length, 1);
  assert.equal(
    capResult.skipped.filter((entry) => entry.reason === 'limit').length,
    3
  );
  assert.equal(store.getRun(capRun.id).subgoals.length, MAX_SUBGOALS);

  const atLimit = store.appendSubgoals(capRun.id, ['再来一个']);
  assert.equal(atLimit.ok, false);
  assert.equal(atLimit.code, 'limit_reached');
});

test('appendSubgoals rejects completed runs and invalidates stale verification', () => {
  const dir = tempDir('cortex-subgoals-plan-');
  const store = createRunStore(dir);
  const run = makeRun(store);
  approvePlan(
    store,
    run,
    [makeTask({ status: 'completed', attempts: 1, output: 'done' })],
    [
      {
        id: 'crit-1',
        description: '结果文件存在',
        type: 'file_exists',
        path: 'out/result.txt',
      },
    ]
  );
  store.updateRun(run.id, {
    status: 'awaiting_review',
    verification: {
      at: new Date().toISOString(),
      status: 'manual',
      checks: [
        {
          id: 'crit-1',
          description: '结果文件存在',
          type: 'file_exists',
          status: 'passed',
        },
      ],
      passed: 1,
      failed: 0,
      manual: 0,
    },
    review: { approved: false, note: '待补充' },
  });

  const appended = store.appendSubgoals(run.id, ['补充人工确认']);
  assert.equal(appended.ok, true);
  const updated = store.getRun(run.id);
  assert.equal(updated.status, 'pending_approval');
  assert.equal(updated.goal.status, 'pending_approval');
  assert.equal(updated.plan.version, 2);
  assert.equal(updated.planHistory.at(-1).version, 2);
  assert.equal(updated.plan.tasks[0].status, 'completed');
  assert.equal(updated.plan.tasks[0].attempts, 1);
  assert.equal(updated.plan.tasks[0].output, 'done');
  assert.equal(updated.approvedPlanVersion, null);
  assert.equal(updated.authorization, null);
  assert.equal(updated.verification, null);
  assert.equal(updated.review, null);
  assert.equal(updated.stopReason.code, 'subgoals_added');
  assert.equal(updated.subgoals.length, 1);
  assert.equal(updated.subgoals[0].id, 'subgoal-1');

  store.updateRun(run.id, { status: 'completed' });
  const rejected = store.appendSubgoals(run.id, ['太晚的子目标']);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'run_completed');
  assert.equal(store.getRun(run.id).subgoals.length, 1);
});

test('subgoals are manual acceptance criteria requiring an explicit note', async () => {
  const workspace = tempDir('cortex-subgoal-review-');
  const run = withRunAuthorization(
    {
      goal: { successCriteria: [] },
      subgoals: [{ id: 'subgoal-1', text: '人工确认结果' }],
    },
    workspace,
    { acceptance: [] }
  );
  const verification = await verifyRun(run, { workspacePath: workspace });
  assert.equal(verification.status, 'manual');
  assert.equal(verification.checks.length, 1);
  assert.equal(verification.checks[0].id, 'subgoal-1');
  assert.equal(verification.checks[0].type, 'subgoal');
  assert.equal(verification.checks[0].status, 'manual');

  // Approval without a real note must not mutate or auto-pass.
  assert.equal(applyManualReview({ verification }, { approved: true }), null);
  assert.equal(
    applyManualReview({ verification }, { approved: true, note: '   ' }),
    null
  );
  const approved = applyManualReview(
    { verification },
    { approved: true, note: '已核对' }
  );
  assert.equal(approved.status, 'passed');
  assert.equal(approved.verification.checks[0].status, 'passed');

  const rejected = applyManualReview(
    { verification },
    { approved: false, note: '不满足' }
  );
  assert.equal(rejected.status, 'failed');
  assert.equal(rejected.verification.checks[0].status, 'failed');
});

test('executor keeps subgoal runs awaiting review until a noted review', async () => {
  const dir = tempDir('cortex-exec-subgoal-');
  const workspace = tempDir('cortex-workspace-');
  const store = createRunStore(dir);
  const run = makeRun(store, {
    workspacePath: workspace,
    subgoals: ['人工确认结果'],
  });
  approvePlan(store, run, [makeTask()], []);
  const executor = makeExecutor(store, workspace, async () => ({ text: '完成' }));
  await executor.execute(run.id);

  const awaiting = store.getRun(run.id);
  assert.equal(awaiting.status, 'awaiting_review');
  assert.equal(awaiting.verification.status, 'manual');
  assert.equal(awaiting.verification.checks[0].type, 'subgoal');
  assert.equal(applyManualReview(awaiting, { approved: true }), null);

  const approved = applyManualReview(awaiting, {
    approved: true,
    note: '人工确认通过',
  });
  assert.equal(approved.status, 'passed');
});

test('command criteria normalize timeout, retries and retry delay', () => {
  const [defaults] = normalizeCriteria([
    { description: '命令', type: 'command', command: 'true' },
  ]);
  assert.deepEqual(
    {
      timeoutMs: defaults.timeoutMs,
      retries: defaults.retries,
      retryDelayMs: defaults.retryDelayMs,
    },
    { timeoutMs: 120000, retries: 0, retryDelayMs: 500 }
  );

  const [capped] = normalizeCriteria([
    {
      description: '命令',
      type: 'command',
      command: 'true',
      timeoutMs: 9999999,
      retries: 99,
      retryDelayMs: 999999,
    },
  ]);
  assert.equal(capped.timeoutMs, 600000);
  assert.equal(capped.retries, 3);
  assert.equal(capped.retryDelayMs, 5000);

  const [low] = normalizeCriteria([
    {
      description: '命令',
      type: 'command',
      command: 'true',
      timeoutMs: -1,
      retries: -5,
      retryDelayMs: -5,
    },
  ]);
  assert.equal(low.timeoutMs, 1);
  assert.equal(low.retries, 0);
  assert.equal(low.retryDelayMs, 0);

  const [file] = normalizeCriteria([
    { description: '文件', type: 'file_exists', path: 'a', retries: 2 },
  ]);
  assert.equal(file.retries, undefined);
});

test('verifyRun retries failed commands but never a passing one', async () => {
  const workspace = tempDir('cortex-command-retry-');
  fs.mkdirSync(path.join(workspace, 'out'), { recursive: true });

  const retrying = await verifyRun(
    withRunAuthorization(
      {
        goal: {
          successCriteria: [
            {
              id: 'cmd-1',
              description: '首次失败第二次通过',
              type: 'command',
              command:
                'if [ -f out/marker ]; then exit 0; else touch out/marker; exit 1; fi',
              retries: 2,
              retryDelayMs: 10,
              timeoutMs: 5000,
            },
          ],
        },
      },
      workspace
    ),
    { workspacePath: workspace, ...commandFixture(workspace) }
  );
  if (process.platform !== 'darwin') {
    assert.equal(retrying.checks[0].code, 'SANDBOX_UNAVAILABLE');
    assert.equal(fs.existsSync(path.join(workspace, 'out', 'marker')), false);
    return;
  }
  // The marker command writes, so a failed first attempt cannot be replayed.
  assert.equal(retrying.status, 'failed');
  assert.equal(retrying.checks[0].attempts, 1);
  assert.equal(retrying.checks[0].exitCode, 1);
  assert.ok(Number.isFinite(retrying.checks[0].durationMs));
  assert.match(retrying.checks[0].evidence, /attempts=1/);

  const exhausted = await verifyRun(
    withRunAuthorization(
      {
        goal: {
          successCriteria: [
            {
              id: 'cmd-2',
              description: '重试耗尽',
              type: 'command',
              command: 'exit 7',
              expectedExitCode: 0,
              retries: 1,
              retryDelayMs: 5,
              timeoutMs: 5000,
            },
          ],
        },
      },
      workspace
    ),
    { workspacePath: workspace, ...commandFixture(workspace), isReadOnlyCommand: (command) => command === 'exit 7' }
  );
  assert.equal(exhausted.status, 'failed');
  assert.equal(exhausted.checks[0].attempts, 2);
  assert.equal(exhausted.checks[0].exitCode, 7);

  const passing = await verifyRun(
    withRunAuthorization(
      {
        goal: {
          successCriteria: [
            {
              id: 'cmd-3',
              description: '一次通过不重试',
              type: 'command',
              command: 'exit 0',
              retries: 3,
              retryDelayMs: 5000,
              timeoutMs: 5000,
            },
          ],
        },
      },
      workspace
    ),
    { workspacePath: workspace, ...commandFixture(workspace) }
  );
  assert.equal(passing.status, 'passed');
  assert.equal(passing.checks[0].attempts, 1);

  const expectedNonZero = await verifyRun(
    withRunAuthorization(
      {
        goal: {
          successCriteria: [
            {
              id: 'cmd-4',
              description: '预期非零退出码',
              type: 'command',
              command: 'exit 5',
              expectedExitCode: 5,
              retries: 3,
              retryDelayMs: 5000,
              timeoutMs: 5000,
            },
          ],
        },
      },
      workspace
    ),
    { workspacePath: workspace, ...commandFixture(workspace) }
  );
  assert.equal(expectedNonZero.status, 'passed');
  assert.equal(expectedNonZero.checks[0].attempts, 1);
});

test('verifyRun retries timed-out commands and reports timeout evidence', async () => {
  const workspace = tempDir('cortex-command-timeout-');
  const verification = await verifyRun(
    withRunAuthorization(
      {
        goal: {
          successCriteria: [
            {
              id: 'cmd-timeout',
              description: '命令超时',
              type: 'command',
              command: 'sleep 5',
              timeoutMs: 200,
              retries: 1,
              retryDelayMs: 10,
            },
          ],
        },
      },
      workspace
    ),
    { workspacePath: workspace, ...commandFixture(workspace), isReadOnlyCommand: (command) => command === 'sleep 5' }
  );
  if (process.platform !== 'darwin') {
    assert.equal(verification.checks[0].code, 'SANDBOX_UNAVAILABLE');
    return;
  }
  assert.equal(verification.status, 'failed');
  const check = verification.checks[0];
  assert.equal(check.timedOut, true);
  assert.equal(check.attempts, 2);
  assert.match(check.evidence, /exit=timeout/);
});

test('verifyRun aborts a command without retrying', async () => {
  const workspace = tempDir('cortex-command-abort-');
  let stop = false;
  const timer = setTimeout(() => {
    stop = true;
  }, 200);
  const startedAt = Date.now();
  try {
    const verification = await verifyRun(
      withRunAuthorization(
        {
          goal: {
            successCriteria: [
              {
                id: 'cmd-abort',
                description: '中止命令',
                type: 'command',
                command: 'sleep 5',
                timeoutMs: 10000,
                retries: 3,
                retryDelayMs: 5000,
              },
            ],
          },
        },
        workspace
      ),
      {
        workspacePath: workspace, ...commandFixture(workspace),
        shouldStop: () => stop,
      }
    );
    if (process.platform !== 'darwin') {
      assert.equal(verification.checks[0].code, 'SANDBOX_UNAVAILABLE');
    } else {
    assert.equal(verification.status, 'failed');
    assert.equal(verification.checks[0].aborted, true);
    assert.equal(verification.checks[0].attempts, 1);
    assert.ok(Date.now() - startedAt < 4000);
    }
  } finally {
    clearTimeout(timer);
  }

  // A pause/cancel already requested before verification starts is checked
  // before policy evaluation and before any spawn.
  const preStopWorkspace = tempDir('cortex-command-prestop-');
  const preStopMarker = path.join(preStopWorkspace, 'prestop.marker');
  const preStopped = await verifyRun(
    withRunAuthorization(
      {
        goal: {
          successCriteria: [
            {
              id: 'cmd-prestop',
              description: '暂停后不得执行',
              type: 'command',
              command: 'printf invoked > prestop.marker',
            },
          ],
        },
      },
      preStopWorkspace
    ),
    { workspacePath: preStopWorkspace, shouldStop: () => true }
  );
  assert.equal(preStopped.status, 'failed');
  assert.equal(preStopped.checks[0].aborted, true);
  assert.equal(preStopped.checks[0].attempts, 0);
  assert.equal(fs.existsSync(preStopMarker), false, 'no command may spawn after pause');
});

test('appendSubgoals preserves running state and parks verifying runs', () => {
  const dir = tempDir('cortex-subgoals-active-');
  const store = createRunStore(dir);
  const run = makeRun(store);
  approvePlan(store, run, [makeTask()], []);

  const running = store.appendSubgoals(run.id, ['运行中追加']);
  assert.equal(running.ok, true);
  let updated = store.getRun(run.id);
  assert.equal(updated.status, 'running');
  assert.equal(updated.goal.status, 'running');
  assert.equal(updated.plan.version, 2);
  assert.equal(updated.approvedPlanVersion, null);
  assert.equal(updated.plan.tasks[0].status, 'pending');

  store.updateRun(run.id, {
    status: 'verifying',
    goal: { ...updated.goal, status: 'verifying' },
    verification: {
      at: new Date().toISOString(),
      status: 'failed',
      checks: [],
      passed: 0,
      failed: 0,
      manual: 0,
    },
  });
  const verifying = store.appendSubgoals(run.id, ['验收中追加']);
  assert.equal(verifying.ok, true);
  updated = store.getRun(run.id);
  assert.equal(updated.status, 'pending_approval');
  assert.equal(updated.goal.status, 'pending_approval');
  assert.equal(updated.plan.version, 3);
  assert.equal(updated.verification, null);
  assert.equal(updated.stopReason.code, 'subgoals_added');
});
