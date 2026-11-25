/**
 * WP-6 Kanban store/dispatcher tests.
 *
 * Run: node --test scripts/test-kanban.mjs
 *
 * Every test uses an isolated temp stateDir. Dispatcher tests inject a fake
 * `spawnWorker`; no real worker process is ever started.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createKanbanStore, KanbanError, DEFAULT_CLAIM_TTL_MS } from '../server/kanban-store.mjs';
import { createKanbanDispatcher } from '../server/kanban-dispatcher.mjs';
import { bindWorktree } from '../server/worktree-binding.mjs';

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-kanban-test-'));
  const clock = makeClock();
  const store = createKanbanStore({
    stateDir: dir,
    now: () => clock.value,
    ...options,
  });
  t.after(() => {
    try {
      store.close();
    } catch {
      // Best-effort cleanup for a failed test.
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { store, dir, clock };
}

function makeDispatcher(t, store, clock, overrides = {}) {
  const dispatcher = createKanbanDispatcher({
    store,
    now: () => clock.value,
    tickMs: 60_000,
    spawnWorker: () => ({ pid: process.pid, startedAt: 'test-fingerprint' }),
    isWorkerAlive: () => true,
    ...overrides,
  });
  t.after(() => dispatcher.stop());
  return dispatcher;
}

// ---------------------------------------------------------------------------
// Store lifecycle
// ---------------------------------------------------------------------------

test('create -> claim -> complete persists the attempt and handoff', (t) => {
  const { store, clock } = setup(t);

  const task = store.createTask({
    title: 'Ship the board',
    body: 'body text',
    assignee: 'default',
  });
  assert.match(task.id, /^t_[0-9a-f]{8}$/);
  assert.equal(task.status, 'ready');
  assert.equal(task.assignee, 'default');
  assert.equal(task.workspace_kind, 'scratch');
  assert.deepEqual(task.parents, []);
  assert.deepEqual(task.children, []);

  const claimed = store.claim(task.id, { owner: 'worker-1', ttlMs: 60_000 });
  assert.equal(claimed.status, 'running');
  assert.equal(claimed.claimed_from, 'ready');
  assert.equal(claimed.claim_lock, 'worker-1');
  assert.equal(claimed.claim_expires, clock.value + 60_000);
  assert.notEqual(claimed.current_run_id, null);

  clock.advance(1_000);
  assert.equal(store.heartbeat(task.id, { owner: 'worker-1', ttlMs: 30_000 }), true);
  assert.equal(store.heartbeat(task.id, { owner: 'someone-else' }), false);
  assert.equal(store.getTask(task.id).claim_expires, clock.value + 30_000);

  const done = store.complete(task.id, {
    owner: 'worker-1',
    summary: 'shipped',
    result: 'v1 complete',
  });
  assert.equal(done.status, 'done');
  assert.equal(done.result, 'v1 complete');
  assert.equal(done.completed_at, clock.value);
  assert.equal(done.claim_lock, null);
  assert.equal(done.worker_pid, null);
  assert.equal(done.consecutive_failures, 0);

  const runs = store.listRuns(task.id);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'done');
  assert.equal(runs[0].outcome, 'completed');
  assert.equal(runs[0].summary, 'shipped');

  const kinds = store.events(task.id).map((event) => event.kind);
  assert.deepEqual(kinds.slice(0, 3), ['created', 'claimed', 'completed']);
  assert.ok(kinds.includes('workspace_cleaned'));
});

test('double claim fails atomically', (t) => {
  const { store } = setup(t);
  const task = store.createTask({ title: 'Only one owner' });

  const first = store.claim(task.id, { owner: 'worker-a' });
  assert.equal(first.status, 'running');
  assert.equal(store.claim(task.id, { owner: 'worker-b' }), null);
  assert.equal(store.claim(task.id, { owner: 'worker-c' }), null);

  const current = store.getTask(task.id);
  assert.equal(current.status, 'running');
  assert.equal(current.claim_lock, 'worker-a');
  assert.equal(store.listRuns(task.id).filter((run) => run.status === 'running').length, 1);

  const rejected = store.events(task.id).filter((event) => event.kind === 'claim_rejected');
  assert.ok(rejected.length >= 1);
  assert.equal(rejected[0].payload.reason, 'already_claimed_or_not_ready');

  assert.equal(store.claim('t_doesnotexist', { owner: 'x' }), null);
});

// ---------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------

test('dependency gating: parent must be done, links demote and promote', (t) => {
  const { store } = setup(t);

  const parent = store.createTask({ title: 'parent' });
  const child = store.createTask({ title: 'child', parents: [parent.id] });
  assert.equal(child.status, 'todo');
  assert.deepEqual(child.parents, [parent.id]);

  assert.deepEqual(
    store.listReady().map((task) => task.id),
    [parent.id]
  );
  assert.equal(store.claim(child.id, { owner: 'early-worker' }), null);
  assert.equal(store.getTask(child.id).status, 'todo');

  store.complete(parent.id, { summary: 'parent done' });
  assert.equal(store.getTask(child.id).status, 'ready');
  assert.deepEqual(
    store.listReady().map((task) => task.id),
    [child.id]
  );

  const openParent = store.createTask({ title: 'open parent' });
  const lateChild = store.createTask({ title: 'late child' });
  const linkResult = store.link(openParent.id, lateChild.id);
  assert.equal(linkResult.linked, true);
  assert.equal(linkResult.gated, true);
  assert.equal(store.getTask(lateChild.id).status, 'todo');

  store.complete(openParent.id, { summary: 'open parent done' });
  assert.equal(store.getTask(lateChild.id).status, 'ready');
});

test('cycle and running-child links are rejected', (t) => {
  const { store } = setup(t);
  const a = store.createTask({ title: 'A' });
  const b = store.createTask({ title: 'B' });

  assert.equal(store.link(a.id, b.id).linked, true);
  assert.throws(
    () => store.link(b.id, a.id),
    (error) => error instanceof KanbanError && error.code === 'cycle'
  );
  assert.throws(
    () => store.link(a.id, a.id),
    (error) => error instanceof KanbanError && error.code === 'self_link'
  );

  const running = store.createTask({ title: 'running' });
  store.claim(running.id, { owner: 'worker' });
  assert.throws(
    () => store.link(a.id, running.id),
    (error) => error instanceof KanbanError && error.code === 'child_running'
  );

  assert.equal(store.unlink(a.id, b.id), true);
  assert.equal(store.unlink(a.id, b.id), false);
  assert.deepEqual(store.getTask(b.id).parents, []);
});

// ---------------------------------------------------------------------------
// Claims, reclaim, crashes
// ---------------------------------------------------------------------------

test('stale claim is reclaimed, counted, and claimable again', (t) => {
  const { store, clock } = setup(t);
  const task = store.createTask({ title: 'stale claim' });

  store.claim(task.id, { owner: 'slow-worker', ttlMs: 1_000 });
  clock.advance(500);
  assert.deepEqual(store.recoverStale({ isWorkerAlive: () => false }), []);

  clock.advance(600);
  const outcomes = store.recoverStale({ isWorkerAlive: () => false });
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].taskId, task.id);
  assert.equal(outcomes[0].action, 'reclaimed');
  assert.equal(outcomes[0].reason, 'claim_expired');
  assert.equal(outcomes[0].failures, 1);

  const recovered = store.getTask(task.id);
  assert.equal(recovered.status, 'ready');
  assert.equal(recovered.claim_lock, null);
  assert.equal(recovered.consecutive_failures, 1);
  assert.ok(recovered.last_failure_error.includes('claim_expired'));

  const runs = store.listRuns(task.id);
  assert.equal(runs.at(-1).outcome, 'reclaimed');
  assert.ok(store.events(task.id).some((event) => event.kind === 'reclaimed'));

  const reclaimed = store.claim(task.id, { owner: 'fresh-worker' });
  assert.equal(reclaimed.status, 'running');
  assert.equal(reclaimed.claim_lock, 'fresh-worker');
  assert.equal(reclaimed.consecutive_failures, 1);
});

test('expired claim with a live worker is extended instead of reclaimed', (t) => {
  const { store, clock } = setup(t);
  const task = store.createTask({ title: 'slow but alive' });
  store.claim(task.id, { owner: 'live-worker', ttlMs: 1_000 });
  store.recordSpawn(task.id, {
    owner: 'live-worker',
    pid: process.pid,
    startedAt: 'boot-1:worker',
  });

  clock.advance(2_000);
  const outcomes = store.recoverStale({ isWorkerAlive: () => true });
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].action, 'extended');
  assert.equal(outcomes[0].reason, 'pid_alive');

  const current = store.getTask(task.id);
  assert.equal(current.status, 'running');
  assert.equal(current.claim_lock, 'live-worker');
  assert.ok(current.claim_expires > clock.value);
  assert.ok(store.events(task.id).some((event) => event.kind === 'claim_extended'));
});

test('crash recovery uses pid + fingerprint and closes the run', (t) => {
  const { store } = setup(t);
  const task = store.createTask({ title: 'crashed worker' });
  store.claim(task.id, { owner: 'dead-worker', ttlMs: 60_000 });
  store.recordSpawn(task.id, {
    owner: 'dead-worker',
    pid: 999_999,
    startedAt: 'boot-9:worker',
    runId: 'run-engine-9',
  });

  const outcomes = store.recoverStale({ isWorkerAlive: () => false });
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].reason, 'crashed');
  assert.equal(outcomes[0].retryStatus, 'ready');
  assert.equal(outcomes[0].blocked, false);

  const recovered = store.getTask(task.id);
  assert.equal(recovered.status, 'ready');
  assert.equal(recovered.claim_lock, null);
  assert.equal(recovered.worker_pid, null);
  assert.equal(recovered.worker_started_at, null);
  assert.equal(recovered.consecutive_failures, 1);

  const run = store.listRuns(task.id).at(-1);
  assert.equal(run.status, 'crashed');
  assert.equal(run.outcome, 'crashed');
  assert.equal(run.run_id, 'run-engine-9');
  assert.ok(store.events(task.id).some((event) => event.kind === 'crashed'));
});

// ---------------------------------------------------------------------------
// Failure breaker / block / review
// ---------------------------------------------------------------------------

test('spawn failures trip the breaker at failureLimit', async (t) => {
  const { store, clock } = setup(t);
  const task = store.createTask({ title: 'always fails' });
  let calls = 0;
  const dispatcher = makeDispatcher(t, store, clock, {
    failureLimit: 2,
    spawnWorker: () => {
      calls += 1;
      throw new Error('spawn boom');
    },
  });

  const first = await dispatcher.tick();
  assert.equal(first.spawned.length, 0);
  assert.equal(first.spawnFailures.length, 1);
  assert.equal(first.autoBlocked.length, 0);
  assert.equal(calls, 1);
  let current = store.getTask(task.id);
  assert.equal(current.status, 'ready');
  assert.equal(current.consecutive_failures, 1);
  assert.ok(store.events(task.id).some((event) => event.kind === 'spawn_failed'));

  const second = await dispatcher.tick();
  assert.equal(second.spawnFailures.length, 1);
  assert.deepEqual(second.autoBlocked, [task.id]);
  assert.equal(calls, 2);
  current = store.getTask(task.id);
  assert.equal(current.status, 'blocked');
  assert.equal(current.consecutive_failures, 2);
  assert.equal(current.block_sticky, 1);
  assert.equal(current.blocked_from, 'ready');
  assert.ok(store.events(task.id).some((event) => event.kind === 'gave_up'));

  const third = await dispatcher.tick();
  assert.equal(third.spawned.length, 0);
  assert.equal(calls, 2);
  assert.equal(store.getTask(task.id).status, 'blocked');
});

test('per-task max_retries overrides the dispatcher failure limit', async (t) => {
  const { store, clock } = setup(t);
  const task = store.createTask({ title: 'no retry', max_retries: 1 });
  const dispatcher = makeDispatcher(t, store, clock, {
    failureLimit: 5,
    spawnWorker: () => {
      throw new Error('nope');
    },
  });

  await dispatcher.tick();
  assert.equal(store.getTask(task.id).status, 'blocked');
  assert.equal(store.getTask(task.id).consecutive_failures, 1);
  const gaveUp = store.events(task.id).find((event) => event.kind === 'gave_up');
  assert.equal(gaveUp.payload.effective_limit, 1);
  assert.equal(gaveUp.payload.limit_source, 'task');
});

test('block/unblock and block-loop escalation to triage', (t) => {
  const { store } = setup(t);

  const task = store.createTask({ title: 'needs input' });
  const blocked = store.block(task.id, { reason: 'need a decision', kind: 'needs_input' });
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.block_kind, 'needs_input');
  assert.equal(blocked.block_sticky, 1);
  assert.equal(blocked.blocked_from, 'ready');
  assert.equal(store.recomputeReady(), 0);
  assert.equal(store.listReady().length, 0);

  const unblocked = store.unblock(task.id);
  assert.equal(unblocked.status, 'ready');
  assert.equal(unblocked.block_sticky, 0);
  assert.equal(unblocked.block_kind, 'needs_input');
  assert.equal(unblocked.consecutive_failures, 0);

  // Same-kind re-block after an unblock is a loop; route to triage.
  const triaged = store.block(task.id, { reason: 'again', kind: 'needs_input' });
  assert.equal(triaged.status, 'triage');
  assert.equal(triaged.block_sticky, 1);
  assert.ok(store.events(task.id).some((event) => event.kind === 'block_loop_detected'));

  // `dependency` with no open parent is re-kinded so it cannot be promoted
  // context-free on the next tick.
  const dep = store.createTask({ title: 'false dependency' });
  const depBlocked = store.block(dep.id, { reason: 'waiting', kind: 'dependency' });
  assert.equal(depBlocked.status, 'blocked');
  assert.equal(depBlocked.block_kind, 'needs_input');
  assert.ok(store.events(dep.id).some((event) => event.kind === 'blocked'));
});

test('review handoff: request review, claim review, request changes', (t) => {
  const { store } = setup(t);
  const task = store.createTask({ title: 'needs review', assignee: 'implementer' });

  const impl = store.claim(task.id, { owner: 'impl-worker' });
  assert.equal(impl.status, 'running');
  const review = store.requestReview(task.id, {
    owner: 'impl-worker',
    summary: 'ready for review',
    reviewer: 'reviewer',
  });
  assert.equal(review.status, 'review');
  assert.equal(review.assignee, 'reviewer');
  assert.equal(review.claim_lock, null);
  assert.equal(store.listReview().length, 1);
  assert.equal(store.claim(task.id, { owner: 'nope' }), null);

  const requested = store.events(task.id).find((event) => event.kind === 'review_requested');
  assert.equal(requested.payload.implementer, 'implementer');
  assert.equal(requested.payload.reviewer, 'reviewer');
  assert.equal(store.listRuns(task.id).at(-1).outcome, 'review_requested');

  const reviewerClaim = store.claimReview(task.id, { owner: 'review-worker' });
  assert.equal(reviewerClaim.status, 'running');
  assert.equal(reviewerClaim.claimed_from, 'review');
  const reviewerRun = store.listRuns(task.id).at(-1);
  assert.equal(reviewerRun.claimed_from, 'review');

  const changes = store.requestChanges(task.id, {
    owner: 'review-worker',
    reason: 'add tests',
  });
  assert.ok(changes);
  assert.equal(changes.implementer, 'implementer');
  assert.equal(changes.task.status, 'ready');
  assert.equal(changes.task.assignee, 'implementer');
  assert.equal(changes.task.claim_lock, null);
  assert.ok(store.events(task.id).some((event) => event.kind === 'changes_requested'));

  // Round trip again, then approve from review.
  store.claim(task.id, { owner: 'impl-worker-2' });
  store.requestReview(task.id, { owner: 'impl-worker-2', summary: 'round 2', reviewer: 'reviewer' });
  store.claimReview(task.id, { owner: 'review-worker-2' });
  const approved = store.complete(task.id, { owner: 'review-worker-2', summary: 'approved' });
  assert.equal(approved.status, 'done');
  assert.equal(store.listReview().length, 0);
});

test('manual move validates transitions and releases a running claim', (t) => {
  const { store } = setup(t);

  const task = store.createTask({ title: 'triage card', triage: true });
  assert.equal(task.status, 'triage');
  assert.throws(
    () => store.moveTask(task.id, 'done'),
    (error) => error instanceof KanbanError && error.code === 'invalid_transition'
  );

  const ready = store.moveTask(task.id, 'ready');
  assert.equal(ready.status, 'ready');
  store.claim(task.id, { owner: 'worker' });
  const moved = store.moveTask(task.id, 'todo');
  assert.equal(moved.status, 'todo');
  assert.equal(moved.claim_lock, null);
  const run = store.listRuns(task.id).at(-1);
  assert.equal(run.status, 'released');
  assert.equal(run.outcome, 'released');

  assert.equal(store.recomputeReady(), 1);
  const reclaimed = store.claim(task.id, { owner: 'worker-2' });
  assert.equal(reclaimed.status, 'running');
});

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------

test('dispatcher respects global maxInProgress', async (t) => {
  const { store, clock } = setup(t);
  const first = store.createTask({ title: 'first', assignee: 'default' });
  const second = store.createTask({ title: 'second', assignee: 'default' });

  let calls = 0;
  const dispatcher = makeDispatcher(t, store, clock, {
    maxInProgress: 1,
    spawnWorker: () => {
      calls += 1;
      return {
        pid: process.pid,
        runId: `run-${calls}`,
        startedAt: `fingerprint-${calls}`,
      };
    },
  });

  const tick1 = await dispatcher.tick();
  assert.equal(tick1.spawned.length, 1);
  assert.equal(tick1.capacity.runningAtEnd, 1);
  assert.equal(calls, 1);
  const runningId = tick1.spawned[0].taskId;
  assert.ok([first.id, second.id].includes(runningId));
  assert.equal(store.listReady().length, 1);

  const tick2 = await dispatcher.tick();
  assert.equal(tick2.spawned.length, 0);
  assert.equal(calls, 1);

  store.complete(runningId, { summary: 'slot freed' });
  const tick3 = await dispatcher.tick();
  assert.equal(tick3.spawned.length, 1);
  assert.equal(calls, 2);
  assert.notEqual(tick3.spawned[0].taskId, runningId);
});

test('dispatcher never double-spawns a ready card', async (t) => {
  const { store, clock } = setup(t);
  store.createTask({ title: 'one card' });
  let calls = 0;
  const dispatcher = makeDispatcher(t, store, clock, {
    spawnWorker: () => {
      calls += 1;
      return { pid: process.pid, runId: 'run-1', startedAt: 'fp-1' };
    },
  });

  const tick1 = await dispatcher.tick();
  assert.equal(tick1.spawned.length, 1);
  assert.equal(calls, 1);

  const tick2 = await dispatcher.tick();
  assert.equal(tick2.spawned.length, 0);
  assert.equal(calls, 1);
  assert.equal(store.listTasks({ status: 'running' }).length, 1);
});

test('dispatcher reclaims a crashed worker and respawns it once', async (t) => {
  const { store, clock } = setup(t);
  const task = store.createTask({ title: 'crashy' });
  let calls = 0;
  const dispatcher = makeDispatcher(t, store, clock, {
    failureLimit: 5,
    isWorkerAlive: () => false,
    spawnWorker: () => {
      calls += 1;
      return { pid: 999_998 + calls, runId: `run-${calls}`, startedAt: `fp-${calls}` };
    },
  });

  const tick1 = await dispatcher.tick();
  assert.equal(tick1.spawned.length, 1);
  assert.equal(calls, 1);
  assert.equal(store.getTask(task.id).status, 'running');

  const tick2 = await dispatcher.tick();
  assert.equal(tick2.recovered.length, 1);
  assert.equal(tick2.recovered[0].reason, 'crashed');
  assert.equal(tick2.spawned.length, 1);
  assert.equal(calls, 2);
  const current = store.getTask(task.id);
  assert.equal(current.status, 'running');
  assert.equal(current.consecutive_failures, 1);
  assert.ok(store.events(task.id).some((event) => event.kind === 'crashed'));
});

test('dispatcher skips work above the per-profile cap', async (t) => {
  const { store, clock } = setup(t);
  store.createTask({ title: 'a', assignee: 'p1' });
  store.createTask({ title: 'b', assignee: 'p1' });
  store.createTask({ title: 'c', assignee: 'p2' });

  let calls = 0;
  const dispatcher = makeDispatcher(t, store, clock, {
    maxInProgressPerProfile: 1,
    spawnWorker: () => {
      calls += 1;
      return { pid: process.pid, runId: `run-${calls}`, startedAt: 'fp' };
    },
  });

  const result = await dispatcher.tick();
  assert.equal(result.spawned.length, 2);
  assert.equal(calls, 2);
  const assignees = result.spawned.map((entry) => entry.assignee).sort();
  assert.deepEqual(assignees, ['p1', 'p2']);
  assert.equal(result.skippedPerProfile.length, 1);
  assert.equal(result.skippedPerProfile[0].assignee, 'p1');
});

test('dispatcher start/stop only manages its timer', async (t) => {
  const { store, clock } = setup(t);
  store.createTask({ title: 'timer' });
  const dispatcher = makeDispatcher(t, store, clock, { tickMs: 10 });
  assert.equal(dispatcher.status().running, false);
  const started = dispatcher.start();
  assert.equal(started.running, true);
  assert.ok(started.tickMs >= 250, 'tick interval is clamped to avoid a busy loop');
  const stopped = dispatcher.stop();
  assert.equal(stopped.running, false);
  assert.equal(store.listTasks({ status: 'running' }).length, 0);
});

// ---------------------------------------------------------------------------
// Isolation / append-only / idempotency / workspace
// ---------------------------------------------------------------------------

test('per-profile stores do not share cards or state', (t) => {
  const a = setup(t);
  const b = setup(t);

  const task = a.store.createTask({ title: 'only in A' });
  assert.equal(b.store.getTask(task.id), null);
  assert.deepEqual(b.store.listTasks(), []);
  assert.notEqual(a.store.dbPath, b.store.dbPath);
  assert.ok(fs.existsSync(path.join(a.dir, 'kanban.db')));
  assert.ok(fs.existsSync(path.join(b.dir, 'kanban.db')));
});

test('comments and events are append-only and ordered', (t) => {
  const { store, clock } = setup(t);
  const task = store.createTask({ title: 'thread' });

  const first = store.comment(task.id, { author: 'agent-a', body: 'first' });
  clock.advance(10);
  const second = store.comment(task.id, { author: 'agent-b', body: 'second' });
  assert.ok(second.id > first.id);

  const comments = store.listComments(task.id);
  assert.deepEqual(
    comments.map((comment) => comment.body),
    ['first', 'second']
  );
  assert.deepEqual(store.listComments(task.id, { afterId: first.id }).map((c) => c.body), [
    'second',
  ]);

  const events = store.events(task.id);
  const firstCommentEvent = events.find(
    (event) => event.kind === 'commented' && event.payload.author === 'agent-a'
  );
  const after = store.events(task.id, { afterId: firstCommentEvent.id });
  assert.equal(after.filter((event) => event.kind === 'commented').length, 1);
  assert.equal(after.find((event) => event.kind === 'commented').payload.author, 'agent-b');

  const appended = store.appendEvent(task.id, 'noted', { detail: 7 });
  assert.equal(appended.kind, 'noted');
  assert.deepEqual(appended.payload, { detail: 7 });
  assert.equal(store.events(task.id).at(-1).id, appended.id);

  const boardEvents = store.events(null);
  assert.ok(boardEvents.length >= events.length);
});

test('idempotency_key returns the existing non-archived card', (t) => {
  const { store } = setup(t);
  const first = store.createTask({ title: 'dedupe me', idempotency_key: 'key-1' });
  const second = store.createTask({ title: 'dedupe me again', idempotency_key: 'key-1' });
  assert.equal(second.id, first.id);
  assert.equal(store.listTasks().length, 1);

  const other = store.createTask({ title: 'different', idempotency_key: 'key-2' });
  assert.notEqual(other.id, first.id);
  assert.equal(store.listTasks().length, 2);
});

test('workspace resolution: scratch, dir validation, worktree metadata', (t) => {
  const { store } = setup(t);

  const scratch = store.createTask({ title: 'scratch' });
  const scratchWs = store.resolveWorkspace(scratch);
  assert.equal(scratchWs.kind, 'scratch');
  assert.equal(scratchWs.path, path.join(store.workspaceRoot, scratch.id));
  assert.ok(fs.existsSync(scratchWs.path));
  assert.equal(path.isAbsolute(scratchWs.path), true);
  assert.ok(scratchWs.path.startsWith(store.workspaceRoot));

  assert.throws(
    () => store.createTask({ title: 'relative', workspace_kind: 'dir', workspace_path: 'relative/dir' }),
    (error) => error instanceof KanbanError && error.code === 'invalid_workspace_path'
  );
  const dirPath = path.join(os.tmpdir(), `kanban-shared-${process.pid}-${Date.now()}`);
  const dirTask = store.createTask({
    title: 'shared dir',
    workspace_kind: 'dir',
    workspace_path: dirPath,
  });
  const dirWs = store.resolveWorkspace(dirTask);
  assert.equal(dirWs.kind, 'dir');
  assert.equal(dirWs.path, dirPath);
  assert.equal(fs.existsSync(dirPath), false, 'dir workspaces are validated, not created');

  const worktree = store.createTask({ title: 'wt', workspace_kind: 'worktree' });
  assert.equal(worktree.branch, `wt/${worktree.id}`);
  const wtWs = store.resolveWorkspace(worktree);
  assert.equal(wtWs.kind, 'worktree');
  assert.equal(wtWs.branch, `wt/${worktree.id}`);
  assert.ok(wtWs.path.startsWith(store.worktreeRoot));
  assert.equal(fs.existsSync(wtWs.path), false, 'worktree creation belongs to core');

  store.complete(scratch.id, { summary: 'done' });
  assert.equal(fs.existsSync(scratchWs.path), false, 'scratch workspace is cleaned on done');
});

test('claim defaults and constants stay in milliseconds', (t) => {
  const { store, clock } = setup(t);
  const task = store.createTask({ title: 'defaults' });
  const claimed = store.claim(task.id, { owner: 'default-ttl' });
  assert.equal(claimed.claim_expires, clock.value + DEFAULT_CLAIM_TTL_MS);
});

// ---------------------------------------------------------------------------
// Worktree binding (read-only contract helper wired into ordinary cards)
// ---------------------------------------------------------------------------

/** argv-only git helper for isolated temp repositories (never a shell). */
function runGit(cwd, args) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  assert.equal(
    result.status,
    0,
    `git ${args.join(' ')} failed (${result.status}): ${result.stderr || result.error}`
  );
  return String(result.stdout || '').trim();
}

