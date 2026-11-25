import assert from 'node:assert/strict';
import test from 'node:test';
import {
  chatTurnContextKey,
  createChatTurnController,
} from '../src/components/chat/chatTurnActions.ts';

const tick = () => new Promise((resolve) => setImmediate(resolve));

function makeMessage(id, role, content, extra = {}) {
  return { id, role, content, timestamp: '10:00', ...extra };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createHarness(options = {}) {
  const context = {
    sessionId: options.sessionId ?? 'session-a',
    profileId: options.profileId ?? 'profile-1',
    epoch: 0,
  };
  const defaultMessages = [
    makeMessage('m-user', 'user', 'original question'),
    makeMessage('m-assistant', 'assistant', 'original answer'),
  ];
  const sessions = new Map([
    [context.sessionId, (options.messages ?? defaultMessages).map((m) => ({ ...m }))],
  ]);
  const state = {
    context,
    sessions,
    streaming: {},
    drafts: [],
    truncations: [],
    sends: [],
    rewindCalls: 0,
    rewinds: [],
    pending: new Set(),
    pendingChanges: [],
    failures: [],
    commits: [],
  };

  const deps = {
    currentContext: () => state.context,
    sessionMessages: (sessionId) => state.sessions.get(sessionId),
    isSessionStreaming: (sessionId) => Boolean(state.streaming[sessionId]),
    truncateMessagesFrom: (messageId) => {
      const activeId = state.context.sessionId;
      const active = state.sessions.get(activeId) ?? [];
      const index = active.findIndex((message) => message.id === messageId);
      state.truncations.push(messageId);
      if (index >= 0) state.sessions.set(activeId, active.slice(0, index));
    },
    setDraftPrompt: (text) => state.drafts.push(text),
    reasoningLevel: () => options.reasoningLevel ?? 2,
    rewind: () => {
      state.rewindCalls += 1;
      const pendingRewind = deferred();
      state.rewinds.push(pendingRewind);
      return pendingRewind.promise;
    },
    sendPrompt: (text, attachments, reasoningLevel, sendOptions) => {
      state.sends.push({
        text,
        attachments,
        reasoningLevel,
        sendOptions,
        sessionId: state.context.sessionId,
      });
      // Mirror the engine: sendPrompt marks the target session streaming
      // before its first await.
      state.streaming[state.context.sessionId] = true;
      return Promise.resolve();
    },
  };

  const controller = createChatTurnController(deps, {
    onPendingChange: (key, pending) => {
      if (pending) state.pending.add(key);
      else state.pending.delete(key);
      state.pendingChanges.push([key, pending]);
    },
    onFailure: (failure) => state.failures.push(failure),
    onTurnCommitted: (kind) => state.commits.push(kind),
  });

  return { state, controller, contextKey: chatTurnContextKey(context) };
}

function idsIn(state, sessionId = 'session-a') {
  return (state.sessions.get(sessionId) ?? []).map((message) => message.id);
}

function switchConversation(harness, sessionId, messages) {
  harness.state.context = {
    ...harness.state.context,
    sessionId,
    epoch: harness.state.context.epoch + 1,
  };
  if (!harness.state.sessions.has(sessionId)) {
    harness.state.sessions.set(sessionId, messages);
  }
}

test('rewind rejection preserves the answer and never sends with stale context', async () => {
  const harness = createHarness();
  const assistant = harness.state.sessions.get('session-a')[1];

  const action = harness.controller.regenerate(assistant);
  await tick();
  assert.equal(harness.state.rewindCalls, 1);
  harness.state.rewinds[0].reject(new Error('get_entries failed'));

  const outcome = await action;
  await tick();

  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.failure.reason, 'rewind-unavailable');
  assert.match(outcome.failure.message, /原对话已保留/);
  assert.deepEqual(harness.state.truncations, []);
  assert.equal(harness.state.sends.length, 0);
  assert.deepEqual(idsIn(harness.state), ['m-user', 'm-assistant']);
  assert.equal(harness.state.drafts.length, 0);
  assert.equal(harness.state.failures.length, 1);
  assert.deepEqual(harness.state.pendingChanges.at(-1), [
    harness.contextKey,
    false,
  ]);
});

