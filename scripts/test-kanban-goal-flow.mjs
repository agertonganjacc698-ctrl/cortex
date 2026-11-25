/**
 * K1 goal coordinator flow tests.
 *
 * Run: node --test scripts/test-kanban-goal-flow.mjs
 *
 * No model, process or network is used. The fake plan generator and the
 * test-only Run mutations simulate the normal Run API transitions; the
 * coordinator is only allowed to observe them.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createKanbanStore } from '../server/kanban-store.mjs';
import { createRunStore, appendPlanVersion } from '../server/run-store.mjs';
import {
  createKanbanGoalCoordinator,
  makeG2CompletedRunAuthorizer,
} from '../server/kanban-goal-coordinator.mjs';

const START = 1_700_000_000_000;

function iso() {
  return new Date().toISOString();
}

function setup(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-kanban-goal-flow-'));
  const runsDir = path.join(dir, 'runs');
  const stateDir = path.join(dir, 'board');
  const runStore = createRunStore(runsDir);
  let clock = START;
  let store = createKanbanStore({
    stateDir,
    now: () => clock,
  });
  const profiles = new Map([
    ['p1', { id: 'p1' }],
    ['p2', { id: 'p2' }],
  ]);

  const schedulePlanGeneration = (runId) => {
    const run = runStore.getRun(runId);
    if (!run || !['planning', 'draft'].includes(run.status)) return;
    const plan = {
      id: `plan-${runId}`,
      version: 1,
      summary: 'fake plan',
      assumptions: [],
      openQuestions: [],
      acceptance: run.goal?.successCriteria || [],
      tasks: [
        {
          id: 'task-1',
          title: 'do the work',
          description: 'fake step',
          status: 'pending',
          attempts: 0,
          dependsOn: [],
          maxRetries: 1,
        },
      ],
      createdAt: iso(),
    };
    runStore.updateRunIf(
      runId,
      (current) => ['planning', 'draft'].includes(current.status),
      {
        status: 'pending_approval',
        plan,
        planHistory: appendPlanVersion(run, plan, 'test plan'),
        approvedPlanVersion: null,
        authorization: null,
        verification: null,
        stopReason: null,
        error: null,
        goal: { ...run.goal, status: 'pending_approval' },
      }
    );
  };

  // Test double for the landed G2 signature:
  // checkRunAuthorization(run, { workspacePath }). The flow tests exercise the
  // real Core adapter (makeG2CompletedRunAuthorizer) below so the argument
  // shape is covered, not just the stub logic.
  const defaultCheckRunAuthorization = (run, { workspacePath } = {}) => {
    const authorization = run?.authorization;
    if (!authorization) {
      return { ok: false, reason: 'missing authorization' };
    }
    if (Number(authorization.planVersion) !== Number(run.plan?.version)) {
      return { ok: false, reason: 'authorization plan version mismatch' };
    }
    if (!['ask', 'smart', 'full'].includes(authorization.permissionMode)) {
      return { ok: false, reason: 'authorization permission mode is missing' };
    }
    if (!authorization.workspacePath) {
      return { ok: false, reason: 'authorization workspace is not bound' };
    }
    if (
      path.resolve(authorization.workspacePath) !==
      path.resolve(String(workspacePath || ''))
    ) {
      return { ok: false, reason: 'authorization workspace mismatch' };
    }
    return { ok: true };
  };
  const authorizeCompletedRun =
    options.authorizeCompletedRun === undefined
      ? makeG2CompletedRunAuthorizer(defaultCheckRunAuthorization)
      : options.authorizeCompletedRun;

  const makeCoordinator = () =>
    createKanbanGoalCoordinator({
      store,
      runStore,
      boardProfileId: 'board',
      resolveProfile: (id) => {
        const profile = profiles.get(id);
        if (!profile) throw new Error(`unknown profile ${id}`);
        return profile;
      },
      schedulePlanGeneration,
      authorizeCompletedRun,
      now: () => clock,
    });

  let coordinator = makeCoordinator();

  const reopenStore = () => {
    store.close();
    store = createKanbanStore({ stateDir, now: () => clock });
    coordinator = makeCoordinator();
    return coordinator;
  };

  t.after(() => {
    try {
      store.close();
    } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });

  return {
    dir,
    runStore,
    profiles,
    get store() {
      return store;
    },
    get coordinator() {
      return coordinator;
    },
    makeCoordinator,
    reopenStore,
    advance(ms) {
      clock += ms;
    },
  };
}

function createGoal(t, options = {}) {
  const {
    store,
    runStore,
  } = t;
  const workspaceDir = fs.mkdtempSync(path.join(t.dir, 'workspace-'));
  const task = store.createTask({
    title: options.title || 'goal card',
    body: options.body || 'do the thing',
    assignee: options.assignee || 'p1',
    goal_mode: true,
    goal_acceptance: options.acceptance || ['the artifact exists'],
    workspace_kind: 'dir',
    workspace_path: workspaceDir,
  });
  const claimed = store.claim(task.id, {
    owner: options.owner || 'dispatcher-test',
    ttlMs: 60_000,
  });
  assert.equal(claimed.status, 'running');
  return { task: claimed, workspace: workspaceDir };
}

function ensureRun(t, taskId, workspace) {
  return t.coordinator.ensureGoalRun(taskId, workspace, {
    owner: t.store.getTask(taskId)?.claim_lock || null,
  });
}

/** Simulate the normal Run approve endpoint + successful execution/evaluation. */
function approveAndComplete(runStore, runId, { verificationStatus = 'passed' } = {}) {
  let run = runStore.getRun(runId);
  assert.ok(run?.plan, 'run plan must exist before approval');
  const plan = run.plan;
  const checks =
    verificationStatus === 'manual'
      ? [
          {
            id: 'manual-1',
            description: 'manual acceptance',
            type: 'manual',
            status: 'manual',
            expected: 'human confirms',
            actual: 'pending human review',
          },
        ]
      : [
          {
            id: 'check-1',
            description: 'artifact exists',
            type: 'file_exists',
            status: 'passed',
            expected: 'exists',
            actual: 'exists',
          },
        ];
  const verification = {
    at: iso(),
    status: verificationStatus,
    checks,
    passed: checks.filter((check) => check.status === 'passed').length,
    failed: checks.filter((check) => check.status === 'failed').length,
    manual: checks.filter((check) => check.status === 'manual').length,
  };
  const status =
    verificationStatus === 'manual'
      ? 'awaiting_review'
      : verificationStatus === 'failed'
        ? 'blocked'
        : 'completed';
  run = runStore.updateRun(runId, {
    status,
    approvedPlanVersion: plan.version,
    authorization: {
      approvedAt: iso(),
      planVersion: plan.version,
      approvedBy: 'user',
      permissionMode: 'ask',
      workspacePath: run.workspacePath,
    },
    plan: {
      ...plan,
      tasks: plan.tasks.map((step) => ({
        ...step,
        status: verificationStatus === 'failed' ? 'failed' : 'completed',
        attempts: 1,
        error: verificationStatus === 'failed' ? 'acceptance failed' : null,
      })),
    },
    verification,
    ...(status === 'completed'
      ? { goal: { ...run.goal, status: 'completed', progress: 100 } }
      : {}),
    stopReason:
      status === 'completed'
        ? {
            code: 'completed',
            message: 'goal completed',
            completed: [],
            verified: [],
            remaining: [],
            minimalNext: '',
          }
        : status === 'awaiting_review'
          ? {
              code: 'manual_review_required',
              message: 'manual acceptance required',
              completed: [],
              verified: [],
              remaining: ['manual acceptance'],
              minimalNext: 'review',
            }
          : {
              code: 'acceptance_failed',
              message: 'acceptance failed',
              completed: [],
              verified: [],
              remaining: ['artifact exists'],
              minimalNext: 'fix and retry',
            },
  });
  return run;
}

