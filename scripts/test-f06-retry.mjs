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

// Synthetic host authorization for command-criterion fixtures. Production Core
// derives this scope from the task, not from criteria or model output.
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

import http from 'node:http';

test('lost receipt blocks replay across restart and explicit versioned reconciliation', async () => {
  const dir = tempDir('cortex-f06-');
  const workspace = tempDir('cortex-f06-workspace-');
  const store = createRunStore(dir);
  const run = makeRun(store, { workspacePath: workspace });
  approvePlan(store, run, [makeTask({ maxRetries: 3 })], []);
  let writes = 0;
  const service = http.createServer((req, res) => { writes++; res.destroy(); });
  await new Promise((resolve) => service.listen(0, '127.0.0.1', resolve));
  try {
    const executor = makeExecutor(store, workspace, async () => {
      try { await fetch(`http://127.0.0.1:${service.address().port}/`, { method: 'POST' }); }
      catch { return { error: 'receipt lost' }; }
      throw new Error('expected dropped response');
    });
    await executor.execute(run.id);
    let saved = store.getRun(run.id);
    assert.equal(writes, 1);
    assert.equal(saved.status, 'blocked');
    assert.equal(saved.plan.tasks[0].action.effect, 'unknown');
    assert.throws(() => mergePlanTasks(saved.plan.tasks, [{ id: 'task-1', title: 'edited' }], ''), /待核对/);
    store.updateRun(run.id, { status: 'running' });
    recoverInterruptedRuns(store);
    store.updateRun(run.id, { status: 'running' });
    await executor.execute(run.id);
    saved = store.getRun(run.id);
    assert.equal(writes, 1);
    const task = saved.plan.tasks[0];
    const input = { taskId: task.id, actionId: task.action.id, attempt: task.action.attempt,
      planVersion: saved.plan.version, goalVersion: saved.goal.version || 1, resolution: 'not_applied' };
    assert.equal(store.resolveUnknownEffect(run.id, { ...input, attempt: input.attempt + 1 }), null);
    assert.equal(store.resolveUnknownEffect(run.id, { ...input, planVersion: input.planVersion + 1 }), null);
    assert.equal(store.resolveUnknownEffect(run.id, { ...input, resolution: 'uncertain' }).plan.tasks[0].action.effect, 'unknown');
    assert.equal(store.resolveUnknownEffect(run.id, input).plan.tasks[0].status, 'pending');
    assert.equal(store.resolveUnknownEffect(run.id, input), null);
  } finally { await new Promise((resolve) => service.close(resolve)); }
});

test('host proof of not dispatched and read only retains bounded retries', async () => {
  for (const kind of ['not_dispatched', 'read_only']) {
    const dir = tempDir('cortex-f06-safe-');
    const workspace = tempDir('cortex-f06-workspace-');
    const store = createRunStore(dir);
    const run = makeRun(store, { workspacePath: workspace });
    approvePlan(store, run, [makeTask({ maxRetries: 1 })], []);
    let calls = 0;
    const executor = makeExecutor(store, workspace, async () => {
      calls++;
      return { error: 'safe failure', effectEvidence: { kind } };
    });
    await executor.execute(run.id);
    assert.equal(calls, 2);
    assert.equal(store.getRun(run.id).plan.tasks[0].action.effect, kind);
  }
});

test('pause and restart preserve unresolved attempts; cancelled records retain uncertainty', async () => {
  for (const reason of ['paused', 'cancelled']) {
    const dir = tempDir('cortex-f06-stop-');
    const workspace = tempDir('cortex-f06-workspace-');
    const store = createRunStore(dir);
    const run = makeRun(store, { workspacePath: workspace });
    approvePlan(store, run, [makeTask()], []);
    let started, finish;
    const ready = new Promise((resolve) => { started = resolve; });
    const executor = makeExecutor(store, workspace, () => { started(); return new Promise((resolve) => { finish = resolve; }); });
    const execution = executor.execute(run.id);
    await ready;
    executor.requestStop(run.id, reason);
    finish({ text: 'late success' });
    await execution;
    const task = store.getRun(run.id).plan.tasks[0];
    assert.equal(task.action.effect, 'unknown');
    assert.equal(task.attempts, 1);
    assert.equal(task.status, reason === 'cancelled' ? 'cancelled' : 'failed');
  }
});