/** Create a local Git repo outside the store/worktree temp dirs. */
function makeGitRepo(t, { name = 'repo' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cortex-kanban-${name}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // os.tmpdir() may be a symlink on macOS; the helper compares canonical
  // top-levels exactly, so use the real path from the start.
  const root = fs.realpathSync(dir);
  runGit(root, ['init', '--quiet']);
  runGit(root, ['config', 'user.email', 'kanban-test@example.com']);
  runGit(root, ['config', 'user.name', 'Kanban Test']);
  fs.writeFileSync(path.join(root, 'README.md'), 'initial\n');
  runGit(root, ['add', 'README.md']);
  runGit(root, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'initial']);
  return { root, commit: runGit(root, ['rev-parse', 'HEAD']) };
}

/** Managed root outside the source repository, cleaned up with the test. */
function makeWorktreeRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-kanban-wtroot-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return fs.realpathSync(dir);
}

test('worktree card persists repo root + base ref and dispatcher spawns in the bound worktree', async (t) => {
  const { store, clock } = setup(t);
  const repo = makeGitRepo(t, { name: 'bound-repo' });
  const worktreeRoot = makeWorktreeRoot(t);
  const baseRef = repo.commit;

  const task = store.createTask({
    title: 'bound worktree',
    workspace_kind: 'worktree',
    workspace_repo_root: repo.root,
    workspace_base_ref: baseRef,
  });
  assert.equal(task.workspace_kind, 'worktree');
  assert.equal(task.workspace_path, null);
  assert.equal(task.workspace_repo_root, repo.root);
  assert.equal(task.workspace_base_ref, baseRef);
  const createdEvent = store.events(task.id).find((event) => event.kind === 'created');
  assert.equal(createdEvent.payload.workspace_repo_root, repo.root);
  assert.equal(createdEvent.payload.workspace_base_ref, baseRef);

  const bindCalls = [];
  const spawns = [];
  const dispatcher = makeDispatcher(t, store, clock, {
    profileId: 'board-profile',
    worktreeRoot,
    // Injected seam wrapping the real helper: assert the dispatcher passes the
    // exact scope/base inputs and gets a genuinely bound path back.
    bindWorktree: (options) => {
      bindCalls.push(options);
      return bindWorktree(options);
    },
    spawnWorker: (claimed, workspacePath) => {
      spawns.push({ taskId: claimed.id, workspacePath });
      return { pid: process.pid, runId: 'run-bound-1', startedAt: 'fp-bound-1' };
    },
  });

  const result = await dispatcher.tick();
  assert.deepEqual(result.spawnFailures, []);
  assert.deepEqual(result.worktreeBlocked, []);
  assert.equal(result.spawned.length, 1);
  const entry = result.spawned[0];
  assert.equal(entry.taskId, task.id);
  assert.equal(bindCalls.length, 1);
  assert.deepEqual(bindCalls[0], {
    repoRoot: repo.root,
    worktreeRoot,
    profileId: 'board-profile',
    taskId: task.id,
    baseRef,
  });

  assert.equal(spawns.length, 1);
  const boundPath = spawns[0].workspacePath;
  assert.ok(path.isAbsolute(boundPath));
  assert.ok(boundPath.startsWith(`${worktreeRoot}${path.sep}`));
  assert.notEqual(boundPath, repo.root);
  assert.notEqual(boundPath, task.workspace_path);
  assert.equal(entry.workspace, boundPath);
  assert.equal(entry.repoRoot, repo.root);
  assert.equal(entry.baseCommit, repo.commit);
  assert.ok(entry.bindingPath && fs.existsSync(entry.bindingPath));

  // recordSpawn writes the bound path, never the source repository root.
  const after = store.getTask(task.id);
  assert.equal(after.workspace_path, boundPath);
  assert.equal(after.status, 'running');
  assert.equal(fs.existsSync(path.join(repo.root, '.cortex-bindings')), false);
});