test('production G2 adapter calls checkRunAuthorization(run, { workspacePath })', () => {
  const calls = [];
  const run = { id: 'run-adapter', status: 'completed' };
  const gate = makeG2CompletedRunAuthorizer((receivedRun, options) => {
    calls.push({ run: receivedRun, options });
    return { ok: true };
  });
  assert.ok(gate);
  assert.deepEqual(gate(run, '/tmp/bound-workspace'), { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].run, run);
  assert.deepEqual(calls[0].options, { workspacePath: '/tmp/bound-workspace' });

  // Production fail-closed path: no G2 checker means no authorizer.
  assert.equal(makeG2CompletedRunAuthorizer(null), null);
  assert.equal(makeG2CompletedRunAuthorizer(undefined), null);
});

test('goal card waits for explicit permission, then completes from the Run', (t) => {
  const ctx = setup(t);
  const { runStore } = ctx;
  const { task, workspace } = createGoal(ctx);
  const first = ensureRun(ctx, task.id, workspace);
  const runId = first.run.id;

  // Fake plan generation parked the Run at pending_approval. The coordinator
  // must map that to a blocked/actionable card and must not complete it.
  let card = ctx.coordinator.syncTask(task.id);
  assert.equal(card.status, 'blocked');
  assert.equal(card.goal_state, 'pending_approval');
  assert.equal(card.goal_run_id, runId);
  assert.equal(card.claim_lock, null);
  assert.throws(
    () => ctx.store.complete(task.id, { summary: 'agent says done' }),
    (error) => error?.code === 'goal_requires_evaluation'
  );
  assert.throws(
    () => ctx.store.moveTask(task.id, 'done'),
    (error) => error?.code === 'goal_requires_evaluation'
  );
  assert.equal(ctx.store.getTask(task.id).status, 'blocked');

  // Repeated spawn before approval reuses the same Run.
  const again = ctx.coordinator.ensureGoalRun(task.id, workspace, { owner: null });
  assert.equal(again.run.id, runId);
  assert.equal(again.reused, true);
  assert.equal(runStore.loadRuns().runs.length, 1);

  // No execution happened simply because the card was spawned.
  assert.equal(runStore.getRun(runId).status, 'pending_approval');

  approveAndComplete(runStore, runId, { verificationStatus: 'passed' });
  card = ctx.coordinator.syncTask(task.id);
  assert.equal(card.status, 'done');
  assert.equal(card.goal_state, 'completed');
  assert.equal(card.goal_plan_version, 1);
  assert.ok(card.result.includes('验收'));
  assert.equal(ctx.store.getTask(task.id).claim_lock, null);

  // Idempotent: another sync does not duplicate the completion event.
  const completedEvents = () =>
    ctx.store.events(task.id).filter((event) => event.kind === 'goal_completed');
  assert.equal(completedEvents().length, 1);
  ctx.coordinator.syncTask(task.id);
  assert.equal(completedEvents().length, 1);
  assert.equal(runStore.loadRuns().runs.length, 1);
});

