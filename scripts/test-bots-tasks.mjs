/**
 * P1 group-task confirmation and stale-poll regression tests.
 *
 * These tests exercise the dependency-free confirmation policy that lives in
 * src/components/bots/RoomTasksPanel.tsx. The policy block is transpiled from
 * the production source (same technique as test-project-removal.mjs) so the
 * tests cover the shipped logic rather than a copy. Static assertions lock the
 * React wiring: the dialog must render the frozen assignment, revalidate it
 * against the current snapshot before submit, and polling must never apply a
 * snapshot that overlaps a mutation.
 *
 * Run: node --test scripts/test-bots-tasks.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const sourcePath = path.join(repoRoot, 'src/components/bots/RoomTasksPanel.tsx');
const source = fs.readFileSync(sourcePath, 'utf8');

const POLICY_START = '// --- pure task confirmation policy';
const POLICY_END = '// --- end pure task confirmation policy';

async function loadPolicy() {
  const start = source.indexOf(POLICY_START);
  const end = source.indexOf(POLICY_END);
  assert.ok(
    start >= 0 && end > start,
    'RoomTasksPanel must expose its dependency-free confirmation policy for tests'
  );
  const output = ts.transpileModule(source.slice(start, end), {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2020,
      isolatedModules: true,
    },
  }).outputText;
  const url = `data:text/javascript;base64,${Buffer.from(output, 'utf8').toString('base64')}`;
  return import(url);
}

const policy = await loadPolicy();

const agent = (id, name = `${id} Agent`) => ({ id, name, transport: 'acp' });
const member = (id, agents = [], imageReady = false) => ({
  id,
  name: id.toUpperCase(),
  agents,
  imageReady,
});
const makeTask = (overrides = {}) => ({
  id: 'task-1',
  title: 'Fixture task',
  prompt: 'Do the fixture work',
  kind: 'delegate',
  projectName: 'project',
  cwd: '/tmp/project',
  status: 'pending',
  ...overrides,
});

// ---------------------------------------------------------------------------
// Frozen assignment
// ---------------------------------------------------------------------------

test('confirmation freezes the exact member, agent, status and project', () => {
  const chosen = member('alpha', [agent('a1'), agent('a2')]);
  const task = makeTask();

  const frozen = policy.freezeTaskAssignment(task, chosen, chosen.agents[1]);
  assert.deepEqual(frozen, {
    taskId: 'task-1',
    status: 'pending',
    cwd: '/tmp/project',
    botId: 'alpha',
    botName: 'ALPHA',
    agentId: 'a2',
    agentName: 'a2 Agent',
  });
  assert.deepEqual(policy.taskStartBody(frozen), {
    action: 'start',
    id: 'task-1',
    botId: 'alpha',
    agentId: 'a2',
  });
});

test('an eligible member disappearing during confirmation is invalid, not a fallback', () => {
  const chosen = member('alpha', [agent('a1')]);
  const task = makeTask();
  const frozen = policy.freezeTaskAssignment(task, chosen, chosen.agents[0]);
  assert.ok(frozen);

  // The 1.3s poll now returns a room where alpha is gone and beta is first.
  const currentMembers = [member('beta', [agent('b1')])];
  assert.equal(
    policy.assignmentIssue(task, currentMembers, frozen),
    '所选成员已不在当前群聊，请重新选择后再执行。'
  );
  // Submitting still targets the frozen member; it never silently picks beta.
  assert.equal(policy.taskStartBody(frozen).botId, 'alpha');
  assert.notEqual(policy.taskStartBody(frozen).botId, currentMembers[0].id);
});

test('a selected external Agent disappearing during confirmation is invalid', () => {
  const chosen = member('alpha', [agent('a1'), agent('a2')]);
  const task = makeTask();
  const frozen = policy.freezeTaskAssignment(task, chosen, chosen.agents[0]);
  assert.ok(frozen);

  // alpha remains, but a1 is revoked; a2 is still eligible and would be the
  // render-time fallback. Confirmation must not silently swap to a2.
  const currentMembers = [member('alpha', [agent('a2')])];
  assert.equal(
    policy.assignmentIssue(task, currentMembers, frozen),
    '所选外部 Agent 已不可用，请重新选择后再执行。'
  );
  assert.equal(policy.taskStartBody(frozen).agentId, 'a1');
});

test('status or project changing while confirmation is open invalidates it', () => {
  const chosen = member('alpha', [agent('a1')]);
  const frozen = policy.freezeTaskAssignment(makeTask(), chosen, chosen.agents[0]);
  assert.ok(frozen);

  assert.equal(
    policy.assignmentIssue(makeTask({ status: 'running' }), [chosen], frozen),
    '任务状态已变化，请重新确认任务后再执行。'
  );
  assert.equal(
    policy.assignmentIssue(makeTask({ cwd: '/tmp/other' }), [chosen], frozen),
    '任务项目已变化，请重新选择后再执行。'
  );
  assert.equal(policy.assignmentIssue(makeTask(), [chosen], frozen), '');
});

test('image tasks require a still-ready member at freeze and submit time', () => {
  const task = makeTask({ kind: 'image' });
  assert.equal(policy.freezeTaskAssignment(task, member('alpha'), undefined), null);

  const ready = member('alpha', [], true);
  const frozen = policy.freezeTaskAssignment(task, ready, undefined);
  assert.deepEqual(policy.taskStartBody(frozen), {
    action: 'start',
    id: 'task-1',
    botId: 'alpha',
  });
  assert.equal(
    policy.assignmentIssue(task, [member('alpha', [], false)], frozen),
    '所选成员的生图配置已不可用，请重新选择后再执行。'
  );
});

// ---------------------------------------------------------------------------
// Stale polling
// ---------------------------------------------------------------------------

test('older GET snapshots cannot revert start/cancel/review mutation responses', () => {
  const mutations = [
    ['start', 'pending', 'running'],
    ['cancel', 'running', 'cancelled'],
    ['review accept', 'review', 'completed'],
    ['review return', 'review', 'returned'],
  ];

  for (const [label, before, after] of mutations) {
    let epoch = 0;
    let latestTicket = 0;

    // A poll GET is already in flight when the mutation starts.
    const staleTicket = ++latestTicket;
    const staleEpoch = epoch;

    // The mutation begins, then its response is applied.
    epoch += 1;
    let data = policy.applyTaskResult(
      { tasks: [makeTask({ status: before })], members: [] },
      makeTask({ status: after })
    );
    assert.equal(data.tasks[0].status, after, `${label}: mutation response must apply`);

    // The mutation finishes; an older GET arriving now must be discarded.
    epoch += 1;
    const applies = policy.pollResponseApplies(staleTicket, latestTicket, staleEpoch, epoch);
    assert.equal(applies, false, `${label}: an older GET must not be applied`);
    if (applies) {
      data = { ...data, tasks: [makeTask({ status: before })] };
    }
    assert.equal(data.tasks[0].status, after, `${label}: stale GET reverted the mutation`);

    // A poll started after the mutation is current and may apply.
    const freshTicket = ++latestTicket;
    const freshEpoch = epoch;
    assert.equal(
      policy.pollResponseApplies(freshTicket, latestTicket, freshEpoch, epoch),
      true,
      `${label}: a post-mutation GET must be applied`
    );
  }
});

test('an out-of-order GET response never wins over a newer request', () => {
  const olderTicket = 1;
  const latestTicket = 2;
  assert.equal(policy.pollResponseApplies(olderTicket, latestTicket, 3, 3), false);
  assert.equal(policy.pollResponseApplies(latestTicket, latestTicket, 3, 3), true);
});

test('task mutation responses keep task state, retry, stop and review actions intact', () => {
  const running = policy.applyTaskResult(
    { tasks: [makeTask({ status: 'pending' }), makeTask({ id: 'task-2', status: 'review' })], members: [] },
    makeTask({ status: 'running' })
  );
  assert.equal(running.tasks.find((task) => task.id === 'task-1').status, 'running');
  assert.equal(running.tasks.find((task) => task.id === 'task-2').status, 'review');
  assert.equal(running.tasks.length, 2);

  for (const status of ['pending', 'failed', 'returned', 'cancelled']) {
    assert.equal(policy.taskCanStart(status), true, `${status} must remain retryable`);
  }
  for (const status of ['running', 'review', 'completed']) {
    assert.equal(policy.taskCanStart(status), false, `${status} must not be startable`);
  }
});

// ---------------------------------------------------------------------------
// UI wiring (the policy above must actually be used by the component)
// ---------------------------------------------------------------------------

test('TaskRow freezes confirmation and revalidates before submitting', () => {
  assert.match(
    source,
    /useState<TaskAssignment \| null>\(null\)/,
    'confirmation state must hold a frozen assignment, not a boolean'
  );
  assert.match(source, /const frozen = freezeTaskAssignment\(task, member, agent\);/);
  assert.match(source, /setConfirm\(frozen\)/);
  assert.match(source, /const issue = assignmentIssue\(task, members, confirm\);/);
  assert.match(source, /if \(issue\) \{ setConfirm\(null\); setNotice\(issue\); return; \}/);
  assert.match(source, /change\(taskStartBody\(confirm\)\)/);

  const dialogStart = source.indexOf('{confirm &&');
  const dialogEnd = source.indexOf('>取消</button>', dialogStart);
  assert.ok(dialogStart >= 0 && dialogEnd > dialogStart, 'the confirmation dialog must be rendered');
  const dialog = source.slice(dialogStart, dialogEnd);
  assert.match(dialog, /confirm\.agentName \|\| confirm\.botName/);
  assert.match(dialog, /confirm\.cwd/);
  assert.doesNotMatch(
    dialog,
    /member\?\.|agent\?\./,
    'the confirmation dialog must not render live fallback selections'
  );
  // The notice lives outside the startable-only block so status changes that
  // hide the action controls still explain why confirmation was invalidated.
  assert.match(source, /role="alert" className="text-xs text-rose-700">\{notice\}/);
});

test('polling is suspended during mutations and guarded by ticket plus epoch', () => {
  assert.match(source, /const pollTicket = useRef\(0\);/);
  assert.match(source, /const mutationEpoch = useRef\(0\);/);
  assert.match(source, /const mutationPending = useRef\(false\);/);
  assert.match(
    source,
    /pollResponseApplies\(ticket, pollTicket\.current, epoch, mutationEpoch\.current\)/,
    'poll results must be checked against their ticket and mutation epoch'
  );
  assert.match(
    source,
    /if \(mutationPending\.current\) \{\s*timer = setTimeout\(reload, 1300\);\s*return;\s*\}/,
    'polling must not start a GET while a mutation is pending'
  );
});

test('duplicate mutations are rejected while one is pending', () => {
  assert.match(
    source,
    /if \(mutationPending\.current\) return false;/,
    'change() must synchronously reject duplicate calls'
  );
  assert.match(source, /mutationPending\.current = true;/);
  assert.match(source, /mutationEpoch\.current \+= 1;/);
  assert.match(source, /mutationPending\.current = false;/);
});

test('existing stop, verify and retry controls remain wired', () => {
  assert.match(source, /action: 'cancel', id: task\.id/);
  assert.match(source, /action: 'review', id: task\.id, accepted: true/);
  assert.match(source, /action: 'review', id: task\.id, accepted: false/);
  assert.match(source, /const canStart = taskCanStart\(task\.status\);/);
});
