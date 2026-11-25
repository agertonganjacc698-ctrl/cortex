/**
 * End-to-end Plan/Goal run test without any model provider.
 *
 * A mock engine speaks the same JSONL protocol as the real engine:
 * - planner prompt -> returns a plan JSON
 * - executor prompt -> writes out/result.txt and reports success
 *
 * Run with: node scripts/e2e-run-engine.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  createRunStore,
  createRunRecord,
} from '../server/run-store.mjs';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const port = 8890;
const base = `http://127.0.0.1:${port}`;

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Every prompt the mock engine receives is appended here so the stale-approval
// regression can prove no engine child was started.
const promptLog = path.join(tempDir('cortex-e2e-prompts-'), 'prompts.log');

function promptLogText() {
  try {
    return fs.readFileSync(promptLog, 'utf8');
  } catch {
    return '';
  }
}

const mockEngine = `import fs from 'node:fs';
import path from 'node:path';

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  const lines = buffer.split('\\n');
  buffer = lines.pop() || '';
  for (const line of lines) {
    if (!line.trim()) continue;
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    if (message.type !== 'prompt') continue;
    const text = String(message.message || '');
    fs.appendFileSync(${JSON.stringify(promptLog)}, text + '\\n');
    const delay = text.includes('慢计划') ? 5000 : text.includes('慢执行') ? 2500 : 0;
    setTimeout(() => {
      if (text.includes('执行计划生成器')) {
        const failed = text.includes('失败验收');
        const manual = text.includes('人工验收');
        const plan = {
          summary: 'mock 计划',
          assumptions: ['工作区可写'],
          openQuestions: [],
          acceptance: manual
            ? [{ description: '人工确认结果', type: 'manual' }]
            : [
                {
                  description: failed ? '缺失文件存在' : '结果文件存在',
                  type: 'file_exists',
                  path: failed ? 'out/missing.txt' : 'out/result.txt',
                },
              ],
          tasks: [
            {
              title: '生成结果',
              description: '生成 out/result.txt',
              agentRole: 'worker',
              dependsOn: [],
              maxRetries: 0,
            },
          ],
        };
        process.stdout.write(JSON.stringify({
          type: 'message_update',
          assistantMessageEvent: { type: 'text_delta', delta: JSON.stringify(plan) },
        }) + '\\n');
      } else {
        fs.mkdirSync('out', { recursive: true });
        fs.writeFileSync(path.join('out', 'result.txt'), 'mock result\\n', 'utf8');
        process.stdout.write(JSON.stringify({
          type: 'message_update',
          assistantMessageEvent: { type: 'text_delta', delta: '已生成 out/result.txt' },
        }) + '\\n');
      }
      process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');
      setTimeout(() => process.exit(0), 50);
    }, delay);
  }
});
`;

function log(...args) {
  console.log('[e2e]', ...args);
}

async function api(pathname, options) {
  const response = await fetch(`${base}${pathname}`, options);
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data };
}

async function waitFor(check, label, timeoutMs = 20_000) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    last = await check();
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`timeout waiting for ${label}; last=${JSON.stringify(last)}`);
}

/** Append an explicit named scope without changing old default-profile calls. */
function scopedPath(pathname, profile) {
  if (!profile) return pathname;
  const separator = pathname.includes('?') ? '&' : '?';
  return `${pathname}${separator}profile=${encodeURIComponent(profile)}`;
}

async function getRun(id, profile = null) {
  const result = await api(scopedPath(`/api/runs/${id}`, profile));
  return result.data.run;
}

// Approval always names the exact plan version the user saw plus an explicit
// permission mode; the bodyless approval fallback no longer exists.
async function approveRun(id, profile = null) {
  const run = await getRun(id, profile);
  assert.ok(run?.plan, `plan must be ready before approving ${id}`);
  return api(scopedPath(`/api/runs/${id}/approve`, profile), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      planVersion: run.plan.version,
      permissionMode: 'full',
    }),
  });
}

async function waitStatus(id, statuses, label, profile = null) {
  return waitFor(async () => {
    const run = await getRun(id, profile);
    return statuses.includes(run?.status) ? run : null;
  }, label);
}