test('worktree binding inputs are typed, aliased and rejected off-kind', (t) => {
  const { store } = setup(t);
  const repoPath = path.join(os.tmpdir(), `cortex-kanban-shape-${process.pid}`);

  const camel = store.createTask({
    title: 'camel case binding inputs',
    status: 'triage',
    workspaceKind: 'worktree',
    workspaceRepoRoot: repoPath,
    workspaceBaseRef: 'main',
  });
  assert.equal(camel.workspace_repo_root, repoPath);
  assert.equal(camel.workspace_base_ref, 'main');

  const throwsCode = (code) => (error) =>
    error instanceof KanbanError && error.code === code;

  assert.throws(
    () =>
      store.createTask({
        title: 'relative repo root',
        workspace_kind: 'worktree',
        workspace_repo_root: 'relative/repo',
      }),
    throwsCode('invalid_workspace_repo_root')
  );
  assert.throws(
    () =>
      store.createTask({
        title: 'whitespace base ref',
        workspace_kind: 'worktree',
        workspace_repo_root: repoPath,
        workspace_base_ref: 'bad ref',
      }),
    throwsCode('invalid_workspace_base_ref')
  );
  assert.throws(
    () =>
      store.createTask({
        title: 'leading dash base ref',
        workspace_kind: 'worktree',
        workspace_repo_root: repoPath,
        workspace_base_ref: '-nope',
      }),
    throwsCode('invalid_workspace_base_ref')
  );
  assert.throws(
    () => store.createTask({ title: 'scratch repo root', workspace_repo_root: repoPath }),
    throwsCode('invalid_workspace_repo_root')
  );
  assert.throws(
    () =>
      store.createTask({
        title: 'dir repo root',
        workspace_kind: 'dir',
        workspace_path: repoPath,
        workspace_repo_root: repoPath,
      }),
    throwsCode('invalid_workspace_repo_root')
  );
  assert.throws(
    () => store.createTask({ title: 'scratch base ref', workspace_base_ref: 'main' }),
    throwsCode('invalid_workspace_base_ref')
  );
});

