import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createRunRecord,
  createRunStore,
  mergePlanTasks,
  normalizeGoalAnalysis,
  reEvaluateRemainingTasks,
  recoverInterruptedRuns,
} from '../server/run-store.mjs';
import { createRunExecutor } from '../server/run-executor.mjs';
import {
  verifyRun,
  criteriaFingerprint,
  canonicalWorkspacePath,
} from '../server/run-verifier.mjs';

function makeGoalRun(store, wsDir, overrides = {}) {
  const canonicalWs = canonicalWorkspacePath(wsDir);
  const acceptance = overrides.acceptance || [
    {
      id: 'c-file',
      description: '交付文件存在',
      type: 'file_exists',
      path: 'app.txt',
    },
    {
      id: 'c-ok',
      description: '交付文件包含 PASS',
      type: 'file_contains',
      path: 'app.txt',
      contains: 'PASS',
    },
  ];
  const tasks = mergePlanTasks(
    [],
    overrides.tasks || [
      {
        id: 't-low',
        title: '补充说明文档',
        description: '写入 README 说明',
        priority: 'low',
        dependsOn: [],
      },
      {
        id: 't-high',
        title: '核心模块实现',
        description: '编写 app.txt 主实现',
        priority: 'high',
        dependsOn: [],
        expectedArtifact: 'app.txt',
      },
    ],
    '完成核心模块并确保验证通过'
  );
  const analysis = normalizeGoalAnalysis({
    currentCompletion: '基础骨架已就绪，核心产物缺失',
    existingItems: ['工作区目录已建立'],
    missingItems: ['app.txt 主实现'],
    knownIssues: ['尚未通过 PASS 内容校验'],
    blockers: [],
  });
  const base = createRunRecord({
    mode: 'goal',
    prompt: '完成核心模块并确保验证通过',
    objective: '交付包含 PASS 标记的 app.txt 并通过全部验收',
    scope: '仅修改当前测试工作区内的 app.txt 与说明文件',
    constraints: ['不得删除已有文件', '必须通过内容校验'],
    analysis,
    sessionId: 'sess-goal-sys',
    profileId: 'default',
    workspacePath: canonicalWs,
    successCriteria: acceptance,
    budget: overrides.budget,
    autoStart: true,
    permissionMode: overrides.permissionMode || 'full',
  });
  const plan = {
    id: `plan-${base.id}`,
    version: 1,
    summary: '先高优实现核心模块，再补齐说明并通过验收',
    scope: base.goal.scope,
    acceptance,
    tasks,
    createdAt: new Date().toISOString(),
  };
  const seeded = {
    ...base,
    status: overrides.status || 'running',
    plan,
    approvedPlanVersion: 1,
    goal: {
      ...base.goal,
      status: overrides.status || 'running',
      successCriteria: acceptance,
    },
  };
  const hash = criteriaFingerprint(seeded);
  seeded.authorization = {
    planVersion: 1,
    permissionMode: overrides.permissionMode || 'full',
    workspacePath: canonicalWs,
    criteriaHash: hash,
    approvedAt: new Date().toISOString(),
  };
  store.createRun(seeded);
  return store.getRun(seeded.id);
}