test('a missing connection on reopened history is a visible failure, not a fresh send', async () => {
  const harness = createHarness({
    messages: [
      makeMessage('persisted-user', 'user', 'restored question'),
      makeMessage('persisted-assistant', 'assistant', 'restored answer'),
    ],
  });
  const assistant = harness.state.sessions.get('session-a')[1];

  const action = harness.controller.regenerate(assistant);
  await tick();
  harness.state.rewinds[0].reject(new Error('核心引擎未连接'));

  const outcome = await action;
  await tick();

  assert.equal(outcome.status, 'failed');
  assert.match(outcome.failure.message, /核心引擎未连接/);
  assert.match(outcome.failure.message, /请检查连接后重试/);
  assert.equal(harness.state.sends.length, 0);
  assert.deepEqual(idsIn(harness.state), [
    'persisted-user',
    'persisted-assistant',
  ]);
});

test('successful rewind removes only the answer and resends the captured user turn', async () => {
  const harness = createHarness();
  const assistant = harness.state.sessions.get('session-a')[1];

  const action = harness.controller.regenerate(assistant);
  await tick();

  assert.equal(harness.state.rewindCalls, 1);
  assert.equal(harness.state.pending.size, 1);
  assert.equal(harness.controller.isPending(harness.state.context), true);
  // Nothing visible changes while the engine rewind is pending.
  assert.deepEqual(harness.state.truncations, []);
  assert.deepEqual(idsIn(harness.state), ['m-user', 'm-assistant']);

  harness.state.rewinds[0].resolve(true);
  const outcome = await action;
  await tick();

  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.rewind, 'forked');
  assert.deepEqual(harness.state.truncations, ['m-assistant']);
  assert.deepEqual(idsIn(harness.state), ['m-user']);
  assert.equal(harness.state.sends.length, 1);
  assert.deepEqual(harness.state.sends[0], {
    text: 'original question',
    attachments: [],
    reasoningLevel: 2,
    sendOptions: { reuseUserMessage: true },
    sessionId: 'session-a',
  });
  assert.deepEqual(harness.state.commits, ['regenerate']);
  assert.equal(harness.state.pending.size, 0);
  assert.equal(harness.controller.isPending(harness.state.context), false);
});

test('rewind false is the proven no-context path and still regenerates', async () => {
  const harness = createHarness();
  const assistant = harness.state.sessions.get('session-a')[1];

  const action = harness.controller.regenerate(assistant);
  await tick();
  harness.state.rewinds[0].resolve(false);

  const outcome = await action;
  await tick();

  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.rewind, 'no-context');
  assert.deepEqual(harness.state.truncations, ['m-assistant']);
  assert.equal(harness.state.sends.length, 1);
});

test('a Profile switch during the rewind never commits or sends', async () => {
  const harness = createHarness();
  const assistant = harness.state.sessions.get('session-a')[1];

  const action = harness.controller.regenerate(assistant);
  await tick();
  harness.state.context = {
    sessionId: 'session-a',
    profileId: 'profile-2',
    epoch: 1,
  };
  harness.state.rewinds[0].resolve(true);

  const outcome = await action;
  await tick();

  assert.equal(outcome.status, 'cancelled');
  assert.deepEqual(harness.state.truncations, []);
  assert.equal(harness.state.sends.length, 0);
  assert.deepEqual(idsIn(harness.state), ['m-user', 'm-assistant']);
  assert.equal(harness.state.failures.length, 0);
  assert.equal(harness.state.pending.size, 0);
});