test('verification write then timeout is not retried; certified read-only keeps retry budget', async () => {
  const workspace = tempDir('cortex-f06-verifier-');
  const criterion = { id: 'cmd', description: 'command', type: 'command',
    command: "echo write >> writes; sleep 3", retries: 2, retryDelayMs: 5, timeoutMs: 1000, readOnly: true };
  const run = withRunAuthorization({ goal: { successCriteria: [criterion] } }, workspace);
  const result = await verifyRun(run, { workspacePath: workspace, ...commandFixture(workspace) });
  if (process.platform !== 'darwin') {
    assert.equal(result.checks[0].code, 'SANDBOX_UNAVAILABLE');
    assert.equal(fs.existsSync(path.join(workspace, 'writes')), false);
    return;
  }
  assert.equal(result.status, 'failed');
  assert.equal(result.checks[0].attempts, 1);
  assert.equal(fs.readFileSync(path.join(workspace, 'writes'), 'utf8'), 'write\n');
  const safe = withRunAuthorization({ goal: { successCriteria: [{ ...criterion, command: 'exit 7' }] } }, workspace);
  const safeResult = await verifyRun(safe, { workspacePath: workspace, ...commandFixture(workspace), isReadOnlyCommand: (command) => command === 'exit 7' });
  assert.equal(safeResult.checks[0].attempts, 3);
});


test('verification command unknown persists across restart and reconciles to manual review', async () => {
  const dir = tempDir('cortex-f06-verifier-store-');
  const workspace = tempDir('cortex-f06-verifier-workspace-');
  const store = createRunStore(dir);
  const run = makeRun(store, { workspacePath: workspace });
  const criterion = { id: 'cmd', description: '验收', type: 'command', command: 'echo write >> writes; sleep 3', retries: 2, timeoutMs: 1000 };
  approvePlan(store, run, [], [criterion]);
  const executor = createRunExecutor({ store, defaultWorkspacePath: workspace,
    runTask: async () => ({ text: 'unused' }),
    verify: (record, context) => verifyRun(record, { workspacePath: workspace, ...commandFixture(workspace),
      shouldStop: () => !!context.control.stopReason, beforeCommand: context.beforeCommand,
      onCommandResult: context.onCommandResult }) });
  await executor.execute(run.id);
  let saved = store.getRun(run.id);
  assert.equal(saved.status, 'blocked');
  if (process.platform !== 'darwin') {
    assert.equal(saved.verification.checks[0].code, 'SANDBOX_UNAVAILABLE');
    assert.equal((saved.verificationActions || []).length, 0);
    return;
  }
  assert.equal(saved.verificationActions[0].effect, 'unknown');
  store.updateRun(run.id, { status: 'verifying' });
  recoverInterruptedRuns(store);
  store.updateRun(run.id, { status: 'running' });
  await executor.execute(run.id);
  assert.equal(fs.readFileSync(path.join(workspace, 'writes'), 'utf8'), 'write\n');
  saved = store.getRun(run.id);
  const action = saved.verificationActions[0];
  const input = { criterionId: action.criterionId, actionId: action.id, attempt: action.attempt,
    planVersion: saved.plan.version, goalVersion: saved.goal.version || 1, resolution: 'completed' };
  assert.equal(store.resolveUnknownEffect(run.id, { ...input, attempt: 99 }), null);
  assert.equal(store.resolveUnknownEffect(run.id, input).verificationActions[0].check.status, 'manual');
  store.updateRun(run.id, { status: 'running' });
  await executor.execute(run.id);
  assert.equal(store.getRun(run.id).status, 'awaiting_review');
  assert.equal(fs.readFileSync(path.join(workspace, 'writes'), 'utf8'), 'write\n');
});