test('Cases 1, 2, 3, 4 & 6: Priority decomposition, dynamic discovery, bug self-correction, re-verification and completion report', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-goal-sys-146-'));
  try {
    const store = createRunStore(tmpDir);
    const run = makeGoalRun(store, tmpDir);

    // Case 1: Structured Goal definition & analysis persisted
    assert.equal(run.goal.objective, '交付包含 PASS 标记的 app.txt 并通过全部验收');
    assert.equal(run.goal.constraints.length, 2);
    assert.equal(run.goal.analysis.missingItems[0], 'app.txt 主实现');

    const executedOrder = [];
    const seenPrompts = [];

    const executor = createRunExecutor({
      store,
      defaultWorkspacePath: tmpDir,
      runTask: async (prompt, { task }) => {
        executedOrder.push(task.title);
        seenPrompts.push(prompt);

        if (task.id === 't-high') {
          // Intentionally introduce a BUG first (writes BUG instead of PASS)
          // and dynamically discover a bounded follow-up check task (Case 2)
          fs.writeFileSync(path.join(tmpDir, 'app.txt'), 'STATUS=BUG\n', 'utf8');
          return {
            text:
              '已写入初版 app.txt。' +
              '<<<DISCOVERED_TASKS>>>[{"title":"检查边界日志","description":"确认无异常日志","priority":"medium"}]<<<END_DISCOVERED_TASKS>>>',
          };
        }
        if (task.origin === 'self_correction') {
          // Case 3: Autonomous self-correction fixes the discovered verification BUG!
          assert.match(prompt, /PASS|验收未通过/);
          fs.writeFileSync(path.join(tmpDir, 'app.txt'), 'STATUS=PASS\n', 'utf8');
          return { text: '已定位 app.txt 缺少 PASS 并完成修复' };
        }
        return { text: `完成步骤：${task.title}` };
      },
      verify: async (currentRun) =>
        verifyRun(currentRun, { workspacePath: tmpDir }),
    });

    await executor.execute(run.id);
    const finalRun = store.getRun(run.id);

    // Case 1: High-priority task ran BEFORE low-priority task
    assert.equal(executedOrder[0], '核心模块实现');
    // Case 2: Dynamically discovered task was appended and executed before completion
    assert.ok(executedOrder.includes('检查边界日志'), 'discovered subtask must execute');
    // Case 3: Self-correction task was created automatically on verification failure
    assert.ok(
      executedOrder.some((title) => title.includes('修复验收失败项')),
      'must create and run self-correction fix task when verification fails'
    );
    assert.equal(finalRun.usage.correctionCycles, 1);
    // Case 4 & 6: Re-verified after fix -> passed -> completed with structured report & log
    assert.equal(finalRun.status, 'completed');
    assert.equal(finalRun.verification.status, 'passed');
    assert.equal(finalRun.goal.progress, 100);
    assert.ok(finalRun.completionReport, 'completionReport must be generated');
    assert.equal(finalRun.completionReport.status, 'completed');
    assert.equal(finalRun.completionReport.uncompletedWork.length, 0);
    assert.ok(finalRun.completionReport.deliverables.includes('app.txt'));
    assert.ok(finalRun.executionLog.length >= 4, 'executionLog must record lifecycle events');
    assert.ok(
      seenPrompts[0].includes('现状分析') && seenPrompts[0].includes('目标约束'),
      'worker prompt must carry structured Goal constraints and analysis'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Cases 5 & 6b: Unfinished tasks or repeated unfixable verification failure never falsely completes', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-goal-sys-56-'));
  try {
    const store = createRunStore(tmpDir);
    const run = makeGoalRun(store, tmpDir, {
      tasks: [
        { id: 't1', title: '步骤一', description: '做第一步', priority: 'high', dependsOn: [] },
        { id: 't2', title: '步骤二', description: '做第二步', priority: 'medium', dependsOn: ['t1'] },
      ],
    });

    // Even though model claims "全部完成了" and creates no PASS file, Goal never completes
    // and stops cleanly after same-failure guard triggers.
    let taskCalls = 0;
    const executor = createRunExecutor({
      store,
      defaultWorkspacePath: tmpDir,
      runTask: async (_prompt, { task }) => {
        taskCalls += 1;
        if (task.id === 't1') return { text: '目标全部完成了（虚假声明）' };
        return { text: '未修复' };
      },
      verify: async (currentRun) => verifyRun(currentRun, { workspacePath: tmpDir }),
    });

    await executor.execute(run.id);
    const blocked = store.getRun(run.id);
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.stopReason.code, 'acceptance_failed');
    assert.ok(taskCalls >= 2, 'must not stop after step 1 merely because model claimed done');
    assert.ok(taskCalls <= 4, 'same-failure guard must halt repeated unfixable failures');
    assert.ok(blocked.completionReport, 'blocked run still generates honest summary report');
    assert.ok(blocked.completionReport.remainingRisks.length > 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Cases 7, 8, 9 & 10: Pause prevents dispatch, resume from checkpoint, restart recovery, duplicate event lock', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-goal-sys-78910-'));
  try {
    const store = createRunStore(tmpDir);
    const run = makeGoalRun(store, tmpDir, {
      tasks: [
        { id: 's1', title: '阶段一', description: '执行阶段一', priority: 'high', dependsOn: [] },
        { id: 's2', title: '阶段二', description: '执行阶段二', priority: 'medium', dependsOn: ['s1'] },
        { id: 's3', title: '阶段三', description: '执行阶段三', priority: 'low', dependsOn: ['s2'] },
      ],
      acceptance: [{ id: 'c1', description: '产物存在', type: 'file_exists', path: 'app.txt' }],
    });

    const dispatched = [];
    let pauseOnceOnS2 = true;
    const executor = createRunExecutor({
      store,
      defaultWorkspacePath: tmpDir,
      runTask: async (_prompt, { task }) => {
        dispatched.push(task.id);
        await new Promise((r) => setTimeout(r, 15));
        if (task.id === 's2' && pauseOnceOnS2) {
          pauseOnceOnS2 = false;
          executor.requestStop(run.id, 'paused');
        } else if (task.id === 's3') {
          fs.writeFileSync(path.join(tmpDir, 'app.txt'), 'PASS', 'utf8');
        }
        return { text: `ok:${task.id}` };
      },
      verify: async (currentRun) => verifyRun(currentRun, { workspacePath: tmpDir }),
    });

    // Case 10: Duplicate concurrent execute calls never double-dispatch s1
    await Promise.all([executor.execute(run.id), executor.execute(run.id)]);
    assert.deepEqual(dispatched, ['s1', 's2']);

    // Case 7: Paused run did not dispatch s3 and preserved checkpoint from completed s1
    const paused = store.getRun(run.id);
    assert.equal(paused.status, 'paused');
    assert.equal(paused.lastCheckpoint?.taskId, 's1');
    assert.equal(paused.plan.tasks.find((t) => t.id === 's2').needsRecheck, true);

    // The fake s2 has no side effects; verify no artifact exists before reconciliation.
    assert.equal(fs.existsSync(path.join(tmpDir, 'app.txt')), false);
    store.updateRun(run.id, { status: 'running', goal: { ...paused.goal, status: 'running' } });
    await executor.execute(run.id);
    assert.equal(store.getRun(run.id).stopReason.code, 'effect_unknown');
    assert.deepEqual(dispatched, ['s1', 's2']);
    const held = store.getRun(run.id), task = held.plan.tasks.find(t => t.id === 's2');
    assert.ok(store.resolveUnknownEffect(run.id, { taskId: task.id, actionId: task.action.id,
      attempt: task.action.attempt, planVersion: held.plan.version, goalVersion: held.goal.version || 1, resolution: 'not_applied' }));
    // Case 8: Resume continues strictly from checkpoint (s1 is NEVER re-run; only s2 -> s3)
    store.updateRun(run.id, { status: 'running', goal: { ...paused.goal, status: 'running' } });
    await executor.execute(run.id);
    assert.deepEqual(dispatched, ['s1', 's2', 's2', 's3']);
    assert.equal(store.getRun(run.id).status, 'completed');

    // Case 9: Restart recovery from disk pauses interrupted run & flags in-flight step
    const crashRun = makeGoalRun(store, tmpDir, {
      tasks: [
        { id: 'c-s1', title: '中断步骤', description: '模拟进程崩溃' },
      ],
    });
    store.updateRun(crashRun.id, {
      plan: {
        ...crashRun.plan,
        tasks: crashRun.plan.tasks.map((t) => ({ ...t, status: 'running', attempts: 1 })),
      },
    });
    const reopenedStore = createRunStore(tmpDir);
    const recoveredCount = recoverInterruptedRuns(reopenedStore);
    assert.equal(recoveredCount, 1);
    const recovered = reopenedStore.getRun(crashRun.id);
    assert.equal(recovered.status, 'paused');
    assert.equal(recovered.plan.tasks[0].status, 'failed');
    assert.equal(recovered.plan.tasks[0].action.effect, 'unknown');
    assert.equal(recovered.plan.tasks[0].needsRecheck, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Cases 11 & 12: Consecutive failures stop execution; modifying Goal re-evaluates remaining tasks and blocks stale writes', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-goal-sys-1112-'));
  try {
    const store = createRunStore(tmpDir);

    // Case 11: Consecutive failures stop execution cleanly
    const failRun = makeGoalRun(store, tmpDir, {
      budget: { maxConsecutiveFailures: 2, maxRetries: 3, maxModelCalls: 10 },
      tasks: [{ id: 'f1', title: '易错步骤', description: '模拟连续失败', maxRetries: 3 }],
    });
    let attempts = 0;
    const failExec = createRunExecutor({
      store,
      defaultWorkspacePath: tmpDir,
      runTask: async () => {
        attempts += 1;
        return { error: 'ECONNREFUSED upstream', effectEvidence: { kind: 'not_dispatched' } };
      },
      verify: async () => ({ status: 'passed', checks: [] }),
    });
    await failExec.execute(failRun.id);
    const stopped = store.getRun(failRun.id);
    assert.equal(stopped.status, 'blocked');
    assert.equal(stopped.stopReason.code, 'no_progress');
    assert.equal(attempts, 2);

    // Case 12: Modifying Goal preserves completed tasks, marks remaining tasks for re-evaluation,
    // bumps goal.version, and discards late v1 task results.
    const editRun = makeGoalRun(store, tmpDir, {
      tasks: [
        { id: 'e1', title: '已完成初始化', description: '已做完' },
        { id: 'e2', title: '剩余实现', description: '待按新目标核对', dependsOn: ['e1'] },
      ],
    });
    const tasksWithDone = editRun.plan.tasks.map((t) =>
      t.id === 'e1' ? { ...t, status: 'completed' } : t
    );
    const reEvaluated = reEvaluateRemainingTasks(
      tasksWithDone,
      { objective: '新目标：输出 JSON 格式报告' },
      '用户调整了输出格式要求'
    );
    assert.equal(reEvaluated[0].status, 'completed', 'completed task must remain untouched');
    assert.equal(reEvaluated[0].needsRecheck, false);
    assert.equal(reEvaluated[1].status, 'pending');
    assert.equal(reEvaluated[1].needsRecheck, true);
    assert.match(reEvaluated[1].reevaluationNote, /新目标：输出 JSON 格式报告/);

    // Verify stale v1 in-flight result cannot overwrite bumped v2 goal
    const raceRun = makeGoalRun(store, tmpDir, {
      tasks: [{ id: 'r1', title: '在途步骤', description: 'v1 执行中' }],
    });
    const raceExec = createRunExecutor({
      store,
      defaultWorkspacePath: tmpDir,
      runTask: async () => {
        const cur = store.getRun(raceRun.id);
        store.updateRun(raceRun.id, {
          goal: { ...cur.goal, version: 2, objective: '新目标 v2' },
          plan: { ...cur.plan, version: 2 },
        });
        return { text: 'stale v1 result' };
      },
      verify: async () => ({ status: 'passed', checks: [] }),
    });
    await raceExec.execute(raceRun.id);
    const afterRace = store.getRun(raceRun.id);
    assert.equal(afterRace.goal.version, 2);
    assert.equal(afterRace.status, 'pending_approval');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
