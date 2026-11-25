/**
 * Kanban goal-run store tests.
 *
 * Run: node --test scripts/test-kanban-goal.mjs
 *
 * Every test uses an isolated temp stateDir and an injected clock. No worker
 * process, network request or Run executor is involved.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  createKanbanStore,
  KanbanError,
  KANBAN_SCHEMA_VERSION,
  DEFAULT_CLAIM_TTL_MS,
} from '../server/kanban-store.mjs';

const START = 1_700_000_000_000;

function makeClock(start = START) {
  return {
    value: start,
    now() {
      return this.value;
    },
    advance(ms) {
      this.value += ms;
      return this.value;
    },
  };
}

function setup(t, options = {}) {
  const dir = options.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-kanban-goal-'));
  const clock = options.clock ?? makeClock(options.start);
  const store = createKanbanStore({ stateDir: dir, now: () => clock.value });
  t.after(() => {
    try {
      store.close();
    } catch {
      // Best-effort cleanup.
    }
    if (!options.keepDir) fs.rmSync(dir, { recursive: true, force: true });
  });
  return { store, dir, clock };
}

function createGoal(store, overrides = {}) {
  return store.createTask({
    title: 'goal card',
    assignee: 'impl-profile',
    goal_mode: true,
    goal_acceptance: [
      { description: 'tests pass', type: 'command', command: 'node --test' },
    ],
    workspace_kind: 'worktree',
    ...overrides,
  });
}

function workspaceFor(store, task) {
  return path.join(store.worktreeRoot, task.id);
}

function throwsCode(code) {
  return (error) => error instanceof KanbanError && error.code === code;
}

const PASSED_VERIFICATION = {
  status: 'passed',
  checks: [
    { id: 'check-1', status: 'passed' },
    { id: 'check-2', status: 'passed' },
  ],
};

function assertGoalDefaults(task) {
  assert.equal(task.goal_run_id, null);
  assert.equal(task.goal_run_profile, null);
  assert.equal(task.goal_workspace_path, null);
  assert.deepEqual(task.goal_acceptance, []);
  assert.equal(task.goal_state, null);
  assert.equal(task.goal_plan_version, null);
  assert.equal(task.goal_verification, null);
  assert.equal(task.goal_generation, 0);
}

// ---------------------------------------------------------------------------
// Ordinary cards keep working
// ---------------------------------------------------------------------------

test('ordinary cards keep goal defaults and still create/claim/complete', (t) => {
  const { store, clock } = setup(t);

  const task = store.createTask({ title: 'ordinary card', assignee: 'worker' });
  assert.equal(task.goal_mode, 0);
  assertGoalDefaults(task);

  const claimed = store.claim(task.id, { owner: 'worker-1', ttlMs: 60_000 });
  assert.equal(claimed.status, 'running');
  assert.equal(claimed.claim_lock, 'worker-1');
  assertGoalDefaults(claimed);

  clock.advance(1_000);
  const done = store.complete(task.id, {
    owner: 'worker-1',
    summary: 'shipped',
    result: 'ordinary result',
  });
  assert.equal(done.status, 'done');
  assert.equal(done.result, 'ordinary result');
  assertGoalDefaults(done);

  const [listed] = store.listTasks();
  assert.equal(listed.id, task.id);
  assertGoalDefaults(listed);
  const [withoutLinks] = store.listTasks({ withLinks: false });
  assertGoalDefaults(withoutLinks);
});

// ---------------------------------------------------------------------------
// Goal card creation
// ---------------------------------------------------------------------------

test('goal creation requires acceptance and an explicit assignee', (t) => {
  const { store } = setup(t);

  assert.throws(
    () => store.createTask({ title: 'no acceptance', assignee: 'impl-profile', goal_mode: true }),
    throwsCode('invalid_goal_acceptance')
  );
  assert.throws(
    () =>
      store.createTask({
        title: 'empty acceptance',
        assignee: 'impl-profile',
        goal_mode: true,
        goal_acceptance: [],
      }),
    throwsCode('invalid_goal_acceptance')
  );
  assert.throws(
    () =>
      store.createTask({
        title: 'no assignee',
        goal_mode: true,
        goal_acceptance: ['criterion'],
      }),
    (error) =>
      error instanceof KanbanError &&
      error.code === 'invalid_input' &&
      error.details?.field === 'assignee'
  );
  assert.equal(store.listTasks().length, 0);
});

test('goal acceptance is stored verbatim, deep-copied and read back', (t) => {
  const { store } = setup(t);

  const acceptance = [
    { description: 'tests pass', type: 'command', command: 'node --test' },
    'a plain string criterion',
    { description: 'file exists', type: 'file_exists', path: 'out.txt', nested: { a: [1, 2] } },
  ];
  const task = store.createTask({
    title: 'acceptance card',
    assignee: 'impl-profile',
    goal_mode: true,
    goal_acceptance: acceptance,
  });

  assert.equal(task.goal_mode, 1);
  assert.deepEqual(task.goal_acceptance, acceptance);
  assert.equal(task.goal_generation, 0);
  assert.equal(task.goal_run_id, null);
  assert.equal(task.goal_state, null);

  // The returned array is a fresh parse; mutating it cannot change the card.
  acceptance[0].description = 'mutated after create';
  acceptance[1] = 'also mutated';
  const reloaded = store.getTask(task.id);
  assert.deepEqual(reloaded.goal_acceptance, [
    { description: 'tests pass', type: 'command', command: 'node --test' },
    'a plain string criterion',
    { description: 'file exists', type: 'file_exists', path: 'out.txt', nested: { a: [1, 2] } },
  ]);

  // Alternate input keys are accepted for API/UI compatibility.
  const camel = store.createTask({
    title: 'camel acceptance',
    assignee: 'impl-profile',
    goal_mode: true,
    goalAcceptance: ['camel criterion'],
  });
  assert.deepEqual(camel.goal_acceptance, ['camel criterion']);
  const success = store.createTask({
    title: 'success criteria',
    assignee: 'impl-profile',
    goal_mode: true,
    successCriteria: ['success criterion'],
  });
  assert.deepEqual(success.goal_acceptance, ['success criterion']);
});

// ---------------------------------------------------------------------------
// Agents cannot fake goal success
// ---------------------------------------------------------------------------

test('goal cards reject complete/review/changes/done moves', (t) => {
  const { store } = setup(t);
  const task = createGoal(store);

  assert.throws(
    () => store.complete(task.id, { owner: 'anyone', force: true }),
    throwsCode('goal_requires_evaluation')
  );
  assert.throws(
    () => store.moveTask(task.id, 'done'),
    throwsCode('goal_requires_evaluation')
  );
  assert.throws(
    () => store.moveTask(task.id, 'review'),
    throwsCode('goal_requires_evaluation')
  );
  assert.throws(
    () => store.moveTask(task.id, 'todo'),
    throwsCode('goal_managed')
  );
  assert.throws(
    () => store.moveTask(task.id, 'blocked'),
    throwsCode('goal_managed')
  );
  assert.throws(
    () => store.requestReview(task.id, { summary: 'looks done' }),
    throwsCode('goal_requires_evaluation')
  );
  assert.throws(
    () => store.requestChanges(task.id, { reason: 'nope' }),
    throwsCode('goal_requires_evaluation')
  );

  const current = store.getTask(task.id);
  assert.equal(current.status, 'ready');
  assert.notEqual(current.status, 'done');
  assert.equal(current.completed_at, null);

  // Archiving remains an explicit operator action.
  const archived = store.moveTask(task.id, 'archived');
  assert.equal(archived.status, 'archived');
  assert.equal(archived.goal_mode, 1);
});

// ---------------------------------------------------------------------------
// linkGoalRun
// ---------------------------------------------------------------------------

test('linkGoalRun is idempotent and rejects conflicting runs/profiles', (t) => {
  const { store, clock } = setup(t);
  const task = createGoal(store);
  const workspacePath = workspaceFor(store, task);

  const first = store.linkGoalRun(task.id, {
    runId: 'run-1',
    profile: 'impl-profile',
    workspacePath,
  });
  assert.equal(first.linked, true);
  assert.equal(first.reused, false);
  assert.equal(first.replaced, false);
  assert.equal(first.previousRunId, null);
  assert.equal(first.task.goal_run_id, 'run-1');
  assert.equal(first.task.goal_run_profile, 'impl-profile');
  assert.equal(first.task.goal_workspace_path, workspacePath);
  assert.equal(first.task.goal_state, 'planning');
  assert.equal(first.task.goal_generation, 1);
  assert.equal(first.task.status, 'ready', 'linking never changes board status');

  const linkedEvents = () =>
    store.events(task.id).filter((event) => event.kind === 'goal_run_linked');
  assert.equal(linkedEvents().length, 1);

  clock.advance(10);
  const second = store.linkGoalRun(task.id, {
    runId: 'run-1',
    profile: 'impl-profile',
    workspacePath,
  });
  assert.equal(second.reused, true);
  assert.equal(second.linked, false);
  assert.equal(second.replaced, false);
  assert.equal(second.previousRunId, 'run-1');
  assert.equal(second.task.goal_generation, 1, 'idempotent relink does not bump generation');
  assert.equal(linkedEvents().length, 1, 'idempotent relink adds no event');

  assert.throws(
    () =>
      store.linkGoalRun(task.id, {
        runId: 'run-2',
        profile: 'impl-profile',
        workspacePath,
      }),
    (error) =>
      error instanceof KanbanError &&
      error.code === 'goal_run_conflict' &&
      error.details?.taskId === task.id &&
      error.details?.runId === 'run-2' &&
      error.details?.existingRunId === 'run-1'
  );
  assert.throws(
    () =>
      store.linkGoalRun(task.id, {
        runId: 'run-1',
        profile: 'other-profile',
        workspacePath,
      }),
    throwsCode('goal_profile_mismatch')
  );
  assert.throws(
    () => store.linkGoalRun('t_missing', { runId: 'r', profile: 'p', workspacePath }),
    throwsCode('unknown_task')
  );
  const ordinary = store.createTask({ title: 'ordinary' });
  assert.throws(
    () => store.linkGoalRun(ordinary.id, { runId: 'r', profile: 'p', workspacePath }),
    throwsCode('not_goal_card')
  );
  // Owner mismatch only applies to a live claim on the card.
  store.claim(task.id, { owner: 'lane-owner', ttlMs: 60_000 });
  assert.throws(
    () =>
      store.linkGoalRun(task.id, {
        runId: 'run-1',
        profile: 'impl-profile',
        workspacePath,
        owner: 'wrong-owner',
      }),
    throwsCode('owner_mismatch')
  );
  const sameOwner = store.linkGoalRun(task.id, {
    runId: 'run-1',
    profile: 'impl-profile',
    workspacePath,
    owner: 'lane-owner',
  });
  assert.equal(sameOwner.reused, true);
  assert.equal(sameOwner.task.goal_generation, 1);
});

// ---------------------------------------------------------------------------
// updateGoalRunState
// ---------------------------------------------------------------------------

test('updateGoalRunState maps Run states, preserves verification and is idempotent', (t) => {
  const { store, clock } = setup(t);
  const task = createGoal(store);
  const workspacePath = workspaceFor(store, task);
  store.linkGoalRun(task.id, {
    runId: 'run-1',
    profile: 'impl-profile',
    workspacePath,
  });

  const eventCount = () => store.events(task.id).length;

  // pending_approval -> blocked / needs_input
  const beforePending = eventCount();
  const pending = store.updateGoalRunState(task.id, {
    runId: 'run-1',
    runStatus: 'pending_approval',
    state: 'pending_approval',
    status: 'blocked',
    blockKind: 'needs_input',
    blockSticky: true,
    blockedFrom: 'ready',
  });
  assert.equal(pending.status, 'blocked');
  assert.equal(pending.goal_state, 'pending_approval');
  assert.equal(pending.block_kind, 'needs_input');
  assert.equal(pending.block_sticky, 1);
  assert.equal(pending.blocked_from, 'ready');
  assert.equal(eventCount(), beforePending + 1);

  // Exact repeat is idempotent: no duplicate event.
  const afterPending = eventCount();
  store.updateGoalRunState(task.id, {
    runId: 'run-1',
    runStatus: 'pending_approval',
    state: 'pending_approval',
    status: 'blocked',
    blockKind: 'needs_input',
    blockSticky: true,
    blockedFrom: 'ready',
  });
  assert.equal(eventCount(), afterPending);

  // paused -> blocked / needs_input with an error
  const paused = store.updateGoalRunState(task.id, {
    runId: 'run-1',
    runStatus: 'paused',
    state: 'paused',
    status: 'blocked',
    blockKind: 'needs_input',
    blockSticky: true,
    blockedFrom: 'ready',
    error: 'paused by user',
  });
  assert.equal(paused.status, 'blocked');
  assert.equal(paused.goal_state, 'paused');
  assert.equal(paused.last_failure_error, 'paused by user');

  // awaiting_review -> review / manual lane. Verification is persisted.
  const verification = {
    status: 'passed',
    checks: [{ id: 'only', status: 'passed' }],
  };
  const review = store.updateGoalRunState(task.id, {
    runId: 'run-1',
    runStatus: 'awaiting_review',
    state: 'awaiting_review',
    status: 'review',
    blockKind: null,
    blockSticky: 0,
    blockedFrom: null,
    error: null,
    planVersion: 1,
    verification,
  });
  assert.equal(review.status, 'review');
  assert.equal(review.goal_state, 'awaiting_review');
  assert.deepEqual(review.goal_verification, verification);
  assert.equal(review.goal_plan_version, 1);
  assert.equal(review.claim_lock, null);
  assert.equal(review.block_kind, null);

  // A later state change without `verification` must not erase it.
  const stillReview = store.updateGoalRunState(task.id, {
    runId: 'run-1',
    runStatus: 'awaiting_review',
    state: 'awaiting_review',
    planVersion: 2,
  });
  assert.deepEqual(stillReview.goal_verification, verification);
  assert.equal(stillReview.goal_plan_version, 2);

  // running -> claim lease, no synthesized task_run row.
  const running = store.updateGoalRunState(task.id, {
    runId: 'run-1',
    runStatus: 'running',
    state: 'running',
    status: 'running',
    claimOwner: 'goal:run-1',
  });
  assert.equal(running.status, 'running');
  assert.equal(running.goal_state, 'running');
  assert.equal(running.claim_lock, 'goal:run-1');
  assert.equal(running.claim_expires, clock.value + DEFAULT_CLAIM_TTL_MS);
  assert.equal(running.worker_pid, null);
  assert.equal(running.worker_started_at, null);
  assert.equal(running.current_run_id, null);
  assert.equal(store.listRuns(task.id).length, 0, 'state projection creates no task_runs row');

  // Repeating the running projection is a heartbeat: lease grows, no event.
  const afterRunning = eventCount();
  clock.advance(5_000);
  const heartbeat = store.updateGoalRunState(task.id, {
    runId: 'run-1',
    runStatus: 'running',
    state: 'running',
    status: 'running',
    claimOwner: 'goal:run-1',
  });
  assert.equal(heartbeat.claim_expires, clock.value + DEFAULT_CLAIM_TTL_MS);
  assert.equal(eventCount(), afterRunning, 'heartbeat-only update emits no event');

  assert.throws(
    () =>
      store.updateGoalRunState(task.id, {
        runId: 'run-1',
        status: 'running',
        owner: 'someone-else',
      }),
    throwsCode('owner_mismatch')
  );
  assert.throws(
    () =>
      store.updateGoalRunState(task.id, {
        runId: 'run-1',
        status: 'done',
      }),
    throwsCode('goal_requires_evaluation')
  );
  assert.throws(
    () =>
      store.updateGoalRunState(task.id, {
        runId: 'other-run',
        state: 'running',
      }),
    throwsCode('goal_run_conflict')
  );

  const lastEvent = store
    .events(task.id)
    .filter((event) => event.kind === 'goal_state_changed')
    .at(-1);
  assert.equal(lastEvent.payload.run_id, 'run-1');
  assert.equal(lastEvent.payload.run_status, 'running');
  assert.equal(lastEvent.payload.goal_state, 'running');
  assert.equal(lastEvent.payload.status, 'running');
});

test('leaving running ends the active task_runs row', (t) => {
  const { store } = setup(t);
  const task = createGoal(store);
  const workspacePath = workspaceFor(store, task);
  store.linkGoalRun(task.id, {
    runId: 'run-claimed',
    profile: 'impl-profile',
    workspacePath,
  });

  // Seed a real run row through the ordinary claim path.
  const claimed = store.claim(task.id, { owner: 'lane-owner', ttlMs: 60_000 });
  assert.equal(claimed.status, 'running');
  const openRun = store.listRuns(task.id).find((run) => run.status === 'running');
  assert.ok(openRun);

  const left = store.updateGoalRunState(task.id, {
    runId: 'run-claimed',
    runStatus: 'blocked',
    state: 'failed',
    status: 'blocked',
    owner: 'lane-owner',
    error: 'worker failed',
  });
  assert.equal(left.status, 'blocked');
  assert.equal(left.goal_state, 'failed');
  assert.equal(left.claim_lock, null);
  assert.equal(left.current_run_id, null);
  assert.equal(left.last_failure_error, 'worker failed');

  const endedRun = store.listRuns(task.id).at(-1);
  assert.equal(endedRun.id, openRun.id);
  assert.equal(endedRun.status, 'blocked');
  assert.equal(endedRun.outcome, 'goal_blocked');
  assert.notEqual(endedRun.ended_at, null);
  assert.equal(endedRun.metadata.goal_state, 'failed');
  assert.equal(endedRun.metadata.goal_run_id, 'run-claimed');

  const changed = store
    .events(task.id)
    .find((event) => event.kind === 'goal_state_changed');
  assert.equal(changed.payload.run_id, 'run-claimed');
  assert.equal(changed.payload.run_status, 'blocked');
  assert.equal(changed.payload.goal_state, 'failed');
  assert.equal(changed.payload.status, 'blocked');
  assert.equal(changed.payload.error, 'worker failed');
});

// ---------------------------------------------------------------------------
// finalizeGoal
// ---------------------------------------------------------------------------

test('finalizeGoal rejects incomplete evidence and identity/owner mismatches', (t) => {
  const { store } = setup(t);
  const task = createGoal(store);
  const workspacePath = workspaceFor(store, task);
  store.linkGoalRun(task.id, {
    runId: 'run-a',
    profile: 'impl-profile',
    workspacePath,
  });
  store.updateGoalRunState(task.id, {
    runId: 'run-a',
    runStatus: 'awaiting_review',
    state: 'awaiting_review',
    status: 'review',
  });

  const base = {
    runId: 'run-a',
    profile: 'impl-profile',
    workspacePath,
    planVersion: 1,
  };
  const notDone = () => assert.notEqual(store.getTask(task.id).status, 'done');

  assert.throws(
    () =>
      store.finalizeGoal(task.id, {
        ...base,
        verification: {
          status: 'passed',
          checks: [{ status: 'passed' }, { status: 'failed' }],
        },
      }),
    throwsCode('goal_evaluation_incomplete')
  );
  notDone();

  assert.throws(
    () =>
      store.finalizeGoal(task.id, {
        ...base,
        verification: {
          status: 'passed',
          checks: [{ status: 'passed' }, { status: 'manual' }],
        },
      }),
    throwsCode('goal_evaluation_incomplete')
  );
  notDone();

  assert.throws(
    () =>
      store.finalizeGoal(task.id, {
        ...base,
        verification: { status: 'passed', checks: [] },
      }),
    throwsCode('goal_evaluation_incomplete')
  );
  notDone();

  assert.throws(
    () =>
      store.finalizeGoal(task.id, {
        ...base,
        verification: { status: 'failed', checks: [{ status: 'passed' }] },
      }),
    throwsCode('goal_evaluation_incomplete')
  );
  notDone();

  assert.throws(
    () =>
      store.finalizeGoal(task.id, {
        ...base,
        planVersion: 0,
        verification: PASSED_VERIFICATION,
      }),
    throwsCode('invalid_input')
  );
  notDone();

  assert.throws(
    () =>
      store.finalizeGoal(task.id, {
        ...base,
        runId: 'run-other',
        verification: PASSED_VERIFICATION,
      }),
    throwsCode('goal_identity_mismatch')
  );
  assert.throws(
    () =>
      store.finalizeGoal(task.id, {
        ...base,
        profile: 'other-profile',
        verification: PASSED_VERIFICATION,
      }),
    throwsCode('goal_identity_mismatch')
  );
  assert.throws(
    () =>
      store.finalizeGoal(task.id, {
        ...base,
        workspacePath: path.join(os.tmpdir(), 'cortex-goal-other-workspace'),
        verification: PASSED_VERIFICATION,
      }),
    throwsCode('goal_identity_mismatch')
  );
  notDone();
  assert.equal(
    store.events(task.id).filter((event) => event.kind === 'goal_completed').length,
    0
  );

  // Live-owner check: a running claim requires the exact owner.
  store.updateGoalRunState(task.id, {
    runId: 'run-a',
    runStatus: 'running',
    state: 'running',
    status: 'running',
    claimOwner: 'goal:run-a',
  });
  const runningBase = {
    ...base,
    verification: PASSED_VERIFICATION,
  };
  assert.throws(
    () => store.finalizeGoal(task.id, runningBase),
    throwsCode('owner_mismatch')
  );
  assert.throws(
    () => store.finalizeGoal(task.id, { ...runningBase, owner: 'not-the-owner' }),
    throwsCode('owner_mismatch')
  );
  notDone();
});

test('finalizeGoal completes once with passed evidence and stays idempotent', (t) => {
  const { store, clock } = setup(t);
  const task = createGoal(store);
  const workspacePath = workspaceFor(store, task);
  store.linkGoalRun(task.id, {
    runId: 'run-a',
    profile: 'impl-profile',
    workspacePath,
  });
  store.updateGoalRunState(task.id, {
    runId: 'run-a',
    runStatus: 'running',
    state: 'running',
    status: 'running',
    claimOwner: 'goal:run-a',
  });

  const finalized = store.finalizeGoal(task.id, {
    runId: 'run-a',
    profile: 'impl-profile',
    workspacePath,
    planVersion: 2,
    verification: PASSED_VERIFICATION,
    owner: 'goal:run-a',
    summary: 'all checks passed',
    result: 'goal satisfied',
    eventPayload: { trace: 'trace-1' },
  });
  assert.equal(finalized.finalized, true);
  const done = finalized.task;
  assert.equal(done.status, 'done');
  assert.equal(done.goal_state, 'completed');
  assert.equal(done.completed_at, clock.value);
  assert.equal(done.result, 'goal satisfied');
  assert.equal(done.goal_plan_version, 2);
  assert.deepEqual(done.goal_verification, PASSED_VERIFICATION);
  assert.equal(done.claim_lock, null);
  assert.equal(done.claim_expires, null);
  assert.equal(done.worker_pid, null);
  assert.equal(done.current_run_id, null);
  assert.equal(done.block_kind, null);
  assert.equal(done.block_sticky, 0);
  assert.equal(done.blocked_from, null);
  assert.equal(done.consecutive_failures, 0);
  assert.equal(done.last_failure_error, null);
  assert.equal(done.goal_run_id, 'run-a');
  assert.equal(done.goal_run_profile, 'impl-profile');
  assert.equal(done.goal_workspace_path, workspacePath);

  const completedEvents = () =>
    store.events(task.id).filter((event) => event.kind === 'goal_completed');
  assert.equal(completedEvents().length, 1);
  const payload = completedEvents()[0].payload;
  assert.equal(payload.run_id, 'run-a');
  assert.equal(payload.profile, 'impl-profile');
  assert.equal(payload.workspace_path, workspacePath);
  assert.equal(payload.plan_version, 2);
  assert.deepEqual(payload.verification, {
    status: 'passed',
    passed: 2,
    failed: 0,
    manual: 0,
  });
  assert.equal(payload.summary, 'all checks passed');
  assert.equal(payload.trace, 'trace-1');

  const eventCount = store.events(task.id).length;
  const duplicate = store.finalizeGoal(task.id, {
    runId: 'run-a',
    profile: 'impl-profile',
    workspacePath,
    planVersion: 2,
    verification: PASSED_VERIFICATION,
  });
  assert.equal(duplicate.finalized, false);
  assert.equal(duplicate.task.status, 'done');
  assert.equal(completedEvents().length, 1, 'duplicate finalize adds no event');
  assert.equal(store.events(task.id).length, eventCount);
});

// ---------------------------------------------------------------------------
// reopenGoal
// ---------------------------------------------------------------------------

test('reopenGoal resets a done card, is idempotent and permits terminal replacement', (t) => {
  const { store } = setup(t);
  const task = createGoal(store);
  const workspacePath = workspaceFor(store, task);
  store.linkGoalRun(task.id, {
    runId: 'run-a',
    profile: 'impl-profile',
    workspacePath,
  });

  const finalized = store.finalizeGoal(task.id, {
    runId: 'run-a',
    profile: 'impl-profile',
    workspacePath,
    planVersion: 1,
    verification: PASSED_VERIFICATION,
  });
  assert.equal(finalized.task.status, 'done');
  assert.equal(finalized.task.goal_generation, 1);

  const reopened = store.reopenGoal(task.id, { actor: 'operator', reason: 'retry it' });
  assert.equal(reopened.reopened, true);
  assert.equal(reopened.previousRunId, 'run-a');
  assert.equal(reopened.task.status, 'ready');
  assert.equal(reopened.task.goal_state, 'reopened');
  assert.equal(reopened.task.completed_at, null);
  assert.equal(reopened.task.result, null);
  assert.equal(reopened.task.goal_verification, null);
  assert.equal(reopened.task.goal_generation, 2);
  assert.equal(reopened.task.goal_run_id, 'run-a', 'binding is kept for reuse/replacement');
  assert.equal(reopened.task.goal_run_profile, 'impl-profile');
  assert.equal(reopened.task.goal_workspace_path, workspacePath);
  assert.equal(reopened.task.claim_lock, null);

  const reopenedEvents = store
    .events(task.id)
    .filter((event) => event.kind === 'goal_reopened');
  assert.equal(reopenedEvents.length, 1);
  assert.equal(reopenedEvents[0].payload.previous_run_id, 'run-a');
  assert.equal(reopenedEvents[0].payload.actor, 'operator');
  assert.equal(reopenedEvents[0].payload.reason, 'retry it');
  assert.equal(reopenedEvents[0].payload.generation, 2);

  const eventCount = store.events(task.id).length;
  const again = store.reopenGoal(task.id);
  assert.equal(again.reopened, false);
  assert.equal(again.previousRunId, 'run-a');
  assert.equal(again.task.status, 'ready');
  assert.equal(again.task.goal_state, 'reopened');
  assert.equal(store.events(task.id).length, eventCount, 'second reopen is a no-op');

  // A non-terminal replacement is rejected while a binding exists...
  assert.throws(
    () =>
      store.linkGoalRun(task.id, {
        runId: 'run-b',
        profile: 'impl-profile',
        workspacePath,
      }),
    throwsCode('goal_run_conflict')
  );
  // ...but an explicit terminal replacement on a reopened card is allowed.
  const replaced = store.linkGoalRun(task.id, {
    runId: 'run-b',
    profile: 'impl-profile',
    workspacePath,
    state: 'planning',
    replaceTerminal: true,
  });
  assert.equal(replaced.replaced, true);
  assert.equal(replaced.reused, false);
  assert.equal(replaced.linked, true);
  assert.equal(replaced.previousRunId, 'run-a');
  assert.equal(replaced.task.goal_run_id, 'run-b');
  assert.equal(replaced.task.goal_state, 'planning');
  assert.equal(replaced.task.goal_generation, 3);
  const replacement = store
    .events(task.id)
    .filter((event) => event.kind === 'goal_run_replaced');
  assert.equal(replacement.length, 1);
  assert.equal(replacement[0].payload.previous_run_id, 'run-a');
  assert.equal(replacement[0].payload.run_id, 'run-b');
  assert.equal(replacement[0].payload.generation, 3);

  // A late result for the old Run can never complete the reopened card.
  assert.throws(
    () =>
      store.finalizeGoal(task.id, {
        runId: 'run-a',
        profile: 'impl-profile',
        workspacePath,
        planVersion: 1,
        verification: PASSED_VERIFICATION,
      }),
    throwsCode('goal_identity_mismatch')
  );
  assert.notEqual(store.getTask(task.id).status, 'done');
  assert.equal(store.getTask(task.id).goal_run_id, 'run-b');
});

// ---------------------------------------------------------------------------
// Restart persistence
// ---------------------------------------------------------------------------

test('goal binding, acceptance and state survive a store restart', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-kanban-goal-restart-'));
  const clock = makeClock();
  const now = () => clock.value;
  const store1 = createKanbanStore({ stateDir: dir, now });
  let store2 = null;
  t.after(() => {
    try {
      store1.close();
    } catch {
      // Already closed by the test.
    }
    try {
      store2?.close();
    } catch {
      // Best-effort cleanup.
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const acceptance = [
    { description: 'tests pass', type: 'command', command: 'node --test' },
    'documented output',
  ];
  const task = createGoal(store1, { goal_acceptance: acceptance });
  const workspacePath = workspaceFor(store1, task);
  store1.linkGoalRun(task.id, {
    runId: 'run-persist',
    profile: 'impl-profile',
    workspacePath,
  });
  store1.updateGoalRunState(task.id, {
    runId: 'run-persist',
    runStatus: 'pending_approval',
    state: 'pending_approval',
    status: 'blocked',
    blockKind: 'needs_input',
    blockSticky: true,
    blockedFrom: 'ready',
  });
  const ordinary = store1.createTask({ title: 'ordinary persists', assignee: 'worker' });
  const linkedEventCount = store1
    .events(task.id)
    .filter((event) => event.kind === 'goal_run_linked').length;
  store1.close();
  clock.advance(5_000);

  store2 = createKanbanStore({ stateDir: dir, now });
  const loaded = store2.getTask(task.id);
  assert.ok(loaded);
  assert.equal(loaded.title, 'goal card');
  assert.equal(loaded.goal_mode, 1);
  assert.deepEqual(loaded.goal_acceptance, acceptance);
  assert.equal(loaded.goal_run_id, 'run-persist');
  assert.equal(loaded.goal_run_profile, 'impl-profile');
  assert.equal(loaded.goal_workspace_path, workspacePath);
  assert.equal(loaded.goal_state, 'pending_approval');
  assert.equal(loaded.status, 'blocked');
  assert.equal(loaded.block_kind, 'needs_input');
  assert.equal(loaded.block_sticky, 1);
  assert.equal(loaded.goal_generation, 1);

  const reuse = store2.linkGoalRun(task.id, {
    runId: 'run-persist',
    profile: 'impl-profile',
    workspacePath,
  });
  assert.equal(reuse.reused, true);
  assert.equal(reuse.task.goal_generation, 1);
  assert.equal(
    store2.events(task.id).filter((event) => event.kind === 'goal_run_linked').length,
    linkedEventCount,
    're-linking after restart is idempotent'
  );

  const loadedOrdinary = store2.getTask(ordinary.id);
  assert.equal(loadedOrdinary.title, 'ordinary persists');
  assertGoalDefaults(loadedOrdinary);
});

// ---------------------------------------------------------------------------
// Profile isolation
// ---------------------------------------------------------------------------

test('separate profile stores do not share goal cards and enforce identity', (t) => {
  const profileA = setup(t);
  const profileB = setup(t);

  const goalA = createGoal(profileA.store, { assignee: 'profile-a', title: 'goal A' });
  const goalB = createGoal(profileB.store, { assignee: 'profile-b', title: 'goal B' });
  const workspaceA = workspaceFor(profileA.store, goalA);
  const workspaceB = workspaceFor(profileB.store, goalB);
  profileA.store.linkGoalRun(goalA.id, {
    runId: 'run-a',
    profile: 'profile-a',
    workspacePath: workspaceA,
  });
  profileB.store.linkGoalRun(goalB.id, {
    runId: 'run-b',
    profile: 'profile-b',
    workspacePath: workspaceB,
  });
  const ordinaryA = profileA.store.createTask({ title: 'ordinary A' });
  const ordinaryB = profileB.store.createTask({ title: 'ordinary B' });

  assert.equal(profileB.store.getTask(goalA.id), null);
  assert.equal(profileA.store.getTask(goalB.id), null);
  assert.notEqual(profileA.store.dbPath, profileB.store.dbPath);
  assert.equal(profileB.store.listTasks().length, 2);

  // A finalization using the other profile's identity is rejected.
  assert.throws(
    () =>
      profileA.store.finalizeGoal(goalA.id, {
        runId: 'run-a',
        profile: 'profile-b',
        workspacePath: workspaceA,
        planVersion: 1,
        verification: PASSED_VERIFICATION,
      }),
    throwsCode('goal_identity_mismatch')
  );
  assert.throws(
    () =>
      profileA.store.finalizeGoal(goalA.id, {
        runId: 'run-a',
        profile: 'profile-a',
        workspacePath: workspaceB,
        planVersion: 1,
        verification: PASSED_VERIFICATION,
      }),
    throwsCode('goal_identity_mismatch')
  );
  assert.equal(profileA.store.getTask(goalA.id).status, 'ready');

  // Ordinary cards remain unaffected in both stores.
  assert.equal(profileA.store.getTask(ordinaryA.id).status, 'ready');
  assert.equal(profileB.store.getTask(ordinaryB.id).status, 'ready');
  assertGoalDefaults(profileA.store.getTask(ordinaryA.id));
  assertGoalDefaults(profileB.store.getTask(ordinaryB.id));
});

// ---------------------------------------------------------------------------
// Additive migration
// ---------------------------------------------------------------------------

test('schema v1 boards migrate additively and keep existing cards readable', (t) => {
  assert.equal(KANBAN_SCHEMA_VERSION, 3);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-kanban-goal-migrate-'));
  const dbPath = path.join(dir, 'kanban.db');
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE tasks (
        id                   TEXT PRIMARY KEY,
        title                TEXT NOT NULL,
        body                 TEXT,
        assignee             TEXT,
        status               TEXT NOT NULL DEFAULT 'ready',
        priority             INTEGER NOT NULL DEFAULT 0,
        created_by           TEXT,
        created_at           INTEGER NOT NULL,
        updated_at           INTEGER NOT NULL,
        started_at           INTEGER,
        completed_at         INTEGER,
        workspace_kind       TEXT NOT NULL DEFAULT 'scratch',
        workspace_path       TEXT,
        branch               TEXT,
        run_id               TEXT,
        goal_mode            INTEGER NOT NULL DEFAULT 0,
        goal_max_turns       INTEGER,
        claim_lock           TEXT,
        claim_expires        INTEGER,
        worker_pid           INTEGER,
        worker_started_at    TEXT,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        max_retries          INTEGER,
        max_runtime_seconds  INTEGER,
        last_failure_error   TEXT,
        last_heartbeat_at    INTEGER,
        current_run_id       INTEGER,
        idempotency_key      TEXT,
        result               TEXT,
        block_kind           TEXT,
        block_recurrences    INTEGER NOT NULL DEFAULT 0,
        block_sticky         INTEGER NOT NULL DEFAULT 0,
        blocked_from         TEXT
    );
  `);
  legacy
    .prepare(
      `INSERT INTO tasks (
         id, title, assignee, status, priority, created_at, updated_at,
         workspace_kind, goal_mode, consecutive_failures, block_recurrences, block_sticky
       ) VALUES (?, ?, ?, 'ready', 0, ?, ?, 'scratch', 0, 0, 0, 0)`
    )
    .run('t_legacy01', 'legacy card', 'legacy-profile', START, START);
  legacy.exec('PRAGMA user_version = 1');
  legacy.close();

  const clock = makeClock();
  const store = createKanbanStore({ stateDir: dir, now: () => clock.value });
  t.after(() => {
    try {
      store.close();
    } catch {
      // Best-effort cleanup.
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const migratedVersion = new DatabaseSync(dbPath);
  try {
    const row = migratedVersion.prepare('PRAGMA user_version').get();
    assert.equal(Number(row.user_version), 3);
  } finally {
    migratedVersion.close();
  }

  const legacyTask = store.getTask('t_legacy01');
  assert.ok(legacyTask);
  assert.equal(legacyTask.title, 'legacy card');
  assert.equal(legacyTask.assignee, 'legacy-profile');
  assert.equal(legacyTask.status, 'ready');
  assert.equal(legacyTask.goal_mode, 0);
  assertGoalDefaults(legacyTask);

  // Existing cards still traverse the ordinary lifecycle after migration.
  const claimed = store.claim('t_legacy01', { owner: 'legacy-worker', ttlMs: 60_000 });
  assert.equal(claimed.status, 'running');
  const completed = store.complete('t_legacy01', {
    owner: 'legacy-worker',
    summary: 'migrated card done',
  });
  assert.equal(completed.status, 'done');
  assert.deepEqual(store.listTasks().map((task) => task.id), ['t_legacy01']);
});