test('failed acceptance never completes; retry reuses the same Run across restart', (t) => {
  const ctx = setup(t);
  const { runStore } = ctx;
  const { task, workspace } = createGoal(ctx, { title: 'failing goal' });
  const runId = ensureRun(ctx, task.id, workspace).run.id;
  approveAndComplete(runStore, runId, { verificationStatus: 'failed' });

  let card = ctx.coordinator.syncTask(task.id);
  assert.equal(card.status, 'blocked');
  assert.equal(card.goal_state, 'blocked');
  assert.equal(card.goal_run_id, runId);
  assert.notEqual(card.status, 'done');

  // Restart: reopen the board DB and use a fresh coordinator/run store view.
  card = ctx.reopenStore().syncTask(task.id);
  assert.equal(card.goal_run_id, runId);
  assert.equal(card.goal_acceptance.length, 1);

  const retried = ctx.coordinator.retryGoal(task.id);
  assert.equal(retried.action, 'reset_failed');
  assert.equal(retried.run.id, runId, 'retry must not create a competing Run');
  assert.equal(runStore.loadRuns().runs.length, 1);
  assert.equal(retried.run.status, 'pending_approval');
  assert.equal(retried.run.approvedPlanVersion, null);
  assert.equal(retried.task.goal_state, 'pending_approval');
  assert.equal(retried.task.status, 'blocked');
  assert.ok(
    ctx.store.events(task.id).some((event) => event.kind === 'goal_retry')
  );

  // A second retry while waiting for approval is idempotent, still one Run.
  const second = ctx.coordinator.retryGoal(task.id);
  assert.equal(second.action, 'awaiting_approval');
  assert.equal(second.run.id, runId);
  assert.equal(runStore.loadRuns().runs.length, 1);

  assert.throws(
    () => ctx.store.complete(task.id, { summary: 'still not verified' }),
    (error) => error?.code === 'goal_requires_evaluation'
  );
});