test('a conversation switch during the rewind leaves both conversations untouched', async () => {
  const harness = createHarness();
  const assistant = harness.state.sessions.get('session-a')[1];
  const otherTurn = [
    makeMessage('b-user', 'user', 'other question'),
    makeMessage('b-assistant', 'assistant', 'other answer'),
  ];

  const action = harness.controller.regenerate(assistant);
  await tick();
  switchConversation(harness, 'session-b', otherTurn);
  harness.state.rewinds[0].resolve(true);

  const outcome = await action;
  await tick();

  assert.equal(outcome.status, 'cancelled');
  assert.deepEqual(harness.state.truncations, []);
  assert.equal(harness.state.sends.length, 0);
  assert.deepEqual(idsIn(harness.state, 'session-a'), [
    'm-user',
    'm-assistant',
  ]);
  assert.deepEqual(idsIn(harness.state, 'session-b'), [
    'b-user',
    'b-assistant',
  ]);
  assert.equal(harness.state.failures.length, 0);
});

test('switching away and back still cancels instead of mutating the old view', async () => {
  const harness = createHarness();
  const assistant = harness.state.sessions.get('session-a')[1];

  const action = harness.controller.regenerate(assistant);
  await tick();
  switchConversation(harness, 'session-b', [
    makeMessage('b-user', 'user', 'other question'),
    makeMessage('b-assistant', 'assistant', 'other answer'),
  ]);
  switchConversation(harness, 'session-a', harness.state.sessions.get('session-a'));
  harness.state.rewinds[0].resolve(true);

  const outcome = await action;
  await tick();

  assert.equal(outcome.status, 'cancelled');
  assert.deepEqual(harness.state.truncations, []);
  assert.equal(harness.state.sends.length, 0);
  assert.deepEqual(idsIn(harness.state, 'session-a'), [
    'm-user',
    'm-assistant',
  ]);
  assert.equal(harness.state.failures.length, 1);
  assert.equal(harness.state.failures[0].reason, 'conversation-changed');
  assert.match(harness.state.failures[0].message, /切换过对话/);
  assert.match(harness.state.failures[0].message, /原消息已保留/);
});

test('a rewind rejected after a switch stays silent in the new conversation', async () => {
  const harness = createHarness();
  const assistant = harness.state.sessions.get('session-a')[1];

  const action = harness.controller.regenerate(assistant);
  await tick();
  switchConversation(harness, 'session-b', [
    makeMessage('b-user', 'user', 'other question'),
    makeMessage('b-assistant', 'assistant', 'other answer'),
  ]);
  // Profile teardown rejects the in-flight RPC exactly like the engine does.
  harness.state.rewinds[0].reject(new Error('Profile 已切换，请求已取消'));

  const outcome = await action;
  await tick();

  assert.equal(outcome.status, 'cancelled');
  assert.equal(harness.state.failures.length, 0);
  assert.deepEqual(harness.state.truncations, []);
  assert.equal(harness.state.sends.length, 0);
  assert.deepEqual(idsIn(harness.state, 'session-a'), [
    'm-user',
    'm-assistant',
  ]);
  assert.deepEqual(idsIn(harness.state, 'session-b'), [
    'b-user',
    'b-assistant',
  ]);
  assert.equal(harness.state.pending.size, 0);
});

test('a rewind rejected after switching away and back explains the cancellation', async () => {
  const harness = createHarness();
  const assistant = harness.state.sessions.get('session-a')[1];

  const action = harness.controller.regenerate(assistant);
  await tick();
  switchConversation(harness, 'session-b', [
    makeMessage('b-user', 'user', 'other question'),
    makeMessage('b-assistant', 'assistant', 'other answer'),
  ]);
  switchConversation(harness, 'session-a', harness.state.sessions.get('session-a'));
  harness.state.rewinds[0].reject(new Error('核心引擎连接已断开'));

  const outcome = await action;
  await tick();

  assert.equal(outcome.status, 'cancelled');
  assert.equal(harness.state.failures.length, 1);
  assert.equal(harness.state.failures[0].reason, 'conversation-changed');
  assert.match(harness.state.failures[0].message, /切换过对话/);
  assert.deepEqual(harness.state.truncations, []);
  assert.equal(harness.state.sends.length, 0);
  assert.deepEqual(idsIn(harness.state, 'session-a'), [
    'm-user',
    'm-assistant',
  ]);
});

