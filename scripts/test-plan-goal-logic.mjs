import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  createRunRecord,
  createRunStore,
  recoverInterruptedRuns,
} from '../server/run-store.mjs';
import { createRunExecutor } from '../server/run-executor.mjs';
import { criteriaFingerprint, canonicalWorkspacePath } from '../server/run-verifier.mjs';

const CORE_SRC = fs.readFileSync(
  path.resolve(import.meta.dirname, '..', 'server', 'cortex-core.mjs'),
  'utf8',
);

function loadApprovalExtensionFromCore() {
  const startMarker = 'const APPROVAL_EXT_SOURCE = `';
  const start = CORE_SRC.indexOf(startMarker);
  assert.ok(start > 0, 'APPROVAL_EXT_SOURCE present in cortex-core.mjs');
  const bodyStart = start + startMarker.length;
  const end = CORE_SRC.indexOf('`;\n\nfunction ensureApprovalExtension', bodyStart);
  assert.ok(end > bodyStart, 'APPROVAL_EXT_SOURCE closing backtick located');
  const raw = CORE_SRC.slice(bodyStart, end).replace(/\\\\/g, '\\');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-plan-ext-'));
  const extPath = path.join(tmpDir, 'cortex-approval.mjs');
  fs.writeFileSync(extPath, raw, 'utf8');
  return { tmpDir, extPath };
}

function makeAuthorizedRun(store, wsDir, overrides = {}) {
  const canonicalWs = canonicalWorkspacePath(wsDir);
  const plan = overrides.plan || {
    id: 'plan-1',
    version: 1,
    summary: '分步实施方案',
    scope: '仅修改 server/ 与 tests/',
    findings: ['现有执行器已有单跑互斥锁'],
    assumptions: ['本地文件系统可写'],
    tradeoffs: ['保留最小改动，不引入外部队列'],
    openQuestions: [],
    acceptance: overrides.acceptance || [
      { id: 'c1', description: '产物文件存在', type: 'file_exists', path: 'out.txt' },
    ],
    tasks: overrides.tasks || [
      { id: 't1', title: '步骤一：准备数据', description: '生成中间数据', status: 'pending', dependsOn: [] },
      { id: 't2', title: '步骤二：写入产物', description: '写入 out.txt', status: 'pending', dependsOn: ['t1'] },
    ],
  };
  const base = createRunRecord({
    mode: 'goal',
    prompt: '完成多步骤目标',
    sessionId: 'sess-goal',
    profileId: 'default',
    workspacePath: canonicalWs,
    successCriteria: plan.acceptance,
    budget: overrides.budget,
  });
  const seeded = {
    ...base,
    status: overrides.status || 'running',
    plan,
    approvedPlanVersion: plan.version,
    goal: { ...base.goal, version: 1, status: overrides.status || 'running' },
  };
  const criteriaHash = criteriaFingerprint(seeded);
  seeded.authorization = {
    approvedAt: new Date().toISOString(),
    planVersion: plan.version,
    approvedBy: 'user',
    permissionMode: overrides.permissionMode || 'full',
    criteriaHash,
    workspacePath: canonicalWs,
  };
  return store.createRun(seeded);
}

