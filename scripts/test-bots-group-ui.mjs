/**
 * Client-side Bot group store tests.
 *
 * Run: node --test scripts/test-bots-group-ui.mjs
 *
 * The store and its Profile dependency are TypeScript modules. This test
 * transpiles them in-process through a Node loader hook so no build step or
 * real Core is needed. `fetch` is replaced with a small synthetic Core.
 *
 * Scope: optimistic sends, scoped drafts/errors, scoped poll leases, stale
 * poll/load responses, stop routing, and eventId reuse for unknown send
 * delivery. No real Core, credentials or user state is touched.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier) && context.parentURL) {
      for (const suffix of ['.ts', '.tsx', '/index.ts', '/index.tsx']) {
        const url = new URL(specifier + suffix, context.parentURL);
        if (fs.existsSync(fileURLToPath(url))) return nextResolve(url.href, context);
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith('file:') && /\.tsx?$/.test(new URL(url).pathname)) {
      const file = fileURLToPath(url);
      const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
        fileName: file,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
          esModuleInterop: true,
        },
      });
      return { format: 'module', source: outputText, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const { useBotsStore, roomScopeKey } = await import('../src/store/useBotsStore.ts');
const { useProfileStore } = await import('../src/store/useProfileStore.ts');

// ---------------------------------------------------------------------------
// Synthetic Core
// ---------------------------------------------------------------------------

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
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

function makeRoom(id, overrides = {}) {
  return {
    id,
    name: `Room ${id}`,
    members: ['alpha', 'beta'],
    messages: [],
    round: 0,
    leaderId: null,
    workspacePath: null,
    roundLimit: 6,
    dissolvedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeMessage(id, text, overrides = {}) {
  return {
    id,
    author: 'user',
    role: 'user',
    text,
    createdAt: '2026-01-01T00:00:10.000Z',
    ...overrides,
  };
}

class FakeCore {
  constructor(profile = 'p1') {
    this.profile = profile;
    this.bots = [
      { id: 'alpha', title: 'Alpha', source: { kind: 'profile', profileId: 'alpha' }, storageProfileId: 'alpha' },
      { id: 'beta', title: 'Beta', source: { kind: 'profile', profileId: 'beta' }, storageProfileId: 'beta' },
    ];
    this.rooms = new Map();
    this.calls = [];
    this.onGetRoom = null;
    this.onSend = null;
    this.onStop = null;
    this.onListMessages = null;
  }

  addRoom(room) {
    this.rooms.set(room.id, room);
    return room;
  }

  callsFor(path, method = 'GET') {
    return this.calls.filter((call) => call.path === path && call.method === method);
  }

  /** Complete a send like the server: eventId is the dedupe identity. */
  completeSend(roomId, body, extras = {}) {
    const room = this.rooms.get(roomId);
    const userMessage = makeMessage(`user_${body.eventId}`, body.text);
    if (!room.messages.some((message) => message.id === userMessage.id)) {
      room.messages = [...room.messages, userMessage];
      room.updatedAt = userMessage.createdAt;
    }
    return {
      profile: this.profile,
      room: structuredClone(room),
      userMessage,
      plan: null,
      replies: [],
      escalated: false,
      errors: [],
      ...extras,
    };
  }

  async handle(input, init = {}) {
    const url = new URL(String(input));
    const method = (init.method || 'GET').toUpperCase();
    const path = url.pathname;
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    const call = { method, path, body, search: url.searchParams };
    this.calls.push(call);

    if (method === 'GET' && path === '/api/bot-manager/bots') {
      return json({ bots: this.bots });
    }
    if (method === 'GET' && path === '/api/bot-manager/bot-rooms') {
      return json({ rooms: [...this.rooms.values()].map((room) => structuredClone(room)) });
    }

    const match = path.match(/^\/api\/bot-manager\/bot-rooms\/([^/]+)(?:\/([^/]+))?$/);
    if (!match) throw new Error(`unexpected request ${method} ${path}`);
    const roomId = decodeURIComponent(match[1]);
    const action = match[2] || '';

    if (method === 'GET' && !action) {
      if (this.onGetRoom) return this.onGetRoom(roomId, call);
      const room = this.rooms.get(roomId);
      return room
        ? json({ room: structuredClone(room) })
        : json({ error: '群聊不存在', code: 'ROOM_NOT_FOUND' }, 404);
    }
    if (method === 'GET' && action === 'messages') {
      if (this.onListMessages) return this.onListMessages(roomId, call);
      const room = this.rooms.get(roomId);
      if (!room) return json({ error: '群聊不存在', code: 'ROOM_NOT_FOUND' }, 404);
      const afterId = url.searchParams.get('afterId');
      const index = afterId ? room.messages.findIndex((message) => message.id === afterId) : -1;
      return json({ messages: structuredClone(index >= 0 ? room.messages.slice(index + 1) : room.messages) });
    }
    if (method === 'POST' && action === 'send') {
      if (this.onSend) return this.onSend(roomId, body, call);
      return json(this.completeSend(roomId, body));
    }
    if (method === 'POST' && action === 'stop') {
      if (this.onStop) return this.onStop(roomId, call);
      return json({ ok: true });
    }
    throw new Error(`unexpected request ${method} ${path}`);
  }
}