async function createRun(prompt, sessionId = 'e2e-session') {
  const response = await api('/api/runs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode: 'goal',
      prompt,
      sessionId,
      workspacePath: workspace,
    }),
  });
  assert.equal(response.status, 200, JSON.stringify(response.data));
  return response.data.run.id;
}

const tempHome = tempDir('cortex-e2e-home-');
const workspace = tempDir('cortex-e2e-workspace-');
fs.mkdirSync(path.join(tempHome, '.cortex'), { recursive: true });
const mockPath = path.join(tempHome, 'mock-engine.mjs');
fs.writeFileSync(mockPath, mockEngine, 'utf8');

// Seed a blocked run with a failed step. Approve must refuse it; the reset
// action must turn it back into a runnable plan.
const seedStore = createRunStore(path.join(tempHome, '.cortex'));
const seedNow = new Date().toISOString();
const seedCriteria = [
  { id: 'crit-1', description: '结果文件存在', type: 'file_exists', path: 'out/result.txt' },
];
const seedRun = createRunRecord({
  id: 'run-failed-seed',
  mode: 'goal',
  prompt: '失败步骤恢复',
  // Separate session: the one-active-goal guard would otherwise block the
  // main e2e run from being created.
  sessionId: 'e2e-seed-session',
  goalDescription: '失败步骤恢复',
  workspacePath: workspace,
});
const recoverSeed = createRunRecord({
  id: 'run-recover-seed',
  mode: 'goal',
  prompt: '恢复种子',
  sessionId: 'e2e-seed-session',
  goalDescription: '恢复种子',
  workspacePath: workspace,
});
seedStore.createRun({
  ...recoverSeed,
  status: 'running',
  plan: {
    id: 'plan-run-recover-seed',
    version: 1,
    summary: '中断恢复种子计划',
    acceptance: [],
    tasks: [
      {
        id: 'task-1',
        title: '中断的写入',
        description: '可能已产生副作用',
        agentRole: 'worker',
        dependsOn: [],
        status: 'running',
        attempts: 1,
        maxRetries: 1,
      },
    ],
    createdAt: seedNow,
  },
  approvedPlanVersion: 1,
  usage: {
    modelCalls: 1,
    retries: 0,
    consecutiveFailures: 0,
    startedAt: seedNow,
    lastProgressAt: seedNow,
  },
});

seedStore.createRun({
  ...seedRun,
  status: 'blocked',
  plan: {
    id: 'plan-run-failed-seed',
    version: 1,
    summary: '失败步骤种子计划',
    acceptance: seedCriteria,
    tasks: [
      {
        id: 'task-1',
        title: '生成结果',
        description: '生成 out/result.txt',
        agentRole: 'worker',
        dependsOn: [],
        status: 'failed',
        attempts: 2,
        maxRetries: 1,
        error: '模拟失败',
      },
    ],
    createdAt: seedNow,
  },
  approvedPlanVersion: 1,
  goal: { ...seedRun.goal, successCriteria: seedCriteria, status: 'blocked' },
  stopReason: {
    code: 'task_failed',
    message: '种子失败步骤',
    completed: [],
    verified: [],
    remaining: ['生成结果'],
    minimalNext: '重置失败步骤',
  },
});

// Completion contract + subgoal seed. The plan has no model tasks; approving
// it goes straight to verification, where the deterministic file check passes
// and the subgoal remains manual until an explicit noted review.
fs.mkdirSync(path.join(workspace, 'out'), { recursive: true });
fs.writeFileSync(path.join(workspace, 'out', 'seed-result.txt'), 'seed', 'utf8');

const contractSeed = createRunRecord({
  id: 'run-contract-seed',
  mode: 'goal',
  prompt: '契约与子目标',
  sessionId: 'e2e-contract-seed',
  goalDescription: '契约与子目标验收',
  workspacePath: workspace,
  contract: {
    outcome: '生成结果文件',
    verification: '文件存在且子目标经人工确认',
    constraints: ['不要修改工作区外文件'],
    boundaries: '仅工作区',
    stop_when: '权限不足或需要用户决定',
  },
  subgoals: ['人工确认结果符合预期', '人工确认结果符合预期'],
  successCriteria: [
    {
      id: 'crit-1',
      description: '种子结果文件存在',
      type: 'file_exists',
      path: 'out/seed-result.txt',
    },
  ],
});
seedStore.createRun({
  ...contractSeed,
  status: 'pending_approval',
  plan: {
    id: 'plan-run-contract-seed',
    version: 1,
    summary: '契约种子计划',
    acceptance: contractSeed.goal.successCriteria,
    tasks: [],
    createdAt: seedNow,
  },
  goal: { ...contractSeed.goal, status: 'pending_approval' },
});