test('worktree retry reuses the same bound path and the helper reports reuse', async (t) => {
  const { store, clock } = setup(t);
  const repo = makeGitRepo(t, { name: 'reuse-repo' });
  const worktreeRoot = makeWorktreeRoot(t);
  const task = store.createTask({
    title: 'reused worktree',
    workspace_kind: 'worktree',
    workspace_repo_root: repo.root,
  });

  const spawns = [];
  let alive = true;
  const dispatcher = makeDispatcher(t, store, clock, {
    profileId: 'board-profile',
    worktreeRoot,
    isWorkerAlive: () => alive,
    spawnWorker: (claimed, workspacePath) => {
      spawns.push(workspacePath);
      return {
        pid: 424_242,
        runId: `run-reuse-${spawns.length}`,
        startedAt: `fp-reuse-${spawns.length}`,
      };
    },
  });

  const first = await dispatcher.tick();
  assert.equal(first.spawned.length, 1);
  const firstPath = spawns[0];
  assert.equal(first.spawned[0].workspace, firstPath);

  // Real bindWorktree integration: the same (profileId, taskId) scope is
  // reused without creating a second worktree.
  const direct = bindWorktree({
    repoRoot: repo.root,
    worktreeRoot,
    profileId: 'board-profile',
    taskId: task.id,
    baseRef: task.workspace_base_ref || undefined,
  });
  assert.equal(direct.worktreePath, firstPath);
  assert.equal(direct.created, false);
  assert.equal(direct.reused, true);

  // Crash recovery rewinds the card; the next tick must reuse the same path.
  alive = false;
  const second = await dispatcher.tick();
  assert.equal(second.recovered.length, 1);
  assert.equal(second.recovered[0].reason, 'crashed');
  assert.deepEqual(second.worktreeBlocked, []);
  assert.equal(second.spawned.length, 1);
  assert.equal(spawns.length, 2);
  assert.equal(spawns[1], firstPath);
  assert.equal(second.spawned[0].workspace, firstPath);
  assert.equal(store.getTask(task.id).status, 'running');
});