function installCore(t, profile = 'p1') {
  const core = new FakeCore(profile);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => core.handle(input, init);
  t.after(() => {
    useBotsStore.setState({ modalOpen: false });
    useBotsStore.getState().setModalOpen(false);
    globalThis.fetch = originalFetch;
  });
  return core;
}

function resetStore(profile = 'p1') {
  useBotsStore.setState({ modalOpen: false });
  useProfileStore.setState({
    currentProfileId: profile,
    profiles: [{ id: profile, isDefault: false, home: '', description: '', model: null, createdAt: null }],
    loaded: true,
    loading: false,
    error: null,
  });
  useBotsStore.getState().handleProfileChange(profile);
}

async function loadRooms(core, profile = 'p1') {
  resetStore(profile);
  await useBotsStore.getState().load();
  assert.equal(useBotsStore.getState().rooms.length, core.rooms.size);
}

function localMessages(state = useBotsStore.getState()) {
  return state.messages.filter((message) => message.id.startsWith('local-'));
}

// ---------------------------------------------------------------------------
// Optimistic sends / independent rooms
// ---------------------------------------------------------------------------

test('a pending send stays in its originating room and rooms send independently', async (t) => {
  const core = installCore(t);
  core.addRoom(makeRoom('roomA'));
  core.addRoom(makeRoom('roomB'));
  await loadRooms(core);

  const startedA = deferred();
  const gateA = deferred();
  core.onSend = (roomId, body) => {
    startedA.resolve(body);
    return gateA.promise.then(() => json(core.completeSend(roomId, body)));
  };

  useBotsStore.getState().selectRoom('roomA');
  const sendA = useBotsStore.getState().sendRoomMessage('hello A');
  const bodyA = await startedA.promise;
  assert.equal(useBotsStore.getState().sending, true);
  assert.deepEqual(localMessages().map((message) => message.text), ['hello A']);
  const pendingA = useBotsStore.getState().pendingSends[roomScopeKey('p1', 'roomA')];
  assert.equal(pendingA.profileId, 'p1');
  assert.equal(pendingA.roomId, 'roomA');
  assert.equal(pendingA.text, 'hello A');

  // Switching rooms must not carry A's optimistic message or sending flag.
  useBotsStore.getState().selectRoom('roomB');
  assert.equal(useBotsStore.getState().sending, false);
  assert.equal(useBotsStore.getState().pendingSend, null);
  assert.deepEqual(useBotsStore.getState().messages, []);

  // B can start its own send while A is still in flight.
  const startedB = deferred();
  const gateB = deferred();
  core.onSend = (roomId, body) => {
    startedB.resolve({ roomId, body });
    return gateB.promise.then(() => json(core.completeSend(roomId, body)));
  };
  const sendB = useBotsStore.getState().sendRoomMessage('hello B');
  const requestB = await startedB.promise;
  assert.equal(requestB.roomId, 'roomB');
  assert.equal(useBotsStore.getState().sending, true);
  assert.deepEqual(localMessages().map((message) => message.text), ['hello B']);

  gateB.resolve();
  assert.equal(await sendB, true);
  assert.equal(useBotsStore.getState().selectedRoomId, 'roomB');
  assert.deepEqual(
    useBotsStore.getState().messages.filter((message) => message.role === 'user').map((message) => message.text),
    ['hello B']
  );

  // A's late success updates A's canonical room only.
  gateA.resolve();
  assert.equal(await sendA, true);
  assert.equal(useBotsStore.getState().selectedRoomId, 'roomB');
  assert.equal(useBotsStore.getState().sending, false);
  assert.equal(useBotsStore.getState().messages.some((message) => message.text === 'hello A'), false);
  const roomA = useBotsStore.getState().rooms.find((room) => room.id === 'roomA');
  assert.deepEqual(roomA.messages.map((message) => message.text), ['hello A']);
  assert.equal(bodyA.eventId.length > 0, true);
  assert.equal(useBotsStore.getState().pendingSend, null);
});