test('duplicate rapid regenerate clicks share one rewind and one send', async () => {
  const harness = createHarness();
  const assistant = harness.state.sessions.get('session-a')[1];

  const first = harness.controller.regenerate(assistant);
  const second = harness.controller.regenerate(assistant);
  await tick();

  const secondOutcome = await second;
  assert.equal(secondOutcome.status, 'ignored');
  assert.equal(secondOutcome.reason, 'pending');
  assert.equal(harness.state.rewindCalls, 1);
  assert.equal(harness.state.pending.size, 1);

  harness.state.rewinds[0].resolve(true);
  const firstOutcome = await first;
  await tick();

  assert.equal(firstOutcome.status, 'completed');
  assert.deepEqual(harness.state.truncations, ['m-assistant']);
  assert.equal(harness.state.sends.length, 1);
});

test('edit waits for the rewind before truncating and filling the editor', async () => {
  const harness = createHarness();
  const user = harness.state.sessions.get('session-a')[0];

  const action = harness.controller.editUserMessage(user);
  await tick();

  assert.equal(harness.state.rewindCalls, 1);
  assert.equal(harness.state.pending.size, 1);
  assert.deepEqual(harness.state.truncations, []);
  assert.deepEqual(harness.state.drafts, []);
  assert.deepEqual(idsIn(harness.state), ['m-user', 'm-assistant']);

  harness.state.rewinds[0].resolve(true);
  const outcome = await action;
  await tick();

  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.rewind, 'forked');
  assert.deepEqual(harness.state.truncations, ['m-user']);
  assert.deepEqual(harness.state.drafts, ['original question']);
  assert.equal(harness.state.sends.length, 0);
  assert.deepEqual(harness.state.commits, ['edit']);
  assert.deepEqual(idsIn(harness.state), []);
});

test('edit ignores a duplicate click while its rewind is in flight', async () => {
  const harness = createHarness();
  const user = harness.state.sessions.get('session-a')[0];

  const first = harness.controller.editUserMessage(user);
  const second = harness.controller.editUserMessage(user);
  await tick();

  const secondOutcome = await second;
  assert.equal(secondOutcome.status, 'ignored');
  assert.equal(secondOutcome.reason, 'pending');
  assert.equal(harness.state.rewindCalls, 1);

  harness.state.rewinds[0].resolve(true);
  await first;
  await tick();

  assert.deepEqual(harness.state.truncations, ['m-user']);
  assert.deepEqual(harness.state.drafts, ['original question']);
});

test('a new send racing the edit rewind aborts instead of truncating twice', async () => {
  const harness = createHarness();
  const user = harness.state.sessions.get('session-a')[0];

  const action = harness.controller.editUserMessage(user);
  await tick();

  // The composer starts a new turn while the rewind RPC is still in flight.
  harness.state.sessions.get('session-a').push(
    makeMessage('m-user-2', 'user', 'new prompt sent while pending')
  );
  harness.state.streaming['session-a'] = true;
  harness.state.rewinds[0].resolve(true);

  const outcome = await action;
  await tick();

  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.failure.reason, 'conversation-changed');
  assert.match(outcome.failure.message, /已取消/);
  assert.match(outcome.failure.message, /已保留/);
  assert.deepEqual(harness.state.truncations, []);
  assert.deepEqual(harness.state.drafts, []);
  assert.deepEqual(idsIn(harness.state), [
    'm-user',
    'm-assistant',
    'm-user-2',
  ]);
  assert.equal(harness.state.sends.length, 0);
});

test('a new user turn appended during any pending rewind aborts the action', async () => {
  const harness = createHarness();
  const assistant = harness.state.sessions.get('session-a')[1];

  const action = harness.controller.regenerate(assistant);
  await tick();
  harness.state.sessions
    .get('session-a')
    .push(makeMessage('m-user-2', 'user', 'typed during pending'));
  harness.state.rewinds[0].resolve(true);

  const outcome = await action;
  await tick();

  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.failure.reason, 'conversation-changed');
  assert.deepEqual(harness.state.truncations, []);
  assert.equal(harness.state.sends.length, 0);
  assert.equal(harness.state.drafts.length, 0);
  assert.deepEqual(idsIn(harness.state), [
    'm-user',
    'm-assistant',
    'm-user-2',
  ]);
});

