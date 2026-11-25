import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  STAGED_POLL_MAX_MS,
  STAGED_POLL_MS,
  STAGED_STAGE_STATUS_META,
  STAGED_TASK_STATUS_META,
  STAGED_WORKFLOW_STATUS_META,
  STAGED_WORKFLOWS_ROUTE,
  normalizeStagedWorkflows,
  stagedActiveTasks,
  stagedConcurrency,
  stagedCurrentStage,
  stagedPollDelay,
  stagedUpdatedAtLabel,
  stagedVersionLabel,
  stagedWorkflowScopeKey,
  stagedWorkflowsUrl,
} from '../src/components/workspace/stagedWorkflow.ts';

const task = (overrides = {}) => ({
  id: 'a',
  title: '提取字段',
  required: true,
  status: 'VERIFIED',
  attempts: 1,
  inputs: [{ key: 'input', version: 1 }],
  output: { key: 'fact', version: 1 },
  ...overrides,
});

const stage = (overrides = {}) => ({
  id: 'draft',
  label: '整理原始材料',
  status: 'RUNNING',
  tasks: [task()],
  ...overrides,
});

const workflow = (overrides = {}) => ({
  id: 'summary-check',
  title: '整理样本文档',
  status: 'RUNNING',
  stages: [stage()],
  artifacts: [{ key: 'fact', version: 1 }],
  updatedAt: '2026-11-23T03:00:00.000Z',
  ...overrides,
});

test('accepts the exact metadata contract and preserves real values in order', () => {
  const reviewed = task({
    id: 'b',
    title: '复核字段',
    status: 'REVIEWING',
    attempts: 1,
    inputs: [{ key: 'input', version: 1 }],
    output: { key: 'summary', version: 2 },
    note: '等待独立审核',
  });
  const entry = workflow({
    stages: [
      stage({ id: 'prep', label: '准备样本文档', status: 'VERIFIED', tasks: [task({ status: 'VERIFIED' })] }),
      stage({ id: 'draft', label: '整理原始材料', status: 'RUNNING', tasks: [task(), reviewed] }),
    ],
    artifacts: [{ key: 'fact', version: 1 }, { key: 'summary', version: 2 }],
  });
  const parsed = normalizeStagedWorkflows({ workflows: [entry] });
  assert.deepEqual(parsed, [entry]);
  assert.notEqual(parsed, entry);
  assert.notEqual(parsed[0].stages[1].tasks[0], reviewed);
  assert.deepEqual(normalizeStagedWorkflows({ workflows: [] }), []);
});

test('rejects malformed envelopes or any malformed entry instead of rendering partial guesses', () => {
  const invalid = [
    null,
    undefined,
    [],
    {},
    { workflows: null },
    { workflows: [null] },
    { workflows: [{}] },
    { workflows: [workflow({ id: '' })] },
    { workflows: [workflow({ title: 7 })] },
    { workflows: [workflow({ status: 'PAUSED' })] },
    { workflows: [workflow({ stages: 'none' })] },
    { workflows: [workflow({ stages: [stage({ id: '' })] })] },
    { workflows: [workflow({ stages: [stage({ label: 3 })] })] },
    { workflows: [workflow({ stages: [stage({ status: 'DONE' })] })] },
    { workflows: [workflow({ stages: [stage({ tasks: [task({ required: 'yes' })] })] })] },
    { workflows: [workflow({ stages: [stage({ tasks: [task({ attempts: -1 })] })] })] },
    { workflows: [workflow({ stages: [stage({ tasks: [task({ attempts: 1.5 })] })] })] },
    { workflows: [workflow({ stages: [stage({ tasks: [task({ status: 'DONE' })] })] })] },
    { workflows: [workflow({ stages: [stage({ tasks: [task({ inputs: 'input' })] })] })] },
    {
      workflows: [workflow({
        stages: [stage({ tasks: [task({ inputs: [{ key: 'input', version: 0 }] })] })],
      })],
    },
    { workflows: [workflow({ stages: [stage({ tasks: [task({ output: { key: 'fact', version: 1.2 } })] })] })] },
    { workflows: [workflow({ stages: [stage({ tasks: [task({ note: 3 })] })] })] },
    {
      workflows: [workflow({
        stages: [stage({ tasks: [task({ id: 'dup' }), task({ id: 'dup' })] })],
      })],
    },
    {
      workflows: [workflow({
        stages: [stage({ id: 'same', tasks: [task()] }), stage({ id: 'same', tasks: [task({ id: 'b' })] })],
      })],
    },
    { workflows: [workflow({ artifacts: null })] },
    { workflows: [workflow({ artifacts: [{ key: '', version: 1 }] })] },
    { workflows: [workflow({ artifacts: [{ key: 'fact', version: -1 }] })] },
    { workflows: [workflow({ updatedAt: '' })] },
    { workflows: [workflow(), workflow({ id: 'summary-check' })] },
  ];
  for (const payload of invalid) {
    assert.equal(normalizeStagedWorkflows(payload), null, JSON.stringify(payload));
  }
  assert.equal(
    normalizeStagedWorkflows({ workflows: [workflow(), workflow({ id: 'other', title: 9 })] }),
    null,
  );
});