test('a late failed poll for a hidden room never clears the visible room', async (t) => {
  const core = installCore(t);
  core.addRoom(makeRoom('roomA'));
  core.addRoom(makeRoom('roomB', { messages: [makeMessage('b1', 'visible B', { author: 'beta', role: 'bot' })] }));
  await loadRooms(core);

  const started = deferred();
  const gate = deferred();
  core.onGetRoom = (roomId) => {
    started.resolve(roomId);
    return gate.promise;
  };

  useBotsStore.getState().selectRoom('roomA');
  // Enable the poll gate without starting the interval timer.
  useBotsStore.setState({ modalOpen: true });
  const polling = useBotsStore.getState().pollRoom();
  assert.equal(await started.promise, 'roomA');

  useBotsStore.getState().selectRoom('roomB');
  gate.resolve(json({ error: '群聊不存在', code: 'ROOM_NOT_FOUND' }, 404));
  await polling;

  const state = useBotsStore.getState();
  assert.equal(state.selectedRoomId, 'roomB');
  assert.deepEqual(state.messages.map((message) => message.text), ['visible B']);
  assert.equal(state.groupChatOpen, true);
  assert.equal(state.error, null);
  assert.equal(state.syncError, null);
});

test('a late network poll failure in a hidden room does not alert the visible room', async (t) => {
  const core = installCore(t);
  core.addRoom(makeRoom('roomA'));
  core.addRoom(makeRoom('roomB', { messages: [makeMessage('b1', 'visible B', { author: 'beta', role: 'bot' })] }));
  await loadRooms(core);

  const started = deferred();
  const gate = deferred();
  core.onGetRoom = (roomId) => {
    started.resolve(roomId);
    return gate.promise;
  };

  useBotsStore.getState().selectRoom('roomA');
  useBotsStore.setState({ modalOpen: true });
  const polling = useBotsStore.getState().pollRoom();
  assert.equal(await started.promise, 'roomA');

  useBotsStore.getState().selectRoom('roomB');
  gate.reject(new TypeError('fetch failed'));
  await polling;

  const state = useBotsStore.getState();
  assert.equal(state.selectedRoomId, 'roomB');
  assert.deepEqual(state.messages.map((message) => message.text), ['visible B']);
  assert.equal(state.syncError, null);
  assert.equal(state.error, null);
});

test('poll leases are scoped to the current room generation', { timeout: 5000 }, async (t) => {
  const core = installCore(t);
  core.addRoom(makeRoom('roomA'));
  core.addRoom(makeRoom('roomB'));
  await loadRooms(core);

  const startedA = deferred();
  const gateA = deferred();
  const startedB = deferred();
  const gateB = deferred();
  core.onGetRoom = (roomId) => {
    if (roomId === 'roomA') {
      startedA.resolve();
      return gateA.promise;
    }
    assert.equal(roomId, 'roomB');
    startedB.resolve();
    return gateB.promise;
  };

  useBotsStore.getState().selectRoom('roomA');
  useBotsStore.setState({ modalOpen: true });
  const pollingA = useBotsStore.getState().pollRoom();
  await startedA.promise;
  assert.equal(core.callsFor('/api/bot-manager/bot-rooms/roomA').length, 1);

  // Room B must poll immediately even though A's GET is still pending.
  // Bypass selectRoom's interval start so only manual polls run here.
  useBotsStore.setState({ modalOpen: false });
  useBotsStore.getState().selectRoom('roomB');
  useBotsStore.setState({ modalOpen: true });
  const pollingB = useBotsStore.getState().pollRoom();
  await startedB.promise;
  assert.equal(core.callsFor('/api/bot-manager/bot-rooms/roomB').length, 1);

  // A resolving late is stale, and must not release B's lease while B's own
  // request is still in flight.
  gateA.resolve(json({ room: structuredClone(core.rooms.get('roomA')) }));
  await pollingA;
  const blockedB = useBotsStore.getState().pollRoom();
  assert.equal(
    core.callsFor('/api/bot-manager/bot-rooms/roomB').length,
    1,
    'resolving room A must not allow a second room B poll'
  );
  await blockedB;

  // B's own completion releases its lease, so the next poll may run.
  core.onGetRoom = (roomId) => {
    assert.equal(roomId, 'roomB');
    return Promise.resolve(json({ room: structuredClone(core.rooms.get('roomB')) }));
  };
  gateB.resolve(json({ room: structuredClone(core.rooms.get('roomB')) }));
  await pollingB;
  await useBotsStore.getState().pollRoom();
  assert.equal(core.callsFor('/api/bot-manager/bot-rooms/roomB').length, 2);

  const state = useBotsStore.getState();
  assert.equal(state.selectedRoomId, 'roomB');
  assert.equal(state.syncError, null);
});