test('Scenario 1: Plan mode allows read-only tools and hard-blocks mutating/MCP/subagent tools at execution layer', async () => {
  const { tmpDir, extPath } = loadApprovalExtensionFromCore();
  const flagFile = path.join(tmpDir, 'plan.flag');
  fs.writeFileSync(flagFile, '1', 'utf8');

  const prevEnv = {
    CORTEX_BRIDGE: process.env.CORTEX_BRIDGE,
    CORTEX_SUBAGENT: process.env.CORTEX_SUBAGENT,
    CORTEX_RUN_APPROVED: process.env.CORTEX_RUN_APPROVED,
    CORTEX_RUN_APPROVAL_MODE: process.env.CORTEX_RUN_APPROVAL_MODE,
    CORTEX_UNATTENDED: process.env.CORTEX_UNATTENDED,
    CORTEX_PLAN_MODE_FILE: process.env.CORTEX_PLAN_MODE_FILE,
  };
  try {
    process.env.CORTEX_BRIDGE = '1';
    process.env.CORTEX_SUBAGENT = '1'; // Even a subagent MUST NOT bypass Plan mode!
    process.env.CORTEX_RUN_APPROVED = '1';
    process.env.CORTEX_RUN_APPROVAL_MODE = 'full';
    process.env.CORTEX_UNATTENDED = '1';
    process.env.CORTEX_PLAN_MODE_FILE = flagFile;

    const mod = await import(`${pathToFileURL(extPath).href}?t=${Date.now()}`);
    let toolCallHandler = null;
    mod.default({
      on(eventName, fn) {
        if (eventName === 'tool_call') toolCallHandler = fn;
      },
    });
    assert.ok(toolCallHandler, 'tool_call hook registered even when CORTEX_SUBAGENT=1');

    // Read-only investigation tools pass
    for (const toolName of ['read', 'grep', 'glob', 'session_search', 'workbench_git_diff']) {
      const res = await toolCallHandler({ toolName, input: {} }, {});
      assert.equal(res, undefined, `read-only tool ${toolName} should be allowed in Plan mode`);
    }

    // An ambient legacy approved flag cannot supply task-scoped authority.
    delete process.env.CORTEX_RUN_APPROVAL_MODE;
    assert.equal((await toolCallHandler({ toolName: 'read', input: {} }, {}))?.block, true);
    process.env.CORTEX_RUN_APPROVAL_MODE = 'full';

    // Mutating, shell, MCP, delegate, and unknown tools are hard-blocked
    for (const toolName of ['write', 'edit', 'bash', 'delegate_agent', 'mcp__github__create_issue', 'unknown_tool']) {
      const res = await toolCallHandler({ toolName, input: { command: 'ls' } }, {});
      assert.equal(res?.block, true, `tool ${toolName} MUST be blocked in Plan mode even under subagent+approved`);
    }
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Scenario 2 & 3: Multi-step Goal continues across steps, carries Plan context, blocks on failed acceptance, completes on pass', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-goal-s23-'));
  try {
    const store = createRunStore(tmpDir);
    const run = makeAuthorizedRun(store, tmpDir, {
      budget: { maxCorrectionCycles: 0 },
    });
    const executed = [];
    const promptsSeen = [];

    // First pass: acceptance fails -> must NOT be marked completed
    const executorFail = createRunExecutor({
      store,
      defaultWorkspacePath: tmpDir,
      runTask: async (prompt, { task }) => {
        executed.push(task.id);
        promptsSeen.push(prompt);
        return { text: `阶段汇报：${task.title} 完成` };
      },
      verify: async () => ({
        at: new Date().toISOString(),
        status: 'failed',
        checks: [{ id: 'c1', description: '产物文件存在', type: 'file_exists', status: 'failed', actual: 'missing' }],
        passed: 0,
        failed: 1,
        manual: 0,
      }),
    });

    await executorFail.execute(run.id);
    assert.deepEqual(executed, ['t1', 't2']);
    assert.ok(promptsSeen[0].includes('实施范围与约束：仅修改 server/ 与 tests/'));
    assert.ok(promptsSeen[0].includes('现有执行器已有单跑互斥锁'));
    assert.ok(promptsSeen[0].includes('保留最小改动，不引入外部队列'));

    const afterFail = store.getRun(run.id);
    assert.equal(afterFail.status, 'blocked', 'failed acceptance must never mark Goal completed');
    assert.equal(afterFail.lastCheckpoint?.taskId, 't2');
    assert.equal(afterFail.lastCheckpoint?.completedCount, 2);

    // Second pass: re-enter running and pass verification -> saves evidence and completes
    store.updateRun(run.id, { status: 'running', goal: { ...afterFail.goal, status: 'running' } });
    const executorPass = createRunExecutor({
      store,
      defaultWorkspacePath: tmpDir,
      runTask: async () => ({ text: 'should not re-run completed steps' }),
      verify: async () => ({
        at: new Date().toISOString(),
        status: 'passed',
        checks: [{ id: 'c1', description: '产物文件存在', type: 'file_exists', status: 'passed', actual: 'exists' }],
        passed: 1,
        failed: 0,
        manual: 0,
      }),
    });
    await executorPass.execute(run.id);
    const afterPass = store.getRun(run.id);
    assert.equal(afterPass.status, 'completed');
    assert.equal(afterPass.verification?.passed, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Scenario 4, 5 & 6: Pause/resume from checkpoint, duplicate execution lock, and restart recovery', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-goal-s456-'));
  try {
    const store = createRunStore(tmpDir);
    const run = makeAuthorizedRun(store, tmpDir, {
      budget: { maxCorrectionCycles: 0 },
    });
    const stepRuns = [];

    let releaseT2;
    const t2Started = new Promise((resolve) => {
      releaseT2 = resolve;
    });
    let resolveT2Work;
    const t2Work = new Promise((resolve) => {
      resolveT2Work = resolve;
    });

    const executor = createRunExecutor({
      store,
      defaultWorkspacePath: tmpDir,
      runTask: async (_prompt, { task }) => {
        stepRuns.push(task.id);
        if (task.id === 't1') return { text: 't1 done' };
        releaseT2();
        return await t2Work;
      },
      verify: async () => ({
        at: new Date().toISOString(),
        status: 'passed',
        checks: [{ id: 'c1', description: 'ok', type: 'file_exists', status: 'passed' }],
        passed: 1,
        failed: 0,
        manual: 0,
      }),
    });

    // Scenario 5: concurrent execute(run.id) returns false and does not duplicate work
    const p1 = executor.execute(run.id);
    const duplicateStarted = await executor.execute(run.id);
    assert.equal(duplicateStarted, false, 'duplicate execute must be rejected');

    await t2Started;
    // Scenario 4: pause while t2 is in flight
    executor.requestStop(run.id, 'paused');
    resolveT2Work({ cancelled: true });
    await p1;

    const paused = store.getRun(run.id);
    assert.equal(paused.status, 'paused');
    assert.equal(paused.plan.tasks[0].status, 'completed');
    assert.equal(paused.plan.tasks[1].status, 'failed');
    assert.equal(paused.plan.tasks[1].action.effect, 'unknown');
    assert.equal(paused.plan.tasks[1].needsRecheck, true);

    // Scenario 6: simulate crash/restart with an in-flight step
    store.updateRun(run.id, {
      status: 'running',
      plan: {
        ...paused.plan,
        tasks: paused.plan.tasks.map((t) => (t.id === 't2' ? { ...t, status: 'running' } : t)),
      },
    });
    const freshStore = createRunStore(tmpDir);
    recoverInterruptedRuns(freshStore);
    const recovered = freshStore.getRun(run.id);
    assert.equal(recovered.status, 'paused');
    assert.equal(recovered.plan.tasks[0].status, 'completed');
    assert.equal(recovered.plan.tasks[1].status, 'failed');
    assert.equal(recovered.plan.tasks[1].action.effect, 'unknown');
    assert.equal(recovered.plan.tasks[1].needsRecheck, true);

    // The paused t2 fake only returned an in-memory cancellation and wrote no
    // artifact. A blind resume stays blocked until this fact is reconciled.
    assert.equal(fs.existsSync(path.join(tmpDir, 'out.txt')), false);
    freshStore.updateRun(run.id, { status: 'running', goal: { ...recovered.goal, status: 'running' } });
    const blockedExec = createRunExecutor({ store: freshStore, defaultWorkspacePath: tmpDir,
      runTask: async () => { throw new Error('must not dispatch'); }, verify: async () => ({ status: 'passed', checks: [] }) });
    await blockedExec.execute(run.id);
    const held = freshStore.getRun(run.id), task = held.plan.tasks[1];
    assert.equal(held.stopReason.code, 'effect_unknown');
    assert.ok(freshStore.resolveUnknownEffect(run.id, { taskId: task.id, actionId: task.action.id,
      attempt: task.action.attempt, planVersion: held.plan.version, goalVersion: held.goal.version || 1, resolution: 'not_applied' }));
    // Resume after restart: t1 MUST NOT re-run; only t2 runs from checkpoint
    freshStore.updateRun(run.id, { status: 'running', goal: { ...recovered.goal, status: 'running' } });
    const resumedSteps = [];
    const resumedExec = createRunExecutor({
      store: freshStore,
      defaultWorkspacePath: tmpDir,
      runTask: async (prompt, { task }) => {
        resumedSteps.push({ id: task.id, hasRecheckNotice: prompt.includes('可能已经产生部分副作用') });
        return { text: 't2 finished cleanly' };
      },
      verify: async () => ({
        at: new Date().toISOString(),
        status: 'passed',
        checks: [{ id: 'c1', description: 'ok', type: 'file_exists', status: 'passed' }],
        passed: 1,
        failed: 0,
        manual: 0,
      }),
    });
    await resumedExec.execute(run.id);
    assert.deepEqual(resumedSteps, [{ id: 't2', hasRecheckNotice: false }]);
    assert.equal(freshStore.getRun(run.id).status, 'completed');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Scenario 7: Late task result or late verifier result after Goal/Plan version edit cannot clobber v2', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-goal-s7-'));
  try {
    const store = createRunStore(tmpDir);
    const run = makeAuthorizedRun(store, tmpDir, {
      tasks: [{ id: 't1', title: '旧版步骤', status: 'pending', dependsOn: [] }],
    });

    const executor = createRunExecutor({
      store,
      defaultWorkspacePath: tmpDir,
      runTask: async () => {
        // Simulate concurrent Goal/Plan modification (v1 -> v2) while t1 was in flight
        const cur = store.getRun(run.id);
        store.updateRun(run.id, {
          plan: {
            ...cur.plan,
            version: 2,
            tasks: [{ id: 't-new', title: '新版步骤', status: 'pending', dependsOn: [] }],
          },
          goal: { ...cur.goal, version: 2, description: '已修改的新目标' },
          approvedPlanVersion: null,
        });
        return { text: 'stale v1 result' };
      },
      verify: async () => ({
        at: new Date().toISOString(),
        status: 'passed',
        checks: [{ id: 'c1', description: 'ok', type: 'file_exists', status: 'passed' }],
        passed: 1,
        failed: 0,
        manual: 0,
      }),
    });

    await executor.execute(run.id);
    const after = store.getRun(run.id);
    assert.equal(after.status, 'pending_approval', 'must require re-approval instead of completing v2');
    assert.equal(after.plan.version, 2);
    assert.equal(after.plan.tasks[0].id, 't-new', 'stale v1 task result must NOT clobber v2 tasks');
    assert.equal(after.goal.version, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Scenario 8 & 9: Budget/no-progress stops execution and ask mode refuses headless permission escalation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-goal-s89-'));
  try {
    const store = createRunStore(tmpDir);

    // Scenario 8: maxNoProgressMs (sanitized min 60_000ms) triggers clean no_progress stop without dispatching
    let fakeNow = 120_000;
    const runNoProg = makeAuthorizedRun(store, tmpDir, {
      budget: { maxModelCalls: 10, maxNoProgressMs: 60_000, maxConsecutiveFailures: 5 },
    });
    store.updateRun(runNoProg.id, {
      usage: { startedAt: new Date(1000).toISOString(), lastProgressAt: new Date(1000).toISOString(), modelCalls: 1 },
    });
    const execNoProg = createRunExecutor({
      store,
      defaultWorkspacePath: tmpDir,
      now: () => fakeNow,
      runTask: async () => {
        throw new Error('should not dispatch past maxNoProgressMs');
      },
      verify: async () => ({ status: 'passed', checks: [] }),
    });
    await execNoProg.execute(runNoProg.id);
    const stoppedNoProg = store.getRun(runNoProg.id);
    assert.equal(stoppedNoProg.status, 'blocked');
    assert.equal(stoppedNoProg.stopReason?.code, 'no_progress');

    // Scenario 8b: consecutiveFailures >= maxConsecutiveFailures also stops cleanly before dispatch
    const runConsec = makeAuthorizedRun(store, tmpDir, {
      budget: { maxModelCalls: 10, maxNoProgressMs: 60_000, maxConsecutiveFailures: 2 },
    });
    store.updateRun(runConsec.id, {
      usage: { startedAt: new Date(1000).toISOString(), lastProgressAt: new Date(1000).toISOString(), modelCalls: 2, consecutiveFailures: 2 },
    });
    const execConsec = createRunExecutor({
      store,
      defaultWorkspacePath: tmpDir,
      now: () => 2000,
      runTask: async () => {
        throw new Error('should not dispatch past maxConsecutiveFailures');
      },
      verify: async () => ({ status: 'passed', checks: [] }),
    });
    await execConsec.execute(runConsec.id);
    const stoppedConsec = store.getRun(runConsec.id);
    assert.equal(stoppedConsec.status, 'blocked');
    assert.equal(stoppedConsec.stopReason?.code, 'no_progress');

    // Scenario 9: ask mode refuses headless execution and clears authorization (never expands privileges)
    const runAsk = makeAuthorizedRun(store, tmpDir, { permissionMode: 'ask' });
    let dispatched = false;
    const execAsk = createRunExecutor({
      store,
      defaultWorkspacePath: tmpDir,
      runTask: async () => {
        dispatched = true;
        return { text: 'should not run' };
      },
      verify: async () => ({ status: 'passed', checks: [] }),
    });
    await execAsk.execute(runAsk.id);
    assert.equal(dispatched, false);
    const blockedAsk = store.getRun(runAsk.id);
    assert.equal(blockedAsk.status, 'blocked');
    assert.equal(blockedAsk.stopReason?.code, 'interactive_approval_required');
    assert.equal(blockedAsk.authorization, null);

    // Goal autoStart metadata persists only for goal mode (never plan mode)
    const goalAuto = createRunRecord({
      mode: 'goal',
      prompt: '直接执行目标',
      sessionId: 'sess-auto',
      profileId: 'default',
      workspacePath: tmpDir,
      autoStart: true,
      permissionMode: 'full',
    });
    assert.equal(goalAuto.autoStart, true);
    assert.equal(goalAuto.autoStartPermissionMode, 'full');

    const planNoAuto = createRunRecord({
      mode: 'plan',
      prompt: '仅规划不自动执行',
      sessionId: 'sess-auto',
      profileId: 'default',
      workspacePath: tmpDir,
      autoStart: true,
      permissionMode: 'full',
    });
    assert.equal(planNoAuto.autoStart, undefined);
    assert.equal(planNoAuto.autoStartPermissionMode, undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