test('manual acceptance maps to review and completes only after explicit review', (t) => {
  const ctx = setup(t);
  const { runStore } = ctx;
  const { task, workspace } = createGoal(ctx, { title: 'manual goal' });
  const runId = ensureRun(ctx, task.id, workspace).run.id;
  approveAndComplete(runStore, runId, { verificationStatus: 'manual' });

  let card = ctx.coordinator.syncTask(task.id);
  assert.equal(card.status, 'review');
  assert.equal(card.goal_state, 'awaiting_review');
  assert.equal(card.goal_verification.status, 'manual');
  assert.throws(
    () => ctx.store.complete(task.id, { summary: 'review worker says yes' }),
    (error) => error?.code === 'goal_requires_evaluation'
  );
  assert.throws(
    () => ctx.store.requestReview(task.id, { summary: 'fake review' }),
    (error) => error?.code === 'goal_requires_evaluation'
  );

  // Retry cannot bypass manual review.
  const retried = ctx.coordinator.retryGoal(task.id);
  assert.equal(retried.action, 'manual_review_pending');
  assert.equal(ctx.store.getTask(task.id).status, 'review');

  // Explicit Run review closes the manual check and completes the Run.
  const run = runStore.getRun(runId);
  runStore.updateRun(runId, {
    status: 'completed',
    verification: {
      ...run.verification,
      status: 'passed',
      checks: run.verification.checks.map((check) => ({
        ...check,
        status: 'passed',
        actual: 'human approved',
      })),
      passed: 1,
      failed: 0,
      manual: 0,
    },
    goal: { ...run.goal, status: 'completed', progress: 100 },
    review: { approved: true, note: 'looks right', at: iso(), by: 'user' },
  });
  card = ctx.coordinator.syncTask(task.id);
  assert.equal(card.status, 'done');
  assert.equal(card.goal_state, 'completed');
});

test('identity mismatch or unauthorized completion is blocked, never done', (t) => {
  const ctx = setup(t);
  const { runStore } = ctx;
  const { task, workspace } = createGoal(ctx, { title: 'identity goal' });
  const runId = ensureRun(ctx, task.id, workspace).run.id;

  // Completed Run with valid evidence but forged Profile.
  approveAndComplete(runStore, runId, { verificationStatus: 'passed' });
  runStore.updateRun(runId, { profileId: 'p2' });
  let card = ctx.coordinator.syncTask(task.id);
  assert.notEqual(card.status, 'done');
  assert.equal(card.goal_state, 'invalid_completion');
  assert.match(card.last_failure_error, /Profile/);

  // Restore identity but remove authorization: still not done.
  runStore.updateRun(runId, { profileId: 'p1', authorization: null });
  card = ctx.coordinator.syncTask(task.id);
  assert.notEqual(card.status, 'done');
  assert.equal(card.goal_state, 'invalid_completion');
  assert.match(card.last_failure_error, /authorization/);

  // Wrong workspace is rejected as well.
  runStore.updateRun(runId, {
    authorization: {
      approvedAt: iso(),
      planVersion: runStore.getRun(runId).plan.version,
      approvedBy: 'user',
    },
    workspacePath: fs.mkdtempSync(path.join(ctx.dir, 'other-workspace-')),
  });
  card = ctx.coordinator.syncTask(task.id);
  assert.notEqual(card.status, 'done');
  assert.equal(card.goal_state, 'invalid_completion');
  assert.match(card.last_failure_error, /workspace/);

  assert.throws(
    () => ctx.store.complete(task.id, { summary: 'fake' }),
    (error) => error?.code === 'goal_requires_evaluation'
  );
});