test('a slow room load cannot rewind a transcript completed by a send', async (t) => {
  const core = installCore(t);
  core.addRoom(makeRoom('roomA', { messages: [makeMessage('a1', 'old A')] }));
  await loadRooms(core);

  useBotsStore.getState().selectRoom('roomA');
  const staleSnapshot = structuredClone(core.rooms.get('roomA'));
  const startedLoad = deferred();
  const gateLoad = deferred();
  core.onGetRoom = () => {
    startedLoad.resolve();
    return gateLoad.promise;
  };
  const loading = useBotsStore.getState().loadRoom('roomA');
  await startedLoad.promise;

  core.onSend = (roomId, body) => Promise.resolve(json(core.completeSend(roomId, body)));
  assert.equal(await useBotsStore.getState().sendRoomMessage('newer A'), true);
  assert.deepEqual(
    useBotsStore.getState().messages.map((message) => message.text),
    ['old A', 'newer A']
  );

  // The load snapshot was taken before the send completed.
  gateLoad.resolve(json({ room: staleSnapshot }));
  await loading;
  await Promise.resolve();

  // The stale response must not remove the delivered message.
  const state = useBotsStore.getState();
  assert.ok(state.messages.some((message) => message.text === 'newer A'));
  assert.equal(state.selectedRoomId, 'roomA');
});

test('a stale room list load cannot replace newer visible messages', async (t) => {
  const core = installCore(t);
  core.addRoom(makeRoom('roomA', { messages: [makeMessage('a1', 'old A')] }));
  await loadRooms(core);

  useBotsStore.getState().selectRoom('roomA');
  const staleSnapshot = structuredClone(core.rooms.get('roomA'));

  // Let the first poll fetch a newer message.
  core.rooms.get('roomA').messages = [makeMessage('a1', 'old A'), makeMessage('a2', 'polled A')];
  core.onListMessages = () =>
    json({ messages: [makeMessage('a2', 'polled A')] });
  useBotsStore.setState({ modalOpen: true });
  // Cursor is present, so idle polling uses the lightweight messages route.
  await useBotsStore.getState().pollRoom();
  assert.deepEqual(
    useBotsStore.getState().messages.map((message) => message.text),
    ['old A', 'polled A']
  );

  // A list load that was serialized before the poll must not erase a2.
  core.onGetRoom = null;
  const originalHandle = core.handle.bind(core);
  core.handle = async (input, init) => {
    const url = new URL(String(input));
    if ((init?.method || 'GET').toUpperCase() === 'GET'
      && url.pathname === '/api/bot-manager/bot-rooms') {
      return json({ rooms: [staleSnapshot] });
    }
    return originalHandle(input, init);
  };
  await useBotsStore.getState().load();

  assert.deepEqual(
    useBotsStore.getState().messages.map((message) => message.text),
    ['old A', 'polled A']
  );

  // Leaving and re-entering the room uses the cached room without rewinding.
  useBotsStore.getState().selectRoom('roomB');
  useBotsStore.getState().selectRoom('roomA');
  assert.deepEqual(
    useBotsStore.getState().messages.map((message) => message.text),
    ['old A', 'polled A']
  );
});

// ---------------------------------------------------------------------------
// Scoped drafts and send failures
// ---------------------------------------------------------------------------