test('worktree base ref pins the bound commit', async (t) => {
  const { store, clock } = setup(t);
  const repo = makeGitRepo(t, { name: 'pin-repo' });
  const firstCommit = repo.commit;
  const worktreeRoot = makeWorktreeRoot(t);

  fs.writeFileSync(path.join(repo.root, 'README.md'), 'second\n');
  runGit(repo.root, ['add', 'README.md']);
  runGit(repo.root, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'second']);
  const headCommit = runGit(repo.root, ['rev-parse', 'HEAD']);
  assert.notEqual(headCommit, firstCommit);
  runGit(repo.root, ['-c', 'tag.gpgSign=false', 'tag', 'base-tag', firstCommit]);

  const task = store.createTask({
    title: 'pinned worktree',
    workspace_kind: 'worktree',
    workspace_repo_root: repo.root,
    workspace_base_ref: 'base-tag',
  });
  const spawns = [];
  const dispatcher = makeDispatcher(t, store, clock, {
    profileId: 'board-profile',
    worktreeRoot,
    spawnWorker: (claimed, workspacePath) => {
      spawns.push(workspacePath);
      return { pid: process.pid, runId: 'run-pinned', startedAt: 'fp-pinned' };
    },
  });

  const result = await dispatcher.tick();
  assert.deepEqual(result.worktreeBlocked, []);
  assert.equal(result.spawned.length, 1);
  assert.equal(result.spawned[0].baseRef, 'base-tag');
  assert.equal(result.spawned[0].baseCommit, firstCommit);

  const boundPath = spawns[0];
  assert.equal(runGit(boundPath, ['rev-parse', 'HEAD']), firstCommit);
  assert.equal(store.getTask(task.id).workspace_path, boundPath);
});