// Command quality-gate seed: the first attempt creates a marker and exits 1;
// the retry sees the marker and exits 0. No model task is needed.
const commandSeed = createRunRecord({
  id: 'run-command-seed',
  mode: 'goal',
  prompt: '命令重试',
  sessionId: 'e2e-command-seed',
  goalDescription: '命令质量门重试',
  workspacePath: workspace,
  successCriteria: [
    {
      id: 'cmd-retry',
      description: '首次失败第二次通过',
      type: 'command',
      command:
        'if [ -f out/command-retry.flag ]; then exit 0; else touch out/command-retry.flag; exit 1; fi',
      retries: 1,
      retryDelayMs: 10,
      timeoutMs: 5000,
    },
  ],
});
seedStore.createRun({
  ...commandSeed,
  status: 'pending_approval',
  plan: {
    id: 'plan-run-command-seed',
    version: 1,
    summary: '命令重试种子计划',
    acceptance: commandSeed.goal.successCriteria,
    tasks: [],
    createdAt: seedNow,
  },
  goal: { ...commandSeed.goal, status: 'pending_approval' },
});

// G1 seed: approving goes straight to verification; the slow command keeps the
// run in the verifying status long enough for a planning entry to interrupt.
const verifyPlanningSeed = createRunRecord({
  id: 'run-verify-planning-seed',
  mode: 'goal',
  prompt: '验收中进入规划',
  sessionId: 'e2e-planning-verify',
  goalDescription: '验收中进入规划',
  workspacePath: workspace,
  successCriteria: [
    {
      id: 'crit-slow-cmd',
      description: '慢验收命令',
      type: 'command',
      command: 'sleep 8; test -f out/seed-result.txt',
      timeoutMs: 30000,
    },
  ],
});
seedStore.createRun({
  ...verifyPlanningSeed,
  status: 'pending_approval',
  plan: {
    id: 'plan-run-verify-planning-seed',
    version: 1,
    summary: '验收中进入规划种子计划',
    acceptance: verifyPlanningSeed.goal.successCriteria,
    tasks: [],
    createdAt: seedNow,
  },
  goal: { ...verifyPlanningSeed.goal, status: 'pending_approval' },
});