test('drafts and failed-send recovery are scoped to the originating room', async (t) => {
  const core = installCore(t);
  core.addRoom(makeRoom('roomA'));
  core.addRoom(makeRoom('roomB'));
  await loadRooms(core);

  useBotsStore.getState().selectRoom('roomA');
  useBotsStore.getState().setRoomDraft('draft A');
  useBotsStore.getState().selectRoom('roomB');
  useBotsStore.getState().setRoomDraft('draft B');
  assert.equal(useBotsStore.getState().drafts[roomScopeKey('p1', 'roomA')], 'draft A');
  assert.equal(useBotsStore.getState().drafts[roomScopeKey('p1', 'roomB')], 'draft B');
  useBotsStore.getState().selectRoom('roomA');
  assert.equal(useBotsStore.getState().drafts[roomScopeKey('p1', 'roomA')], 'draft A');

  const started = deferred();
  const gate = deferred();
  core.onSend = (roomId, body) => {
    started.resolve(body);
    return gate.promise;
  };
  useBotsStore.getState().setRoomDraft('');
  const failed = useBotsStore.getState().sendRoomMessage('failed A');
  const failedBody = await started.promise;

  // The user switches to B and starts typing a newer draft.
  useBotsStore.getState().selectRoom('roomB');
  useBotsStore.getState().setRoomDraft('newer B');
  gate.reject(new TypeError('fetch failed'));
  assert.equal(await failed, false);

  const state = useBotsStore.getState();
  const scopeA = roomScopeKey('p1', 'roomA');
  const scopeB = roomScopeKey('p1', 'roomB');
  assert.equal(state.selectedRoomId, 'roomB');
  assert.equal(state.drafts[scopeB], 'newer B');
  assert.equal(state.drafts[scopeA], 'failed A');
  assert.equal(state.sendFailures[scopeA].text, 'failed A');
  assert.equal(state.sendFailures[scopeA].eventId, failedBody.eventId);
  assert.equal(state.sendFailures[scopeB], undefined);
  assert.equal(state.error, null);
  assert.equal(state.syncError, null);
  assert.equal(state.sending, false);

  // Typing a newer draft in A must win over late recovery.
  useBotsStore.getState().selectRoom('roomA');
  useBotsStore.getState().setRoomDraft('newer A');
  const secondGate = deferred();
  let secondBody;
  core.onSend = (roomId, body) => {
    secondBody = body;
    return secondGate.promise;
  };
  const second = useBotsStore.getState().sendRoomMessage('another A');
  await Promise.resolve();
  secondGate.reject(new TypeError('fetch failed'));
  assert.equal(await second, false);
  assert.equal(useBotsStore.getState().drafts[scopeA], 'newer A');
  assert.notEqual(secondBody.eventId, failedBody.eventId);
});

test('unknown delivery retry reuses the eventId; repeated successful text does not', async (t) => {
  const core = installCore(t);
  core.addRoom(makeRoom('roomA'));
  await loadRooms(core);
  useBotsStore.getState().selectRoom('roomA');

  const first = deferred();
  const bodies = [];
  core.onSend = (roomId, body) => {
    bodies.push(body);
    // Simulate a server commit whose response was lost: retrying must not
    // create a second user message.
    core.completeSend(roomId, body);
    return first.promise;
  };
  const failed = useBotsStore.getState().sendRoomMessage('hello once');
  await Promise.resolve();
  first.reject(new TypeError('fetch failed'));
  assert.equal(await failed, false);
  const failedEventId = useBotsStore.getState()
    .sendFailures[roomScopeKey('p1', 'roomA')].eventId;
  assert.equal(bodies[0].eventId, failedEventId);
  assert.equal(useBotsStore.getState().drafts[roomScopeKey('p1', 'roomA')], 'hello once');

  // Retrying the restored text after an unknown delivery keeps the eventId so
  // the server can dedupe a message that actually arrived.
  useBotsStore.setState({ modalOpen: true });
  core.onSend = (roomId, body) => {
    bodies.push(body);
    return Promise.resolve(json(core.completeSend(roomId, body)));
  };
  useBotsStore.getState().setRoomDraft('');
  assert.equal(await useBotsStore.getState().sendRoomMessage('hello once'), true);
  assert.equal(bodies[1].eventId, failedEventId);
  assert.equal(useBotsStore.getState().sendFailures[roomScopeKey('p1', 'roomA')], undefined);
  assert.deepEqual(
    useBotsStore.getState().messages.filter((message) => message.role === 'user').map((message) => message.text),
    ['hello once']
  );

  // An identical text sent again as a new, successful message is a new event.
  assert.equal(await useBotsStore.getState().sendRoomMessage('hello once'), true);
  assert.notEqual(bodies[2].eventId, failedEventId);
  assert.deepEqual(
    useBotsStore.getState().messages.filter((message) => message.role === 'user').map((message) => message.text),
    ['hello once', 'hello once']
  );
});

