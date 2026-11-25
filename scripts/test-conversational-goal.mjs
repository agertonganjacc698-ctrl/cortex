import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createRunRecord, createRunStore } from '../server/run-store.mjs';
import { createRunExecutor } from '../server/run-executor.mjs';
import {
  canonicalWorkspacePath,
  checkGoalExecutionScope,
  resolveRunExecutionAuth,
  verifyRun,
} from '../server/run-verifier.mjs';

function makeTempDir(prefix = 'cortex-conv-goal-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeDirectGoalRun(store, wsDir, overrides = {}) {
  const canonicalWs = canonicalWorkspacePath(wsDir);
  const permissionMode = overrides.permissionMode || 'smart';
  const record = createRunRecord({
    mode: 'goal',
    prompt: overrides.prompt || '整理项目目录结构说明',
    sessionId: overrides.sessionId || 'sess-conv',
    profileId: 'default',
    workspacePath: canonicalWs,
    autoStart: true,
    permissionMode,
    goalExecutionScope: {
      permissionMode,
      workspacePath: canonicalWs,
      startedBy: 'user',
      startedAt: new Date().toISOString(),
    },
  });
  const plan = overrides.plan || {
    id: `plan-${record.id}`,
    version: 1,
    summary: '调研目录并整理项目目录结构说明',
    acceptance: overrides.acceptance || [
      {
        id: 'deliverable-ready',
        description: '产出完整的项目目录结构说明',
        type: 'deliverable_ready',
        contains: 'src/',
      },
    ],
    tasks: overrides.tasks || [
      {
        id: 't1',
        title: '调研工作区目录结构',
        description: '列出顶层和核心子目录',
        status: 'pending',
        dependsOn: [],
        attempts: 0,
        maxRetries: 1,
      },
      {
        id: 't2',
        title: '整理目录结构说明',
        description: '输出清晰的目录职责说明',
        status: 'pending',
        dependsOn: ['t1'],
        attempts: 0,
        maxRetries: 1,
      },
    ],
  };
  store.createRun({
    ...record,
    status: overrides.status || 'running',
    plan,
    approvedPlanVersion: null,
    authorization: null,
    goal: {
      ...record.goal,
      status: overrides.status || 'running',
      successCriteria: plan.acceptance,
    },
  });
  return store.getRun(record.id);
}

test('Conversational Goal executes without plan approval and awaits review for deliverable_ready', async () => {
  const wsDir = makeTempDir();
  const store = createRunStore(makeTempDir('cortex-store-'));
  const seeded = makeDirectGoalRun(store, wsDir, { permissionMode: 'smart' });

  assert.equal(seeded.approvedPlanVersion, null);
  assert.equal(seeded.authorization, null);

  const dispatched = [];
  const executor = createRunExecutor({
    store,
    defaultWorkspacePath: wsDir,
    runTask: async (_prompt, ctx) => {
      dispatched.push(ctx.task.id);
      if (ctx.task.id === 't1') {
        return { text: '已扫描顶层目录：src/（前端）、server/（核心服务）、scripts/（测试脚本）。' };
      }
      return {
        text: '## 项目目录结构说明\n- `src/`：前端 React + Zustand 界面代码\n- `server/`：Cortex Core 运行引擎与持久化\n- `scripts/`：构建与自动化测试脚本',
      };
    },
    verify: async (run) => verifyRun(run, { workspacePath: wsDir }),
  });

  await executor.execute(seeded.id);
  const finalRun = store.getRun(seeded.id);

  assert.deepEqual(dispatched, ['t1', 't2']);
  assert.equal(finalRun.status, 'awaiting_review');
  assert.equal(finalRun.approvedPlanVersion, null);
  assert.equal(finalRun.authorization, null);
  assert.equal(finalRun.verification?.status, 'manual');
  assert.equal(finalRun.verification.checks[0].status, 'manual');
  assert.equal(finalRun.plan.tasks.filter((task) => task.status === 'completed').length, 2);
});

test('Conversational Goal respects ask permission mode and never silently escalates to full', async () => {
  const wsDir = makeTempDir();
  const store = createRunStore(makeTempDir('cortex-store-'));
  const seeded = makeDirectGoalRun(store, wsDir, { permissionMode: 'ask' });

  let dispatchedCount = 0;
  const executor = createRunExecutor({
    store,
    defaultWorkspacePath: wsDir,
    runTask: async () => {
      dispatchedCount += 1;
      return { text: 'should not run' };
    },
    verify: async (run) => verifyRun(run, { workspacePath: wsDir }),
  });

  await executor.execute(seeded.id);
  const after = store.getRun(seeded.id);

  assert.equal(dispatchedCount, 0);
  assert.equal(after.status, 'blocked');
  assert.equal(after.stopReason?.code, 'interactive_approval_required');
  assert.equal(after.goalExecutionScope?.permissionMode, 'ask');
});