test('legacy unbound worktree cards block while scratch and dir still spawn', async (t) => {
  const { store, clock } = setup(t);
  const worktreeRoot = makeWorktreeRoot(t);
  const legacyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-kanban-legacy-'));
  t.after(() => fs.rmSync(legacyRoot, { recursive: true, force: true }));
  const legacyPath = path.join(legacyRoot, 'worktree');
  const legacy = store.createTask({
    title: 'legacy worktree',
    workspace_kind: 'worktree',
    workspace_path: legacyPath,
  });
  const legacyNoPath = store.createTask({
    title: 'legacy worktree without a path',
    workspace_kind: 'worktree',
  });
  const scratch = store.createTask({ title: 'scratch card' });
  const sharedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-kanban-dir-'));
  t.after(() => fs.rmSync(sharedDir, { recursive: true, force: true }));
  const dir = store.createTask({
    title: 'dir card',
    workspace_kind: 'dir',
    workspace_path: sharedDir,
  });

  const spawns = [];
  const dispatcher = makeDispatcher(t, store, clock, {
    profileId: 'board-profile',
    worktreeRoot,
    spawnWorker: (claimed, workspacePath) => {
      spawns.push({ taskId: claimed.id, workspacePath });
      return {
        pid: process.pid,
        runId: `run-legacy-${spawns.length}`,
        startedAt: 'fp-legacy',
      };
    },
  });

  const result = await dispatcher.tick();
  assert.equal(result.spawned.length, 2);
  assert.deepEqual(
    result.spawned.map((entry) => entry.taskId).sort(),
    [scratch.id, dir.id].sort()
  );
  assert.deepEqual(
    spawns.map((entry) => entry.taskId).sort(),
    [scratch.id, dir.id].sort()
  );
  assert.equal(result.spawnFailures.length, 0);
  assert.equal(result.autoBlocked.length, 0);
  assert.equal(result.worktreeBlocked.length, 2);

  const blockedById = new Map(result.worktreeBlocked.map((item) => [item.taskId, item]));
  const legacyBlocked = blockedById.get(legacy.id);
  assert.equal(legacyBlocked.code, 'WORKTREE_REPO_ROOT_REQUIRED');
  assert.match(legacyBlocked.reason, /workspace_repo_root/);
  assert.match(legacyBlocked.reason, /No files were modified/);
  assert.ok(legacyBlocked.reason.includes(legacyPath));
  assert.match(legacyBlocked.reason, /workspace_kind/);
  assert.match(
    blockedById.get(legacyNoPath.id).reason,
    /workspace_repo_root/
  );

  const legacyAfter = store.getTask(legacy.id);
  assert.equal(legacyAfter.status, 'blocked');
  assert.equal(legacyAfter.block_kind, 'needs_input');
  assert.equal(legacyAfter.workspace_path, legacyPath, 'legacy workspace_path is preserved');
  assert.equal(legacyAfter.consecutive_failures, 0);
  assert.equal(fs.existsSync(legacyPath), false, 'no path was created');
  assert.equal(fs.existsSync(path.join(worktreeRoot, legacy.id)), false);
  assert.equal(fs.existsSync(path.join(store.worktreeRoot, legacy.id)), false);

  // Scratch and dir keep their exact existing behavior.
  const scratchSpawn = spawns.find((entry) => entry.taskId === scratch.id);
  assert.equal(scratchSpawn.workspacePath, path.join(store.workspaceRoot, scratch.id));
  assert.ok(fs.existsSync(scratchSpawn.workspacePath));
  const dirSpawn = spawns.find((entry) => entry.taskId === dir.id);
  assert.equal(dirSpawn.workspacePath, path.resolve(sharedDir));
  assert.equal(store.getTask(scratch.id).status, 'running');
  assert.equal(store.getTask(dir.id).status, 'running');

  // Blocked worktree cards are not retried and never reach spawnWorker.
  const second = await dispatcher.tick();
  assert.deepEqual(second.worktreeBlocked, []);
  assert.equal(spawns.length, 2);
});