test('accepts exactly the documented status sets', () => {
  for (const status of ['RUNNING', 'COMPLETED', 'BLOCKED', 'CANCELLED', 'INTERRUPTED']) {
    const parsed = normalizeStagedWorkflows({ workflows: [workflow({ status })] });
    assert.equal(parsed?.[0].status, status);
  }
  for (const status of ['PENDING', 'RUNNING', 'VERIFIED', 'BLOCKED', 'CANCELLED', 'INTERRUPTED']) {
    const entry = workflow({ stages: [stage({ status, tasks: [task({ status: 'PENDING' })] })] });
    assert.equal(normalizeStagedWorkflows({ workflows: [entry] })?.[0].stages[0].status, status);
  }
  for (const status of ['PENDING', 'RUNNING', 'REVIEWING', 'VERIFIED', 'FAILED', 'CANCELLED']) {
    const entry = workflow({ stages: [stage({ tasks: [task({ status })] })] });
    assert.equal(normalizeStagedWorkflows({ workflows: [entry] })?.[0].stages[0].tasks[0].status, status);
  }
  // A task is never INTERRUPTED in the public metadata contract.
  const interruptedTask = workflow({ stages: [stage({ tasks: [task({ status: 'INTERRUPTED' })] })] });
  assert.equal(normalizeStagedWorkflows({ workflows: [interruptedTask] }), null);
});

test('status words are exact, complete and never invented', () => {
  const labels = (meta) => Object.fromEntries(Object.entries(meta).map(([key, value]) => [key, value.label]));
  assert.deepEqual(labels(STAGED_WORKFLOW_STATUS_META), {
    RUNNING: '进行中',
    COMPLETED: '已完成',
    BLOCKED: '受阻',
    CANCELLED: '已取消',
    INTERRUPTED: '已中断',
  });
  assert.deepEqual(labels(STAGED_STAGE_STATUS_META), {
    PENDING: '待开始',
    RUNNING: '进行中',
    VERIFIED: '已验证',
    BLOCKED: '受阻',
    CANCELLED: '已取消',
    INTERRUPTED: '已中断',
  });
  assert.deepEqual(labels(STAGED_TASK_STATUS_META), {
    PENDING: '待开始',
    RUNNING: '执行中',
    REVIEWING: '审核中',
    VERIFIED: '已验证',
    FAILED: '失败',
    CANCELLED: '已取消',
  });
  for (const meta of [
    ...Object.values(STAGED_WORKFLOW_STATUS_META),
    ...Object.values(STAGED_STAGE_STATUS_META),
    ...Object.values(STAGED_TASK_STATUS_META),
  ]) {
    assert.match(meta.tone, /^bg-\S+ text-\S+$/);
  }
});

test('reports the RUNNING stage and concurrent worker/reviewer tasks from actual statuses', () => {
  const running = workflow({
    status: 'RUNNING',
    stages: [
      stage({
        id: 'prep', label: '准备', status: 'VERIFIED',
        tasks: [task({ id: 'seed', status: 'VERIFIED' })],
      }),
      stage({
        id: 'draft', label: '整理原始材料', status: 'RUNNING',
        tasks: [
          task({ id: 'a', title: '提取字段', status: 'RUNNING', inputs: [{ key: 'input', version: 1 }] }),
          task({ id: 'b', title: '核对字段', status: 'REVIEWING', output: { key: 'fact', version: 2 } }),
          task({ id: 'c', title: '等待下一阶段', status: 'PENDING', inputs: [], output: { key: 'summary', version: 1 } }),
        ],
      }),
    ],
  });
  assert.equal(stagedCurrentStage(running)?.id, 'draft');
  assert.deepEqual(stagedActiveTasks(running), [
    { stageId: 'draft', stageLabel: '整理原始材料', taskId: 'a', taskTitle: '提取字段', status: 'RUNNING' },
    { stageId: 'draft', stageLabel: '整理原始材料', taskId: 'b', taskTitle: '核对字段', status: 'REVIEWING' },
  ]);
  assert.deepEqual(stagedConcurrency(running), { workers: 1, reviewers: 1 });

  const completed = workflow({
    status: 'COMPLETED',
    stages: [stage({ status: 'VERIFIED', tasks: [task({ status: 'VERIFIED' })] })],
  });
  assert.equal(stagedCurrentStage(completed), undefined);
  assert.deepEqual(stagedActiveTasks(completed), []);
  assert.deepEqual(stagedConcurrency(completed), { workers: 0, reviewers: 0 });
});