test('Conversational Goal fails closed on workspace mismatch and never falls back to pending_approval', async () => {
  const wsA = makeTempDir('cortex-ws-a-');
  const wsB = makeTempDir('cortex-ws-b-');
  const store = createRunStore(makeTempDir('cortex-store-'));
  const seeded = makeDirectGoalRun(store, wsA, { permissionMode: 'smart' });

  const check = checkGoalExecutionScope(seeded, { workspacePath: wsB });
  assert.equal(check.ok, false);
  assert.equal(check.code, 'WORKSPACE_MISMATCH');

  const resolved = resolveRunExecutionAuth(seeded, { workspacePath: wsB });
  assert.equal(resolved.ok, false);

  let dispatchedCount = 0;
  const executor = createRunExecutor({
    store,
    defaultWorkspacePath: wsB,
    runTask: async () => {
      dispatchedCount += 1;
      return { text: 'should not run' };
    },
    verify: async (run) => verifyRun(run, { workspacePath: wsB }),
  });

  store.updateRun(seeded.id, { workspacePath: wsB });
  await executor.execute(seeded.id);
  const after = store.getRun(seeded.id);
  assert.equal(dispatchedCount, 0);
  assert.equal(after.status, 'blocked');
  assert.notEqual(after.status, 'pending_approval');
});

test('Conversational Goal mid-flight edit discards stale task result without clobbering v2 or entering pending_approval', async () => {
  const wsDir = makeTempDir();
  const store = createRunStore(makeTempDir('cortex-store-'));
  const seeded = makeDirectGoalRun(store, wsDir, { permissionMode: 'smart' });

  const executor = createRunExecutor({
    store,
    defaultWorkspacePath: wsDir,
    runTask: async (_prompt, ctx) => {
      // Simulate user editing the Goal while step t1 is running.
      if (ctx.task.id === 't1') {
        const cur = store.getRun(seeded.id);
        store.updateRun(seeded.id, {
          goal: {
            ...cur.goal,
            version: 2,
            description: '整理项目目录结构说明（仅限 src 与 server）',
          },
        });
      }
      return { text: 'stale v1 output that must not overwrite v2' };
    },
    verify: async (run) => verifyRun(run, { workspacePath: wsDir }),
  });

  await executor.execute(seeded.id);
  const after = store.getRun(seeded.id);

  assert.equal(after.goal.version, 2);
  assert.equal(after.goal.description, '整理项目目录结构说明（仅限 src 与 server）');
  assert.notEqual(after.status, 'pending_approval');
  const t1 = after.plan.tasks.find((t) => t.id === 't1');
  assert.notEqual(t1.status, 'completed');
});

test('Pause stops new dispatch and resume preserves already-completed tasks without re-running them', async () => {
  const wsDir = makeTempDir();
  const store = createRunStore(makeTempDir('cortex-store-'));
  const seeded = makeDirectGoalRun(store, wsDir, { permissionMode: 'smart' });

  const executed = [];
  let executor;
  executor = createRunExecutor({
    store,
    defaultWorkspacePath: wsDir,
    runTask: async (_prompt, ctx) => {
      executed.push(ctx.task.id);
      if (ctx.task.id === 't1') {
        return { text: '步骤一完成：已梳理 src/ 与 server/ 目录列表及职责。' };
      }
      if (executed.filter((id) => id === 't2').length === 1) {
        // User pauses while t2 is in flight: the in-flight result is discarded.
        store.updateRun(seeded.id, {
          status: 'paused',
          goal: { ...store.getRun(seeded.id).goal, status: 'paused' },
        });
        executor.requestStop(seeded.id, 'paused');
        return { text: 'interrupted' };
      }
      return { text: '步骤二完成：src/ 为前端页面与状态层，server/ 为执行引擎与持久化层。' };
    },
    verify: async (run) => verifyRun(run, { workspacePath: wsDir }),
  });

  await executor.execute(seeded.id);
  const pausedRun = store.getRun(seeded.id);
  assert.equal(pausedRun.status, 'paused');
  assert.deepEqual(executed, ['t1', 't2']);
  assert.equal(pausedRun.plan.tasks[0].status, 'completed');
  assert.equal(pausedRun.plan.tasks[1].status, 'failed');
  assert.equal(pausedRun.plan.tasks[1].action.effect, 'unknown');
  // No further dispatch happens while paused.
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(executed, ['t1', 't2']);

  // Fake t2 only returns text and has not touched the workspace. A blind
  // resume is blocked; reconcile the confirmed absence of effects explicitly.
  assert.deepEqual(fs.readdirSync(wsDir), []);
  store.updateRun(seeded.id, { status: 'running', goal: { ...pausedRun.goal, status: 'running' } });
  await executor.execute(seeded.id);
  assert.equal(store.getRun(seeded.id).stopReason.code, 'effect_unknown');
  assert.deepEqual(executed, ['t1', 't2']);
  const held = store.getRun(seeded.id), task = held.plan.tasks[1];
  assert.ok(store.resolveUnknownEffect(seeded.id, { taskId: task.id, actionId: task.action.id,
    attempt: task.action.attempt, planVersion: held.plan.version, goalVersion: held.goal.version || 1, resolution: 'not_applied' }));
  // Resume without re-running t1
  store.updateRun(seeded.id, {
    status: 'running',
    goal: { ...pausedRun.goal, status: 'running' },
  });
  await executor.execute(seeded.id);
  const doneRun = store.getRun(seeded.id);
  assert.equal(doneRun.status, 'awaiting_review');
  assert.equal(doneRun.verification.status, 'manual');
  // t1 ran exactly once; only the interrupted t2 was re-dispatched.
  assert.deepEqual(executed, ['t1', 't2', 't2']);
});
