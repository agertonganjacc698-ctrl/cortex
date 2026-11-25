import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import { afterEach, test } from 'node:test';
import ts from 'typescript';

// Synthetic, fully local fixture: no Core, provider or real session data.
// Node resolves the app's bundler-style extensionless imports and transpiles
// TSX/type-only imports with the project's TypeScript compiler, like the other
// node --test suites in this directory.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (!specifier.startsWith('.') && !specifier.startsWith('/')) {
      return nextResolve(specifier, context);
    }
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (error?.code !== 'ERR_MODULE_NOT_FOUND' && error?.code !== 'ERR_UNSUPPORTED_DIR_IMPORT') {
        throw error;
      }
      for (const candidate of [specifier + '.ts', specifier + '.tsx', specifier + '/index.ts']) {
        try {
          return nextResolve(candidate, context);
        } catch {}
      }
      throw error;
    }
  },
  load(url, context, nextLoad) {
    if (/\.(ts|tsx)$/.test(new URL(url).pathname)) {
      const source = fs.readFileSync(new URL(url), 'utf8');
      const { outputText } = ts.transpileModule(source, {
        fileName: new URL(url).pathname,
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
          jsx: ts.JsxEmit.ReactJSX,
          esModuleInterop: true,
        },
      });
      return { format: 'module', source: outputText, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

// zustand's persist middleware writes to localStorage. Keep it in memory so
// the tests never touch a browser profile or a real application store file.
{
  const values = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key) => values.has(key) ? values.get(key) : null,
      setItem: (key, value) => { values.set(key, String(value)); },
      removeItem: (key) => { values.delete(key); },
      clear: () => { values.clear(); },
    },
  });
  globalThis.window = Object.assign(new EventTarget(), { location: { href: 'http://localhost:1420/', origin: 'http://localhost:1420' }, prompt: () => 'a'.repeat(64), localStorage: globalThis.localStorage, sessionStorage: globalThis.localStorage });
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  Object.defineProperty(globalThis, 'BroadcastChannel', { configurable: true, value: undefined });
}

// Node 26 exposes a storage placeholder that is unavailable without a backing
// file; only the known persist warning for the settings store is suppressed.
const consoleWarn = console.warn;
console.warn = (...args) => {
  const text = args.map((value) => String(value)).join(' ');
  if (text.includes('cortex-settings-storage') && text.includes('currently unavailable')) return;
  consoleWarn(...args);
};

/** Minimal browser WebSocket double with synchronous, test-driven events. */
class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances = [];

  constructor(url) {
    this.url = String(url);
    this.readyState = FakeWebSocket.CONNECTING;
    this.sent = [];
    this.closeCalls = 0;
    FakeWebSocket.instances.push(this);
  }

  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.({});
  }

  send(payload) {
    const frame = JSON.parse(String(payload));
    this.sent.push(frame);
    if (frame.type === 'auth') queueMicrotask(() => { if (this.readyState === FakeWebSocket.OPEN) this.receive({ type: 'auth_ok' }); });
  }

  close() {
    this.closeCalls += 1;
    if (this.readyState === FakeWebSocket.CLOSED) return;
    // A real WebSocket emits `close` (and the engine rejects that socket's
    // pending RPCs from it). Deliver it synchronously so the test observes
    // the same prompt settlement without waiting on a real event loop.
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({});
  }

  receive(payload) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

globalThis.WebSocket = FakeWebSocket;

const { CortexEngineClient } = await import('../src/lib/cortexEngine.ts');
const { createChatTurnController } = await import(
  '../src/components/chat/chatTurnActions.ts'
);
const { useChatStore } = await import('../src/store/useChatStore.ts');
const { useProfileStore } = await import('../src/store/useProfileStore.ts');