test('artifact versions and update times stay literal', () => {
  assert.equal(stagedVersionLabel({ key: 'fact', version: 1 }), 'fact@v1');
  assert.equal(stagedVersionLabel({ key: '样本文档/摘要', version: 12 }), '样本文档/摘要@v12');
  assert.equal(stagedUpdatedAtLabel('not-a-date'), 'not-a-date');
  assert.match(stagedUpdatedAtLabel('2026-11-23T03:04:05.000Z'), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
});

test('URL uses the agreed GET route and every scope query value', () => {
  assert.equal(STAGED_WORKFLOWS_ROUTE, '/api/workbench/capabilities/workflows');
  assert.equal(
    stagedWorkflowsUrl('http://base', new URLSearchParams({ profile: 'p' })),
    'http://base/api/workbench/capabilities/workflows?profile=p',
  );
  const url = new URL(stagedWorkflowsUrl('http://127.0.0.1:8765', new URLSearchParams({
    profile: 'profile one',
    sessionId: 'session/one',
    projectId: 'project-1',
    workspacePath: '/work/a b',
  })));
  assert.equal(url.origin, 'http://127.0.0.1:8765');
  assert.equal(url.pathname, '/api/workbench/capabilities/workflows');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    profile: 'profile one',
    sessionId: 'session/one',
    projectId: 'project-1',
    workspacePath: '/work/a b',
  });
});

test('scope identity changes with profile, session, project or root', () => {
  const base = { profileId: 'p', sessionId: 's', projectId: 'pr', workspacePath: '/work' };
  assert.equal(stagedWorkflowScopeKey({ ...base }), stagedWorkflowScopeKey(base));
  for (const change of [
    { profileId: 'p2' },
    { sessionId: 's2' },
    { projectId: 'pr2' },
    { workspacePath: '/work/other' },
  ]) {
    assert.notEqual(stagedWorkflowScopeKey({ ...base, ...change }), stagedWorkflowScopeKey(base));
  }
});

test('polling stays bounded while visible and backs off after failures', () => {
  assert.equal(STAGED_POLL_MS, 4000);
  assert.equal(STAGED_POLL_MAX_MS, 20000);
  assert.deepEqual([0, 1, 2, 3, 4, 99].map(stagedPollDelay), [4000, 8000, 16000, 20000, 20000, 20000]);
  assert.equal(stagedPollDelay(-2), 4000);
  assert.equal(stagedPollDelay(Number.NaN), 4000);
  assert.equal(stagedPollDelay(Number.POSITIVE_INFINITY), 4000);
});

test('activity section wires the read-only feed and keeps the existing panel', () => {
  const statusSource = readFileSync(
    new URL('../src/components/workspace/StagedWorkflowStatus.tsx', import.meta.url),
    'utf8',
  );
  const activitySource = readFileSync(
    new URL('../src/components/workspace/WorkbenchActivity.tsx', import.meta.url),
    'utf8',
  );

  assert.match(statusSource, /阶段协作/);
  assert.match(statusSource, /workbenchQuery\(\{ profileId, sessionId, projectId, workspacePath: rootDir \}\)/);
  assert.match(statusSource, /stagedWorkflowsUrl\(WORKBENCH_BASE, query\)/);
  assert.match(statusSource, /headers: WORKBENCH_HEADERS/);
  assert.match(statusSource, /cache: 'no-store'/);
  assert.match(statusSource, /new AbortController\(\)/);
  assert.match(statusSource, /document\.visibilityState/);
  assert.match(statusSource, /visibilitychange/);
  assert.match(statusSource, /addEventListener\('focus', wake\)/);
  assert.match(statusSource, /aria-expanded=\{open\}/);
  assert.match(statusSource, /aria-controls=\{detailId\}/);
  assert.match(statusSource, /role="status"/);
  assert.match(statusSource, /stagedVersionLabel/);

  assert.match(activitySource, /import \{ StagedWorkflowStatus \} from '\.\/StagedWorkflowStatus';/);
  assert.match(activitySource, /<StagedWorkflowStatus profileId=\{profileId\} sessionId=\{sessionId\} projectId=\{projectId\}/);
  assert.match(activitySource, /rootDir=\{context\.rootDir\} active=\{active\}/);
  for (const label of ['本对话产物', '工作树变更', '项目进度', '清空当前项目进度']) {
    assert.ok(activitySource.includes(label), `existing activity label ${label} remains`);
  }
  assert.match(activitySource, /onArtifact/);
  assert.match(activitySource, /onDiff/);
});