test('a late send from a previous Profile generation is dropped', async (t) => {
  const core = installCore(t);
  core.addRoom(makeRoom('roomA'));
  await loadRooms(core, 'p1');
  useBotsStore.getState().selectRoom('roomA');

  const started = deferred();
  const gate = deferred();
  let body;
  core.onSend = (roomId, requestBody) => {
    body = requestBody;
    started.resolve();
    return gate.promise;
  };
  const pending = useBotsStore.getState().sendRoomMessage('old generation');
  await started.promise;

  // Leave p1 and come back while the request is still in flight. The old
  // response must not repopulate the new p1 generation.
  useProfileStore.setState({ currentProfileId: 'p2' });
  useBotsStore.getState().handleProfileChange('p2');
  useProfileStore.setState({ currentProfileId: 'p1' });
  useBotsStore.getState().handleProfileChange('p1');
  assert.deepEqual(useBotsStore.getState().rooms, []);

  gate.resolve(json(core.completeSend('roomA', body)));
  assert.equal(await pending, true);

  const state = useBotsStore.getState();
  assert.equal(state.selectedRoomId, null);
  assert.deepEqual(state.messages, []);
  assert.deepEqual(state.rooms, []);
  assert.deepEqual(state.sendFailures, {});
  assert.deepEqual(state.pendingSends, {});
});

test('a poll during a pending send cannot resurrect the failed optimistic copy', async (t) => {
  const core = installCore(t);
  core.addRoom(makeRoom('roomA', { messages: [makeMessage('a1', 'canonical A')] }));
  core.addRoom(makeRoom('roomB'));
  await loadRooms(core);
  useBotsStore.getState().selectRoom('roomA');

  const started = deferred();
  const gate = deferred();
  core.onSend = (roomId, body) => {
    started.resolve(body);
    return gate.promise;
  };
  const failed = useBotsStore.getState().sendRoomMessage('optimistic A');
  await started.promise;
  assert.deepEqual(localMessages().map((message) => message.text), ['optimistic A']);

  // The snapshot poll runs while the send is pending and sees only canonical
  // messages; the optimistic copy stays purely local.
  useBotsStore.setState({ modalOpen: true });
  core.onGetRoom = () =>
    Promise.resolve(json({ room: structuredClone(core.rooms.get('roomA')) }));
  await useBotsStore.getState().pollRoom();
  assert.deepEqual(
    useBotsStore.getState().messages.map((message) => message.text),
    ['canonical A', 'optimistic A']
  );

  gate.reject(new TypeError('fetch failed'));
  assert.equal(await failed, false);
  assert.deepEqual(
    useBotsStore.getState().messages.map((message) => message.text),
    ['canonical A']
  );
  assert.equal(
    useBotsStore.getState().rooms.find((room) => room.id === 'roomA')
      .messages.some((message) => message.id.startsWith('local-')),
    false
  );
  assert.equal(useBotsStore.getState().drafts[roomScopeKey('p1', 'roomA')], 'optimistic A');
  assert.equal(
    useBotsStore.getState().sendFailures[roomScopeKey('p1', 'roomA')].text,
    'optimistic A'
  );

  // Leave and re-enter: the failed optimistic bubble must stay gone while the
  // canonical transcript remains.
  useBotsStore.getState().selectRoom('roomB');
  useBotsStore.getState().selectRoom('roomA');
  assert.deepEqual(
    useBotsStore.getState().messages.map((message) => message.text),
    ['canonical A']
  );
});

// ---------------------------------------------------------------------------
// Stop discussion
// ---------------------------------------------------------------------------