test('pending work is protected per conversation, not globally', async () => {
  const harness = createHarness();
  const assistantA = harness.state.sessions.get('session-a')[1];

  const actionA = harness.controller.regenerate(assistantA);
  await tick();

  switchConversation(harness, 'session-b', [
    makeMessage('b-user', 'user', 'other question'),
    makeMessage('b-assistant', 'assistant', 'other answer'),
  ]);
  const assistantB = harness.state.sessions.get('session-b')[1];
  const actionB = harness.controller.regenerate(assistantB);
  await tick();

  assert.equal(harness.state.rewindCalls, 2);
  assert.equal(harness.state.pending.size, 2);
  assert.equal(harness.controller.isPending({ sessionId: 'session-a', profileId: 'profile-1' }), true);
  assert.equal(harness.controller.isPending({ sessionId: 'session-b', profileId: 'profile-1' }), true);

  harness.state.rewinds[1].resolve(true);
  const outcomeB = await actionB;
  await tick();
  assert.equal(outcomeB.status, 'completed');
  assert.deepEqual(harness.state.truncations, ['b-assistant']);
  assert.equal(harness.state.sends.length, 1);
  assert.equal(harness.state.sends[0].sessionId, 'session-b');

  harness.state.rewinds[0].resolve(true);
  const outcomeA = await actionA;
  await tick();
  assert.equal(outcomeA.status, 'cancelled');
  assert.deepEqual(harness.state.truncations, ['b-assistant']);
  assert.equal(harness.state.sends.length, 1);
  assert.deepEqual(idsIn(harness.state, 'session-a'), [
    'm-user',
    'm-assistant',
  ]);
});

test('only the final user turn can be edited or regenerated', async () => {
  const harness = createHarness({
    messages: [
      makeMessage('u1', 'user', 'first'),
      makeMessage('a1', 'assistant', 'first answer'),
      makeMessage('u2', 'user', 'second'),
      makeMessage('a2', 'assistant', 'second answer'),
    ],
  });

  const editOutcome = await harness.controller.editUserMessage(
    harness.state.sessions.get('session-a')[0]
  );
  const regenOutcome = await harness.controller.regenerate(
    harness.state.sessions.get('session-a')[1]
  );

  assert.equal(editOutcome.status, 'ignored');
  assert.equal(editOutcome.reason, 'not-last-turn');
  assert.equal(regenOutcome.status, 'ignored');
  assert.equal(regenOutcome.reason, 'not-last-turn');
  assert.equal(harness.state.rewindCalls, 0);
  assert.deepEqual(harness.state.truncations, []);
});

test('streaming conversations still ignore edit and regenerate', async () => {
  const harness = createHarness();
  harness.state.streaming['session-a'] = true;

  const editOutcome = await harness.controller.editUserMessage(
    harness.state.sessions.get('session-a')[0]
  );
  const regenOutcome = await harness.controller.regenerate(
    harness.state.sessions.get('session-a')[1]
  );

  assert.equal(editOutcome.status, 'ignored');
  assert.equal(editOutcome.reason, 'streaming');
  assert.equal(regenOutcome.status, 'ignored');
  assert.equal(regenOutcome.reason, 'streaming');
  assert.equal(harness.state.rewindCalls, 0);
});

test('existing attachment limitation is unchanged: only text is replayed', async () => {
  const harness = createHarness({
    messages: [
      makeMessage('m-user', 'user', 'question with attachment', {
        attachments: [
          { id: 'att-1', name: 'notes.txt', size: 12, type: 'text/plain' },
        ],
      }),
      makeMessage('m-assistant', 'assistant', 'answer'),
    ],
  });
  const assistant = harness.state.sessions.get('session-a')[1];

  const action = harness.controller.regenerate(assistant);
  await tick();
  harness.state.rewinds[0].resolve(true);
  await action;
  await tick();

  assert.equal(harness.state.sends.length, 1);
  assert.equal(harness.state.sends[0].text, 'question with attachment');
  assert.deepEqual(harness.state.sends[0].attachments, []);
});