const SERVER_URL = 'ws://127.0.0.1:9/synthetic-agent';
const DEFAULT_PROFILE = 'default';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Fail fast instead of letting a synthetic RPC stall for its 30s timeout. */
function within(promise, ms = 1500, label = 'synthetic operation') {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} did not settle within ${ms}ms`)),
      ms
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function newEngine() {
  FakeWebSocket.instances = [];
  useChatStore.setState({ activeSessionId: null });
  useProfileStore.setState({ currentProfileId: DEFAULT_PROFILE });
  return new CortexEngineClient();
}

function selectSession(sessionId) {
  useChatStore.setState({ activeSessionId: sessionId });
}

function selectProfile(profileId) {
  useProfileStore.setState({ currentProfileId: profileId });
}

/** Open a synthetic connection for `sessionId` and finish the socket handshake. */
async function connect(engine, sessionId, profileId = DEFAULT_PROFILE) {
  const opening = engine.ensureSocket(SERVER_URL, sessionId, undefined, profileId);
  const socket = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
  assert.ok(socket, 'ensureSocket should create a synthetic socket synchronously');
  socket.open();
  await flush();
  assert.equal(socket.sent.filter(frame => frame.type === 'auth').length, 1);
  return { conn: await opening, socket };
}

const rpcOn = (socket, command) =>
  socket.sent.find((event) => event.type === 'rpc' && event.command === command);

const entries = (...roles) =>
  roles.map((role, index) => ({
    id: `entry-${index + 1}`,
    type: 'message',
    message: { role },
  }));

function respond(socket, request, data) {
  socket.receive({ type: 'rpc_response', rpcId: request.id, success: true, data });
}

/** Never leave a rewind promise blocked on a fork the test wants to inspect. */
function answerForks(forks) {
  for (const [socket, request] of forks) {
    if (request) respond(socket, request, {});
  }
}

afterEach(() => {
  for (const socket of FakeWebSocket.instances) {
    try { socket.close(); } catch {}
  }
  FakeWebSocket.instances = [];
});

test('normal rewind forks the owning connection before the last user entry', async () => {
  const engine = newEngine();
  const { socket } = await connect(engine, 'session-a');
  selectSession('session-a');

  // Production callers hand the engine a UI-scope validity callback.
  const pending = engine.rewindBeforeLastUser(1, () => true);
  const getEntries = rpcOn(socket, 'get_entries');
  assert.ok(getEntries, 'rewind must first read this session\'s entries');

  respond(socket, getEntries, {
    entries: entries('user', 'assistant', 'user', 'assistant'),
  });
  await flush();

  const fork = rpcOn(socket, 'fork');
  assert.ok(fork, 'fork must be sent on the same owning socket');
  assert.deepEqual(fork.params, { entryId: 'entry-3' });
  respond(socket, fork, {});

  assert.equal(await pending, true);
});

test('a delayed rewind must not fork the session selected while it waited', async () => {
  const engine = newEngine();
  const { socket: socketA } = await connect(engine, 'session-a');
  const { socket: socketB } = await connect(engine, 'session-b');
  selectSession('session-a');

  const pending = engine.rewindBeforeLastUser(1);
  const getEntries = rpcOn(socketA, 'get_entries');
  assert.ok(getEntries);

  // The user switches chats while session A's entries are still loading.
  selectSession('session-b');
  respond(socketA, getEntries, { entries: entries('user', 'assistant') });
  await flush();

  const forkA = rpcOn(socketA, 'fork');
  const forkB = rpcOn(socketB, 'fork');
  answerForks([[socketA, forkA], [socketB, forkB]]);

  assert.equal(forkB, undefined, 'the newly selected session must never be forked');
  assert.equal(forkA, undefined, 'the stale rewind must not fork after invalidation');
  assert.equal(await pending, false);
});

test('returning to the origin session while entries load still rewinds it', async () => {
  const engine = newEngine();
  const { socket: socketA } = await connect(engine, 'session-a');
  const { socket: socketB } = await connect(engine, 'session-b');
  selectSession('session-a');

  const pending = engine.rewindBeforeLastUser(1);
  const getEntries = rpcOn(socketA, 'get_entries');
  assert.ok(getEntries);

  // A direct engine caller has no UI epoch: A -> B -> A with the same live
  // owning socket still forks. ChatTurnController passes a validity callback
  // (covered below) and rejects this case before the fork.
  selectSession('session-b');
  selectSession('session-a');
  respond(socketA, getEntries, { entries: entries('user') });
  await flush();

  const fork = rpcOn(socketA, 'fork');
  assert.ok(fork, 'the fork must stay on the captured origin socket');
  assert.deepEqual(fork.params, { entryId: 'entry-1' });
  assert.equal(rpcOn(socketB, 'fork'), undefined);
  respond(socketA, fork, {});

  assert.equal(await pending, true);
});

test('a stale UI scope blocks the fork even when the origin session is selected again', async () => {
  const engine = newEngine();
  const { socket } = await connect(engine, 'session-a');
  selectSession('session-a');

  let scopeCurrent = true;
  const pending = engine.rewindBeforeLastUser(1, () => scopeCurrent);
  const getEntries = rpcOn(socket, 'get_entries');
  assert.ok(getEntries);

  // A -> B -> A leaves session/Profile/connection identical but bumps the
  // caller's epoch, so the validity callback now answers false.
  scopeCurrent = false;
  respond(socket, getEntries, { entries: entries('user') });

  assert.equal(await within(pending), false);
  assert.equal(rpcOn(socket, 'fork'), undefined, 'no fork may be emitted once the UI scope moved');
});

test('a profile change while entries load invalidates the rewind', async () => {
  const engine = newEngine();
  selectProfile('alpha');
  const { socket } = await connect(engine, 'session-a', 'alpha');
  selectSession('session-a');

  const pending = engine.rewindBeforeLastUser(1);
  const getEntries = rpcOn(socket, 'get_entries');
  assert.ok(getEntries);

  selectProfile('beta');
  respond(socket, getEntries, { entries: entries('user') });
  await flush();

  const fork = rpcOn(socket, 'fork');
  answerForks([[socket, fork]]);
  assert.equal(fork, undefined, 'an entry id from the old profile must not be forked');
  assert.equal(await pending, false);
});

test('replacing the owning socket while entries load fails promptly without forking', async () => {
  const engine = newEngine();
  const { socket: oldSocket } = await connect(engine, 'session-a');
  selectSession('session-a');

  const pending = engine.rewindBeforeLastUser(1);
  const getEntries = rpcOn(oldSocket, 'get_entries');
  assert.ok(getEntries);

  // The transport is re-created for the same session while the old request is
  // still in flight. Closing the retired socket rejects its pending RPCs, so
  // the rewind settles immediately instead of waiting for the RPC timeout.
  engine.disposeSession('session-a');
  // Attach the rejection handler immediately: the close event rejects the
  // in-flight get_entries RPC before the replacement socket finishes opening.
  const settledFailure = assert.rejects(
    within(pending, 1500, 'retired-socket rewind'),
    /核心引擎连接已断开/
  );
  const { socket: newSocket } = await connect(engine, 'session-a');

  // A frame already queued on the retired socket is dropped, never forked.
  respond(oldSocket, getEntries, { entries: entries('user') });
  await flush();

  assert.equal(rpcOn(newSocket, 'fork'), undefined, 'the stale entry id must not reach the new socket');
  assert.equal(rpcOn(oldSocket, 'fork'), undefined, 'the replaced socket must not be used');
  await settledFailure;
});

test('a run starting while entries load invalidates the rewind', async () => {
  const engine = newEngine();
  const { conn, socket } = await connect(engine, 'session-a');
  selectSession('session-a');

  const pending = engine.rewindBeforeLastUser(1);
  const getEntries = rpcOn(socket, 'get_entries');
  assert.ok(getEntries);

  // A new prompt started on this connection before the old entry list arrived.
  conn.run = {
    runId: 'run-new',
    sessionId: 'session-a',
    assistantMsgId: 'asst-new',
    resolve: () => {},
    cancelled: false,
    pendingText: '',
    pendingThought: '',
    flushTimer: null,
  };

  respond(socket, getEntries, { entries: entries('user') });
  await flush();

  const fork = rpcOn(socket, 'fork');
  answerForks([[socket, fork]]);
  assert.equal(fork, undefined, 'a fork must not race a run started during the read');
  assert.equal(await pending, false);
});

test('no user entry returns false without forking', async () => {
  const engine = newEngine();
  const { socket } = await connect(engine, 'session-a');
  selectSession('session-a');

  const pending = engine.rewindBeforeLastUser(1);
  const getEntries = rpcOn(socket, 'get_entries');
  assert.ok(getEntries);

  respond(socket, getEntries, {
    entries: [
      { id: 'entry-1', type: 'message', message: { role: 'assistant' } },
      { id: 'entry-2', type: 'tool', message: {} },
    ],
  });

  assert.equal(await pending, false);
  assert.equal(rpcOn(socket, 'fork'), undefined);
});

test('a missing owning connection still rejects', async () => {
  const engine = newEngine();
  selectSession('session-a');

  await assert.rejects(engine.rewindBeforeLastUser(1), /核心引擎未连接/);
});

test('an engine rejection still rejects instead of returning false', async () => {
  const engine = newEngine();
  const { socket } = await connect(engine, 'session-a');
  selectSession('session-a');

  const pending = engine.rewindBeforeLastUser(1);
  const getEntries = rpcOn(socket, 'get_entries');
  assert.ok(getEntries);

  socket.receive({
    type: 'rpc_response',
    rpcId: getEntries.id,
    success: false,
    error: 'synthetic engine rejection',
  });

  await assert.rejects(pending, /synthetic engine rejection/);
  assert.equal(rpcOn(socket, 'fork'), undefined);
});

test('regenerate A -> B -> A cancels before forking the stale entry read', async () => {
  const engine = newEngine();
  const { socket: socketA } = await connect(engine, 'session-a');
  const { socket: socketB } = await connect(engine, 'session-b');

  // Mirror ChatContainer's epoch: any session/Profile change bumps it, even a
  // switch back to the conversation the user started from.
  let epoch = 0;
  const readContextKey = () =>
    `${useProfileStore.getState().currentProfileId || 'default'}::${useChatStore.getState().activeSessionId || ''}`;
  let lastKey = readContextKey();
  const recordChange = () => {
    const nextKey = readContextKey();
    if (nextKey === lastKey) return;
    lastKey = nextKey;
    epoch += 1;
  };
  const unsubscribeChat = useChatStore.subscribe(recordChange);
  const unsubscribeProfile = useProfileStore.subscribe(recordChange);

  try {
    selectSession('session-a');
    const messages = [
      { id: 'user-a', role: 'user', content: 'original question', timestamp: '10:00' },
      { id: 'assistant-a', role: 'assistant', content: 'original answer', timestamp: '10:00' },
    ];
    const truncated = [];
    const sent = [];
    const failures = [];
    const controller = createChatTurnController(
      {
        currentContext: () => ({
          sessionId: useChatStore.getState().activeSessionId,
          profileId: useProfileStore.getState().currentProfileId || 'default',
          epoch,
        }),
        sessionMessages: (sessionId) =>
          sessionId === 'session-a' ? messages : undefined,
        isSessionStreaming: () => false,
        truncateMessagesFrom: (messageId) => truncated.push(messageId),
        setDraftPrompt: () => {},
        reasoningLevel: () => 1,
        // Same wiring as ChatContainer: forward the controller's validity gate.
        rewind: (isStillCurrent) =>
          engine.rewindBeforeLastUser(1, isStillCurrent),
        sendPrompt: () => {
          sent.push('sent');
          return Promise.resolve();
        },
      },
      { onFailure: (failure) => failures.push(failure) }
    );

    const action = controller.regenerate(messages[1]);
    const getEntries = rpcOn(socketA, 'get_entries');
    assert.ok(getEntries, 'regenerate must read A entries on A\'s socket');

    // Click regenerate in A, leave for B, return to A before Core replies.
    selectSession('session-b');
    selectSession('session-a');
    respond(socketA, getEntries, { entries: entries('user', 'assistant') });

    const outcome = await within(action, 1500, 'A -> B -> A regenerate');
    await flush();

    assert.equal(outcome.status, 'cancelled');
    assert.equal(outcome.reason, 'context-changed');
    assert.equal(rpcOn(socketA, 'fork'), undefined, 'the stale rewind must not fork A');
    assert.equal(rpcOn(socketB, 'fork'), undefined, 'nor may it fork B');
    assert.deepEqual(truncated, []);
    assert.equal(sent.length, 0);
    assert.equal(
      controller.isPending({ sessionId: 'session-a', profileId: 'default' }),
      false
    );
    assert.equal(failures.length, 1);
    assert.equal(failures[0].reason, 'conversation-changed');
  } finally {
    unsubscribeChat();
    unsubscribeProfile();
  }
});