test('stop targets the active room only and refreshes its discussion state', async (t) => {
  const core = installCore(t);
  const roomA = core.addRoom(makeRoom('roomA', {
    messages: [makeMessage('u1', 'discuss A')],
    discussion: { speakerId: 'alpha', round: 1 },
  }));
  core.addRoom(makeRoom('roomB', { messages: [makeMessage('b1', 'B stays put', { author: 'beta', role: 'bot' })] }));
  await loadRooms(core);

  useBotsStore.getState().selectRoom('roomA');
  assert.deepEqual(useBotsStore.getState().selectedRoom.discussion, { speakerId: 'alpha', round: 1 });

  const stopStarted = deferred();
  const stopGate = deferred();
  const stopCalls = [];
  core.onStop = (roomId) => {
    stopCalls.push(roomId);
    stopStarted.resolve(roomId);
    return stopGate.promise;
  };
  const stopping = useBotsStore.getState().stopRoomDiscussion();
  assert.equal(await stopStarted.promise, 'roomA');

  // The response arrives after the user switched rooms.
  useBotsStore.getState().selectRoom('roomB');
  core.rooms.get('roomA').discussion = undefined;
  stopGate.resolve(json({ ok: true }));
  await stopping;
  await new Promise((resolve) => setTimeout(resolve, 0));

  const state = useBotsStore.getState();
  assert.deepEqual(stopCalls, ['roomA']);
  assert.equal(state.selectedRoomId, 'roomB');
  assert.deepEqual(state.messages.map((message) => message.text), ['B stays put']);
  assert.equal(state.syncError, null);

  // Stop still works while the originating room has an active discussion.
  useBotsStore.getState().selectRoom('roomA');
  core.onStop = (roomId) => {
    stopCalls.push(roomId);
    core.rooms.get('roomA').discussion = undefined;
    return Promise.resolve(json({ ok: true }));
  };
  await useBotsStore.getState().stopRoomDiscussion();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(stopCalls, ['roomA', 'roomA']);
  assert.equal(useBotsStore.getState().selectedRoom?.discussion, undefined);
});

// ---------------------------------------------------------------------------
// Hidden-room send receipts
// ---------------------------------------------------------------------------

test('a hidden room keeps its accepted turn error across a room switch and B stays clean', async (t) => {
  const core = installCore(t);
  core.addRoom(makeRoom('roomA', { leaderId: 'alpha' }));
  core.addRoom(makeRoom('roomB', {
    messages: [makeMessage('b1', 'visible B', { author: 'beta', role: 'bot' })],
  }));
  await loadRooms(core);

  const started = deferred();
  const finish = deferred();
  core.onSend = (roomId, body) => {
    started.resolve();
    return finish.promise.then(() => json(core.completeSend(roomId, body, {
      errors: [{ bot: 'alpha', error: '主 Agent 响应超时' }],
    })));
  };

  useBotsStore.getState().selectRoom('roomA');
  const sending = useBotsStore.getState().sendRoomMessage('核对版本说明');
  await started.promise;

  // A's turn is accepted while the user is looking at B. B must stay clean.
  useBotsStore.getState().selectRoom('roomB');
  finish.resolve();
  assert.equal(await sending, true);

  const hidden = useBotsStore.getState();
  assert.equal(hidden.selectedRoomId, 'roomB');
  assert.equal(hidden.lastSend, null);
  assert.deepEqual(hidden.messages.map((message) => message.text), ['visible B']);
  assert.equal(hidden.sending, false);
  assert.equal(hidden.error, null);
  assert.equal(hidden.syncError, null);

  // Returning to A projects the receipt captured for A, not for the room that
  // happened to be visible when the response arrived.
  useBotsStore.getState().selectRoom('roomA');
  const restored = useBotsStore.getState();
  assert.equal(restored.selectedRoomId, 'roomA');
  assert.equal(restored.lastSend?.room.id, 'roomA');
  assert.deepEqual(restored.lastSend?.errors, [{ bot: 'alpha', error: '主 Agent 响应超时' }]);
  assert.deepEqual(restored.messages.map((message) => message.text), ['核对版本说明']);

  // A receipt is visible only for its own room.
  useBotsStore.getState().selectRoom('roomB');
  assert.equal(useBotsStore.getState().lastSend, null);
  assert.deepEqual(useBotsStore.getState().messages.map((message) => message.text), ['visible B']);
});