test('worktree binding fails closed when the card points at a different repository', async (t) => {
  const { store, clock } = setup(t);
  const repoA = makeGitRepo(t, { name: 'wrong-repo-a' });
  const repoB = makeGitRepo(t, { name: 'wrong-repo-b' });
  const worktreeRoot = makeWorktreeRoot(t);
  const task = store.createTask({
    title: 'reassigned repo',
    workspace_kind: 'worktree',
    workspace_repo_root: repoA.root,
  });

  const spawns = [];
  const dispatcher = makeDispatcher(t, store, clock, {
    profileId: 'board-profile',
    worktreeRoot,
    isWorkerAlive: () => false,
    spawnWorker: (claimed, workspacePath) => {
      spawns.push(workspacePath);
      return {
        pid: 777_777,
        runId: `run-wrong-repo-${spawns.length}`,
        startedAt: `fp-wrong-repo-${spawns.length}`,
      };
    },
  });

  const first = await dispatcher.tick();
  assert.equal(first.spawned.length, 1);
  const boundPath = spawns[0];
  assert.ok(fs.existsSync(boundPath));

  // Simulate reassigning the same card (same binding scope) to another repo.
  // There is no update API yet, so mutate the test-only DB directly.
  const db = new DatabaseSync(store.dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.prepare('UPDATE tasks SET workspace_repo_root = ? WHERE id = ?').run(
      repoB.root,
      task.id
    );
  } finally {
    db.close();
  }

  const second = await dispatcher.tick();
  assert.equal(second.spawned.length, 0);
  assert.equal(spawns.length, 1, 'spawnWorker is never called after a binding failure');
  assert.equal(second.worktreeBlocked.length, 1);
  const blocked = second.worktreeBlocked[0];
  assert.equal(blocked.taskId, task.id);
  assert.equal(blocked.code, 'BINDING_REPO_MISMATCH');
  assert.match(blocked.reason, /BINDING_REPO_MISMATCH/);
  assert.match(blocked.reason, /different repository/);
  assert.match(blocked.reason, /No files were modified/);

  const after = store.getTask(task.id);
  assert.equal(after.status, 'blocked');
  assert.equal(after.block_kind, 'needs_input');
  assert.equal(after.workspace_repo_root, repoB.root);
  assert.equal(
    after.consecutive_failures,
    1,
    'binding failures do not spend the transient retry budget'
  );
  assert.equal(after.workspace_path, boundPath, 'bound workspace_path is preserved');
  assert.ok(fs.existsSync(boundPath), 'bound worktree is never deleted');
  assert.ok(fs.existsSync(path.join(worktreeRoot, '.cortex-bindings')));
});