const child = spawn(process.execPath, ['server/cortex-core.mjs'], {
  cwd: repoRoot,
  env: {
    ...process.env,
    HOME: tempHome,
    CORTEX_PORT: String(port),
    CORTEX_ENGINE_ENTRY: mockPath,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
child.stdout.on('data', (chunk) => {
  serverLog += chunk.toString();
});
child.stderr.on('data', (chunk) => {
  serverLog += chunk.toString();
});

let exitCode = 0;
try {
  await waitFor(async () => {
    try {
      const health = await fetch(`${base}/health`);
      return health.ok;
    } catch {
      return false;
    }
  }, 'core health', 10_000);
  log('core ready');

  // 0) Startup recovery must pause an interrupted run and flag the step.
  const recoveredSeed = await getRun('run-recover-seed');
  assert.equal(recoveredSeed.status, 'paused');
  assert.equal(recoveredSeed.plan.tasks[0].status, 'pending');
  assert.equal(recoveredSeed.plan.tasks[0].needsRecheck, true);
  assert.equal(recoveredSeed.plan.tasks[0].attempts, 0);
  log('startup recovery pauses interrupted runs');

  // 1) Plan -> edit -> approve -> verify -> complete
  const firstId = await createRun('生成结果文件', 'e2e-first');
  const planned = await waitStatus(firstId, ['pending_approval'], 'initial plan');
  assert.equal(planned.plan.version, 1);
  assert.equal(planned.plan.tasks.length, 1);
  assert.equal(planned.plan.acceptance[0].type, 'file_exists');
  log('planned v1');

  const edited = await api(`/api/runs/${firstId}/plan`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      summary: '修改后的计划',
      tasks: [
        {
          id: planned.plan.tasks[0].id,
          title: '生成结果',
          description: '修改后的任务描述',
          dependsOn: [],
          maxRetries: 0,
        },
      ],
    }),
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  assert.equal(edited.data.run.plan.version, 2);
  assert.equal(edited.data.run.approvedPlanVersion, null);
  log('edited to v2');

  // 1a) A stale user-view plan version is rejected before any execution is
  //     started; it must not write approval/authorization or prompt the engine.
  const promptSnapshot = promptLogText();
  const staleApproval = await api(`/api/runs/${firstId}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ planVersion: 1, permissionMode: 'full' }),
  });
  assert.equal(staleApproval.status, 409, JSON.stringify(staleApproval.data));
  assert.equal(
    staleApproval.data.code,
    'stale_plan',
    JSON.stringify(staleApproval.data)
  );
  const afterStale = await getRun(firstId);
  assert.equal(afterStale.status, 'pending_approval');
  assert.equal(afterStale.approvedPlanVersion, null);
  assert.equal(afterStale.authorization, null);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(
    promptLogText(),
    promptSnapshot,
    'a stale approval must not prompt the mock engine'
  );
  assert.equal((await getRun(firstId)).status, 'pending_approval');
  log('stale user-view approval rejected without execution');

  const approved = await approveRun(firstId);
  assert.equal(approved.status, 200, JSON.stringify(approved.data));
  const completed = await waitStatus(firstId, ['completed', 'blocked', 'failed'], 'first run settle');
  assert.equal(completed.status, 'completed', JSON.stringify(completed.stopReason));
  assert.equal(completed.verification.status, 'passed');
  assert.equal(completed.goal.progress, 100);
  assert.equal(completed.approvedPlanVersion, 2);
  log('completed with passed acceptance');

  // 2) Tool success + failed acceptance must not complete the goal.
  const failingId = await createRun('失败验收', 'e2e-fail');
  const failingPlanned = await waitStatus(failingId, ['pending_approval'], 'failing plan');
  assert.equal(failingPlanned.plan.acceptance[0].path, 'out/missing.txt');
  const failingApprove = await approveRun(failingId);
  assert.equal(failingApprove.status, 200, JSON.stringify(failingApprove.data));
  const failingDone = await waitStatus(failingId, ['completed', 'blocked', 'failed'], 'failing settle');
  assert.equal(failingDone.status, 'blocked');
  assert.equal(failingDone.verification.status, 'failed');
  assert.equal(failingDone.stopReason.code, 'acceptance_failed');
  assert.ok(failingDone.reflections.some((item) => item.trigger === 'verification_failure'));
  log('failed acceptance blocks instead of completing');

  // 3) Cancel is terminal; stale resume must not restart it.
  const cancelId = await createRun('取消测试', 'e2e-cancel');
  await waitStatus(cancelId, ['pending_approval'], 'cancel plan');
  const cancelled = await api(`/api/runs/${cancelId}/cancel`, { method: 'POST' });
  assert.equal(cancelled.data.run.status, 'cancelled');
  const resume = await api(`/api/runs/${cancelId}/resume`, { method: 'POST' });
  assert.equal(resume.status, 409);
  assert.equal((await getRun(cancelId)).status, 'cancelled');
  log('cancel is terminal');

  // 4) Manual acceptance cannot complete without an explicit review.
  const manualId = await createRun('人工验收', 'e2e-manual');
  const manualPlanned = await waitStatus(manualId, ['pending_approval'], 'manual plan');
  assert.equal(manualPlanned.plan.acceptance[0].type, 'manual');
  const manualApprove = await approveRun(manualId);
  assert.equal(manualApprove.status, 200, JSON.stringify(manualApprove.data));
  const manualPending = await waitStatus(
    manualId,
    ['awaiting_review', 'completed', 'blocked'],
    'manual review gate'
  );
  assert.equal(manualPending.status, 'awaiting_review');
  assert.equal(manualPending.verification.status, 'manual');
  const review = await api(`/api/runs/${manualId}/review`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ approved: true, note: '人工确认' }),
  });
  assert.equal(review.status, 200, JSON.stringify(review.data));
  assert.equal(review.data.run.status, 'completed');
  assert.equal(review.data.run.verification.status, 'passed');
  log('manual acceptance requires explicit review');

  // 4b) Completion contract + subgoals are persisted and visible; the subgoal
  //     is a manual gate that cannot be approved without a note.
  const contractSeedRun = await getRun('run-contract-seed');
  assert.equal(contractSeedRun.contract.outcome, '生成结果文件');
  assert.equal(
    contractSeedRun.contract.verification,
    '文件存在且子目标经人工确认'
  );
  assert.equal(
    contractSeedRun.contract.stopWhen,
    '权限不足或需要用户决定'
  );
  assert.deepEqual(contractSeedRun.goal.contract, contractSeedRun.contract);
  assert.equal(contractSeedRun.subgoals.length, 1);
  assert.equal(contractSeedRun.subgoals[0].id, 'subgoal-1');
  assert.deepEqual(contractSeedRun.goal.subgoals, contractSeedRun.subgoals);
  const contractApprove = await approveRun('run-contract-seed');
  assert.equal(contractApprove.status, 200, JSON.stringify(contractApprove.data));
  const contractAwaiting = await waitStatus(
    'run-contract-seed',
    ['awaiting_review', 'completed', 'blocked'],
    'contract subgoal review gate'
  );
  assert.equal(contractAwaiting.status, 'awaiting_review');
  const subgoalCheck = (contractAwaiting.verification.checks || []).find(
    (check) => check.type === 'subgoal'
  );
  assert.ok(subgoalCheck, JSON.stringify(contractAwaiting.verification));
  assert.equal(subgoalCheck.id, 'subgoal-1');
  assert.equal(subgoalCheck.status, 'manual');
  const noNoteReview = await api('/api/runs/run-contract-seed/review', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ approved: true }),
  });
  assert.equal(noNoteReview.status, 400, JSON.stringify(noNoteReview.data));
  assert.equal((await getRun('run-contract-seed')).status, 'awaiting_review');
  const notedReview = await api('/api/runs/run-contract-seed/review', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ approved: true, note: '人工确认通过' }),
  });
  assert.equal(notedReview.status, 200, JSON.stringify(notedReview.data));
  assert.equal(notedReview.data.run.status, 'completed');
  assert.equal(notedReview.data.run.verification.status, 'passed');
  assert.ok(
    notedReview.data.run.verification.checks.some(
      (check) => check.type === 'subgoal' && check.status === 'passed'
    )
  );
  log('contract persisted; subgoal requires a noted manual review');

  // 4c) Command acceptance quality gate retries a failing attempt, then passes.
  const commandApprove = await approveRun('run-command-seed');
  assert.equal(commandApprove.status, 200, JSON.stringify(commandApprove.data));
  const commandDone = await waitStatus(
    'run-command-seed',
    ['completed', 'blocked', 'failed'],
    'command retry settle'
  );
  assert.equal(commandDone.status, 'completed', JSON.stringify(commandDone.stopReason));
  const commandCheck = (commandDone.verification.checks || []).find(
    (check) => check.id === 'cmd-retry'
  );
  assert.ok(commandCheck, JSON.stringify(commandDone.verification));
  assert.equal(commandCheck.status, 'passed');
  assert.equal(commandCheck.attempts, 2);
  assert.equal(commandCheck.exitCode, 0);
  assert.ok(Number.isFinite(commandCheck.durationMs));
  log('command acceptance retried a failed gate then passed');

  // 5) A failed step cannot be approved into a false completion; resetting it
  //    produces a runnable plan that can complete through real acceptance.
  const approveFailed = await approveRun('run-failed-seed');
  assert.equal(approveFailed.status, 409);
  const resetFailed = await api('/api/runs/run-failed-seed/plan', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ resetFailedTasks: true }),
  });
  assert.equal(resetFailed.status, 200, JSON.stringify(resetFailed.data));
  assert.equal(resetFailed.data.run.status, 'pending_approval');
  assert.equal(resetFailed.data.run.plan.tasks[0].status, 'pending');
  assert.equal(resetFailed.data.run.plan.tasks[0].attempts, 0);
  const approveReset = await approveRun('run-failed-seed');
  assert.equal(approveReset.status, 200, JSON.stringify(approveReset.data));
  const seedDone = await waitStatus(
    'run-failed-seed',
    ['completed', 'blocked', 'failed'],
    'reset failed run settle'
  );
  assert.equal(seedDone.status, 'completed');
  assert.equal(seedDone.verification.status, 'passed');
  log('failed step cannot be approved; reset recovers it');

  // 6) Cancelling during planning must not be revived by the late planner.
  const slowId = await createRun('慢计划', 'e2e-slow');
  await waitStatus(slowId, ['planning'], 'slow planning');
  const slowCancel = await api(`/api/runs/${slowId}/cancel`, { method: 'POST' });
  assert.equal(slowCancel.data.run.status, 'cancelled');
  await new Promise((resolve) => setTimeout(resolve, 6000));
  const stillCancelled = await getRun(slowId);
  assert.equal(stillCancelled.status, 'cancelled');
  assert.equal(stillCancelled.plan, null);
  log('late planner cannot revive a cancelled run');

  // -------------------------------------------------------------------------
  // G1: entering planning pauses the session's running/verifying goal
  // -------------------------------------------------------------------------
  const planningMode = (active, sessionId, profile = 'default') =>
    api('/api/runs/planning-mode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ active, sessionId, profile }),
    });

  // 7a) Entering planning while verification is pending pauses the goal; the
  //     aborted verifier cannot complete or restart it.
  const verifyApprove = await approveRun('run-verify-planning-seed');
  assert.equal(verifyApprove.status, 200, JSON.stringify(verifyApprove.data));
  const verifying = await waitStatus(
    'run-verify-planning-seed',
    ['verifying', 'completed', 'blocked', 'failed'],
    'verification pending'
  );
  assert.equal(verifying.status, 'verifying', JSON.stringify(verifying.stopReason));
  const enteredVerify = await planningMode(true, 'e2e-planning-verify');
  assert.equal(enteredVerify.status, 200, JSON.stringify(enteredVerify.data));
  assert.ok(enteredVerify.data.pausedRun, 'pausedRun expected');
  assert.equal(enteredVerify.data.pausedRun.status, 'paused');
  assert.ok(enteredVerify.data.pausedRun.planningHold, 'planningHold expected');
  assert.equal(enteredVerify.data.pausedRun.stopReason.code, 'paused_for_planning');
  assert.equal(enteredVerify.data.pausedRun.approvedPlanVersion, 1);
  // The aborted slow verification must never complete the run later.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const verifySettled = await getRun('run-verify-planning-seed');
  assert.equal(verifySettled.status, 'paused');
  assert.notEqual(verifySettled.status, 'completed');
  assert.equal(verifySettled.verification, null);
  log('entering planning while verifying pauses the goal; stale verifier cannot complete it');

  // 7b) Entering planning while an action is executing pauses only the same
  //     session+profile; another profile with the same session id and other
  //     sessions are untouched. Cross-profile creation is not blocked.
  const workProfile = await api('/api/profiles', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'work' }),
  });
  assert.equal(workProfile.status, 200, JSON.stringify(workProfile.data));

  const mainId = await createRun('慢执行', 'e2e-planning-main');
  await waitStatus(mainId, ['pending_approval'], 'main plan');
  const mainApprove = await approveRun(mainId);
  assert.equal(mainApprove.status, 200, JSON.stringify(mainApprove.data));
  await waitFor(async () => {
    const run = await getRun(mainId);
    return run?.status === 'running' && run?.plan?.tasks?.[0]?.status === 'running'
      ? run
      : null;
  }, 'main goal executing');

  const workCreate = await api(scopedPath('/api/runs', 'work'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode: 'goal',
      prompt: '生成结果文件',
      sessionId: 'e2e-planning-main',
      profile: 'work',
      workspacePath: workspace,
    }),
  });
  assert.equal(workCreate.status, 200, JSON.stringify(workCreate.data));
  const workId = workCreate.data.run.id;
  await waitStatus(workId, ['pending_approval'], 'work profile plan', 'work');
  const workApprove = await approveRun(workId, 'work');
  assert.equal(workApprove.status, 200, JSON.stringify(workApprove.data));
  const workDone = await waitStatus(
    workId,
    ['completed', 'blocked', 'failed'],
    'work profile settle',
    'work'
  );
  assert.equal(workDone.status, 'completed');

  const otherId = await createRun('生成结果文件', 'e2e-planning-other');
  await waitStatus(otherId, ['pending_approval'], 'other session plan');
  const otherApprove = await approveRun(otherId);
  assert.equal(otherApprove.status, 200, JSON.stringify(otherApprove.data));
  const otherDone = await waitStatus(
    otherId,
    ['completed', 'blocked', 'failed'],
    'other session settle'
  );
  assert.equal(otherDone.status, 'completed');

  const enteredMain = await planningMode(true, 'e2e-planning-main');
  assert.equal(enteredMain.status, 200, JSON.stringify(enteredMain.data));
  assert.ok(enteredMain.data.pausedRun, 'pausedRun expected');
  assert.equal(enteredMain.data.pausedRun.id, mainId);
  assert.equal(enteredMain.data.pausedRun.status, 'paused');
  assert.ok(enteredMain.data.pausedRun.planningHold);
  assert.equal(enteredMain.data.pausedRun.stopReason.code, 'paused_for_planning');
  // Same session, other profile / other sessions are not affected.
  assert.equal((await getRun(workId, 'work')).status, 'completed');
  assert.equal((await getRun(otherId)).status, 'completed');
  // The interrupted step settles to pending + needsRecheck; the completed
  // checkpoints and the approved plan version are kept.
  const mainPaused = await waitFor(async () => {
    const run = await getRun(mainId);
    return run?.plan?.tasks?.[0]?.status === 'pending' ? run : null;
  }, 'interrupted step settled');
  assert.equal(mainPaused.plan.tasks[0].needsRecheck, true);
  assert.equal(mainPaused.approvedPlanVersion, 1);
  // The slow worker was killed before writing; nothing may complete the run.
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.equal((await getRun(mainId)).status, 'paused');
  log('entering planning while executing pauses only the matching session+profile goal');

  // 7c) A racing/direct resume is refused while the session is in planning.
  const blockedResume = await api(`/api/runs/${mainId}/resume`, { method: 'POST' });
  assert.equal(blockedResume.status, 409, JSON.stringify(blockedResume.data));
  assert.match(blockedResume.data.error || '', /计划模式/);
  assert.equal((await getRun(mainId)).status, 'paused');

  // A racing approve of the held goal is refused too.
  const blockedApprove = await approveRun(mainId);
  assert.equal(blockedApprove.status, 409, JSON.stringify(blockedApprove.data));
  assert.match(blockedApprove.data.error || '', /计划模式/);
  log('resume/approve of the held goal is blocked while the session is in planning');

  // 7d) Exiting planning never auto-resumes; an explicit resume then works.
  const exitedMain = await planningMode(false, 'e2e-planning-main');
  assert.equal(exitedMain.status, 200, JSON.stringify(exitedMain.data));
  assert.ok(exitedMain.data.heldRun, 'heldRun expected after exit');
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const afterExit = await getRun(mainId);
  assert.equal(afterExit.status, 'paused');
  assert.ok(afterExit.planningHold, 'planningHold kept until explicit resume');
  const resumedMain = await api(`/api/runs/${mainId}/resume`, { method: 'POST' });
  assert.equal(resumedMain.status, 200, JSON.stringify(resumedMain.data));
  assert.equal(resumedMain.data.run.planningHold, null);
  const mainDone = await waitStatus(mainId, ['completed', 'blocked', 'failed'], 'main settle');
  assert.equal(mainDone.status, 'completed', JSON.stringify(mainDone.stopReason));
  log('exit never auto-resumes; explicit resume after exit completes the goal');

  // 7e) /计划 with text pauses the running goal and creates a plan run; the
  //     guard still blocks a second run while the plan run is active.
  const textGoalId = await createRun('慢执行', 'e2e-plan-text');
  await waitStatus(textGoalId, ['pending_approval'], 'text goal plan');
  const textApprove = await approveRun(textGoalId);
  assert.equal(textApprove.status, 200, JSON.stringify(textApprove.data));
  await waitFor(async () => {
    const run = await getRun(textGoalId);
    return run?.status === 'running' && run?.plan?.tasks?.[0]?.status === 'running'
      ? run
      : null;
  }, 'text goal executing');

  const planCreate = await api('/api/runs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode: 'plan',
      prompt: '慢执行计划新任务',
      sessionId: 'e2e-plan-text',
      workspacePath: workspace,
    }),
  });
  assert.equal(planCreate.status, 200, JSON.stringify(planCreate.data));
  assert.equal(planCreate.data.run.mode, 'plan');
  const planRunId = planCreate.data.run.id;
  assert.ok(planCreate.data.pausedRun, 'pausedRun expected');
  assert.equal(planCreate.data.pausedRun.id, textGoalId);
  assert.ok(planCreate.data.pausedRun.planningHold);
  assert.equal((await getRun(textGoalId)).status, 'paused');
  assert.equal((await getRun(textGoalId)).approvedPlanVersion, 1);

  const secondPlan = await api('/api/runs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode: 'plan',
      prompt: '再来一个计划',
      sessionId: 'e2e-plan-text',
      workspacePath: workspace,
    }),
  });
  assert.equal(secondPlan.status, 409, JSON.stringify(secondPlan.data));
  assert.equal(secondPlan.data.planningEntered, true);

  const plannedRun = await waitStatus(
    planRunId,
    ['pending_approval'],
    'new standalone plan'
  );
  assert.equal(plannedRun.plan.version, 1);
  // Approving the new standalone plan is never blocked by the held goal.
  const newApprove = await approveRun(planRunId);
  assert.equal(newApprove.status, 200, JSON.stringify(newApprove.data));
  // 7f) While the newly approved plan executes, exiting planning and resuming
  //     the held goal must be refused: one session+profile has one executor.
  await waitFor(async () => {
    const run = await getRun(planRunId);
    return run?.status === 'running' && run?.plan?.tasks?.[0]?.status === 'running'
      ? run
      : null;
  }, 'standalone plan executing');
  const exitedDuringPlan = await planningMode(false, 'e2e-plan-text');
  assert.equal(exitedDuringPlan.status, 200, JSON.stringify(exitedDuringPlan.data));
  assert.ok(exitedDuringPlan.data.heldRun, 'held goal expected after exit');
  const racedResume = await api(`/api/runs/${textGoalId}/resume`, {
    method: 'POST',
  });
  assert.equal(racedResume.status, 409, JSON.stringify(racedResume.data));
  assert.match(racedResume.data.error || '', /正在执行/);
  assert.equal((await getRun(textGoalId)).status, 'paused');
  const racedApprove = await approveRun(textGoalId);
  assert.equal(racedApprove.status, 409, JSON.stringify(racedApprove.data));
  assert.equal((await getRun(textGoalId)).status, 'paused');
  const newDone = await waitStatus(
    planRunId,
    ['completed', 'blocked', 'failed'],
    'new standalone plan settle'
  );
  assert.equal(newDone.status, 'completed', JSON.stringify(newDone.stopReason));
  // The original goal was not replaced, completed or restarted.
  const heldAfterPlan = await getRun(textGoalId);
  assert.equal(heldAfterPlan.status, 'paused');
  assert.equal(heldAfterPlan.goal.description, '慢执行');
  // After the standalone plan is terminal the held goal is explicitly
  // restorable and keeps its original text.
  const restoreHeld = await api(`/api/runs/${textGoalId}/resume`, {
    method: 'POST',
  });
  assert.equal(restoreHeld.status, 200, JSON.stringify(restoreHeld.data));
  assert.equal(restoreHeld.data.run.planningHold, null);
  assert.equal(restoreHeld.data.run.goal.description, '慢执行');
  const heldDone = await waitStatus(
    textGoalId,
    ['completed', 'blocked', 'failed'],
    'held goal settle'
  );
  assert.equal(heldDone.status, 'completed', JSON.stringify(heldDone.stopReason));
  log('/计划 with text pauses the goal, keeps the guard, rejects the concurrent resume, and restores the original goal');

  log('PASS');
} catch (error) {
  exitCode = 1;
  console.error('[e2e] FAIL', error);
  console.error(serverLog.slice(-4000));
} finally {
  try {
    child.kill('SIGTERM');
  } catch {}
  setTimeout(() => {
    try {
      child.kill('SIGKILL');
    } catch {}
  }, 1500).unref();
}

process.exit(exitCode);