test('reopen is idempotent, keeps history and creates one live replacement', (t) => {
  const ctx = setup(t);
  const { runStore } = ctx;
  const { task, workspace } = createGoal(ctx, { title: 'reopen goal' });
  const firstRunId = ensureRun(ctx, task.id, workspace).run.id;
  approveAndComplete(runStore, firstRunId, { verificationStatus: 'passed' });
  let card = ctx.coordinator.syncTask(task.id);
  assert.equal(card.status, 'done');

  const reopened = ctx.coordinator.reopenGoal(task.id, { reason: 'redo it' });
  assert.equal(reopened.reopened, true);
  assert.equal(reopened.previousRunId, firstRunId);
  assert.ok(reopened.run);
  assert.notEqual(reopened.run.id, firstRunId);
  assert.equal(reopened.task.status, 'blocked');
  assert.equal(reopened.task.goal_state, 'pending_approval');
  assert.equal(runStore.loadRuns().runs.length, 2);

  const second = ctx.coordinator.reopenGoal(task.id, { reason: 'again' });
  assert.equal(second.reopened, false);
  assert.equal(second.run.id, reopened.run.id);
  assert.equal(runStore.loadRuns().runs.length, 2);
  assert.equal(ctx.store.getTask(task.id).goal_run_id, reopened.run.id);

  // The replacement waits for explicit approval again.
  assert.equal(runStore.getRun(reopened.run.id).status, 'pending_approval');
  assert.notEqual(ctx.store.getTask(task.id).status, 'done');
});

test('completed status with passing verification but old authorization is rejected', (t) => {
  const ctx = setup(t);
  const { runStore } = ctx;
  const { task, workspace } = createGoal(ctx, { title: 'old authorization goal' });
  const runId = ensureRun(ctx, task.id, workspace).run.id;
  approveAndComplete(runStore, runId, { verificationStatus: 'passed' });

  // Pre-G2 record: plan version only, no permission mode or workspace binding.
  runStore.updateRun(runId, {
    authorization: {
      approvedAt: iso(),
      planVersion: 1,
      approvedBy: 'user',
    },
  });

  let card = ctx.coordinator.syncTask(task.id);
  assert.notEqual(card.status, 'done');
  assert.equal(card.goal_state, 'invalid_completion');
  assert.match(card.last_failure_error, /authorization/i);
  assert.equal(
    ctx.store.events(task.id).filter((event) => event.kind === 'goal_completed')
      .length,
    0,
    'the gate runs before any completion receipt'
  );

  // Repeated sync cannot turn the old record into a completed card.
  card = ctx.coordinator.syncTask(task.id);
  assert.notEqual(card.status, 'done');

  // A G2-shaped authorization for the same plan/workspace can complete it.
  const run = runStore.getRun(runId);
  runStore.updateRun(runId, {
    authorization: {
      approvedAt: iso(),
      planVersion: run.plan.version,
      approvedBy: 'user',
      permissionMode: 'ask',
      workspacePath: run.workspacePath,
    },
  });
  card = ctx.coordinator.syncTask(task.id);
  assert.equal(card.status, 'done');
  assert.equal(card.goal_state, 'completed');
});

test('missing G2 authorization validator fails closed', (t) => {
  const ctx = setup(t, { authorizeCompletedRun: null });
  const { runStore } = ctx;
  const { task, workspace } = createGoal(ctx, { title: 'missing validator goal' });
  const runId = ensureRun(ctx, task.id, workspace).run.id;
  approveAndComplete(runStore, runId, { verificationStatus: 'passed' });

  const card = ctx.coordinator.syncTask(task.id);
  assert.notEqual(card.status, 'done');
  assert.equal(card.goal_state, 'invalid_completion');
  assert.match(card.last_failure_error, /validator|not configured|authorization/i);
  assert.equal(
    ctx.store.events(task.id).filter((event) => event.kind === 'goal_completed')
      .length,
    0,
    'completion is never receipted without the G2 gate'
  );
});

test('ordinary cards keep the existing create/claim/complete flow', (t) => {
  const ctx = setup(t);
  const { runStore } = ctx;
  const task = ctx.store.createTask({ title: 'ordinary card', assignee: 'p1' });
  assert.equal(task.goal_mode, 0);
  assert.equal(task.goal_run_id, null);
  assert.deepEqual(task.goal_acceptance, []);

  const claimed = ctx.store.claim(task.id, { owner: 'ordinary-worker' });
  assert.equal(claimed.status, 'running');
  const done = ctx.store.complete(task.id, {
    owner: 'ordinary-worker',
    summary: 'ordinary done',
  });
  assert.equal(done.status, 'done');
  assert.equal(runStore.loadRuns().runs.length, 0);
});