test('dispatcher without a profileId fails closed before spawning worktree cards', async (t) => {
  const { store, clock } = setup(t);
  const repo = makeGitRepo(t, { name: 'unconfigured-repo' });
  const worktreeRoot = makeWorktreeRoot(t);
  const task = store.createTask({
    title: 'needs dispatcher config',
    workspace_kind: 'worktree',
    workspace_repo_root: repo.root,
  });

  let calls = 0;
  const dispatcher = makeDispatcher(t, store, clock, {
    worktreeRoot,
    spawnWorker: () => {
      calls += 1;
      return { pid: process.pid, runId: 'run-config', startedAt: 'fp-config' };
    },
  });

  const result = await dispatcher.tick();
  assert.equal(calls, 0);
  assert.equal(result.spawned.length, 0);
  assert.equal(result.worktreeBlocked.length, 1);
  assert.equal(result.worktreeBlocked[0].code, 'WORKTREE_BINDING_CONFIG_REQUIRED');
  assert.match(result.worktreeBlocked[0].reason, /profileId/);
  assert.match(result.worktreeBlocked[0].reason, /No files were modified/);

  const after = store.getTask(task.id);
  assert.equal(after.status, 'blocked');
  assert.equal(after.block_kind, 'needs_input');
  assert.equal(after.consecutive_failures, 0);
  assert.equal(fs.existsSync(path.join(worktreeRoot, '.cortex-bindings')), false);
});

test('v2 boards migrate additively to v4 without losing worktree cards', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-kanban-migrate-'));
  const dbPath = path.join(dir, 'kanban.db');
  const legacyPath = path.join(dir, 'legacy-worktree');
  const seed = new DatabaseSync(dbPath);
  try {
    seed.exec(`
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
      PRAGMA user_version = 2;
    `);
    seed
      .prepare(
        `INSERT INTO tasks
           (id, title, status, created_at, updated_at, workspace_kind, workspace_path)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run('t_v2card', 'legacy v2 worktree', 'ready', START, START, 'worktree', legacyPath);
  } finally {
    seed.close();
  }

  const store = createKanbanStore({ dbPath });
  t.after(() => {
    try {
      store.close();
    } catch {
      // Best-effort cleanup.
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const task = store.getTask('t_v2card');
  assert.ok(task, 'v2 card survives migration');
  assert.equal(task.title, 'legacy v2 worktree');
  assert.equal(task.status, 'ready');
  assert.equal(task.workspace_kind, 'worktree');
  assert.equal(task.workspace_path, legacyPath);
  assert.equal(task.workspace_repo_root, null);
  assert.equal(task.workspace_base_ref, null);

  // The migrated columns are physically present and the version is bumped.
  const probe = new DatabaseSync(dbPath);
  try {
    probe.exec('PRAGMA busy_timeout = 5000');
    const columns = probe
      .prepare('PRAGMA table_info(tasks)')
      .all()
      .map((column) => column.name);
    assert.ok(columns.includes('workspace_repo_root'));
    assert.ok(columns.includes('workspace_base_ref'));
    assert.equal(
      Number(probe.prepare('PRAGMA user_version').get().user_version),
      4
    );
  } finally {
    probe.close();
  }

  // Migrated cards remain claimable.
  const claimed = store.claim('t_v2card', { owner: 'migrated-worker' });
  assert.equal(claimed.status, 'running');
  assert.equal(claimed.workspace_repo_root, null);
});
