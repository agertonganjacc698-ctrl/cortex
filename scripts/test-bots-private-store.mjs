import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import { afterEach, beforeEach, test } from 'node:test';
import ts from 'typescript';

// The app is built by Vite. node --test resolves the same bundler-style
// extensionless imports and transpiles TSX/type-only imports with the project's
// TypeScript compiler. No application source is modified for the tests.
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
      let source = fs.readFileSync(new URL(url), 'utf8');
      // Vite supplies this compile-time value; the fixture represents dev mode.
      if (url.endsWith('/src/lib/coreAuth.ts')) source = source.replaceAll('import.meta.env.DEV', 'true');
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

// zustand's persist middleware writes to localStorage. Node 26 exposes a
// placeholder localStorage that is unavailable without --localstorage-file, so
// replace it with an in-memory double for this isolated test process.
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

/** Minimal browser WebSocket double: synchronous open/message/close injection. */
class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances = [];
  static autoAuthenticate = true;

  constructor(url) {
    this.url = String(url);
    this.readyState = FakeWebSocket.CONNECTING;
    this.sent = [];
    this.closeCalls = 0;
    this.sendError = null;
    FakeWebSocket.instances.push(this);
  }

  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  send(payload) {
    if (this.sendError) throw this.sendError;
    const frame = JSON.parse(String(payload));
    this.sent.push(frame);
    if (frame.type === 'auth' && FakeWebSocket.autoAuthenticate) queueMicrotask(() => { if (this.readyState === FakeWebSocket.OPEN) this.receive({ type: 'auth_ok' }); });
  }

  close() {
    this.closeCalls += 1;
    this.readyState = FakeWebSocket.CLOSED;
  }

  receive(payload) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  fail() {
    this.onerror?.({});
  }

  disconnect() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({});
  }
}

const storedMessages = new Map();
const failingLoads = new Set();
let fetchCalls = [];

globalThis.fetch = async (input) => {
  const url = new URL(String(input));
  fetchCalls.push(url);
  const match = url.pathname.match(/^\/api\/bot-manager\/bots\/([^/]+)\/chat$/);
  assert.ok(match, `unexpected fetch ${url}`);
  const botId = decodeURIComponent(match[1]);
  if (failingLoads.has(botId)) throw new Error('synthetic load failure');
  return {
    ok: true,
    status: 200,
    json: async () => ({
      chat: { botId, sessionId: `bot-${botId}`, title: 'Bot Chat' },
      messages: storedMessages.get(botId) || [],
    }),
  };
};

globalThis.WebSocket = FakeWebSocket;

const { botDirectChatController: controller } = await import('../src/store/useBotDirectChat.ts');
const { useUIStore } = await import('../src/store/useUIStore.ts');

// Node 26 exposes an unavailable localStorage without --localstorage-file.
// Approval behavior in this file is in-memory, so only that persistence warning
// is suppressed; every other warning still reaches the test output.
const consoleWarn = console.warn;
console.warn = (...args) => {
  const text = args.map((value) => String(value)).join(' ');
  if (text.includes('cortex-ui-storage') && text.includes('currently unavailable')) return;
  consoleWarn(...args);
};

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
let botCounter = 0;
const newBotId = (label) => `private-${label}-${++botCounter}`;

async function idleBot(label) {
  const botId = newBotId(label);
  controller.load(botId);
  await flush();
  assert.equal(controller.get(botId).status, 'idle');
  return botId;
}

function lastSocket() {
  return FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
}

function begin(botId, text, workspacePath = null, projectTask = false) {
  controller.setDraft(botId, text);
  void controller.send(botId, workspacePath, projectTask);
  return lastSocket();
}

async function sessionInit(socket, botId) {
  socket.open();
  await flush();
  assert.equal(socket.sent.filter(frame => frame.type === 'auth').length, 1);
  socket.receive({
    type: 'session_init',
    botChat: { botId, sessionId: `bot-${botId}`, title: 'Bot Chat' },
  });
}

const prompts = (socket) => socket.sent.filter((event) => event.type === 'prompt');
const runIdOf = (socket) => prompts(socket)[0].runId;

function turnStarted(socket, runId, content) {
  socket.receive({
    type: 'bot_turn_started',
    runId,
    entry: { id: `${runId}:user`, role: 'user', content, timestamp: '12:00' },
  });
}

beforeEach(() => {
  FakeWebSocket.instances = [];
  FakeWebSocket.autoAuthenticate = true;
  storedMessages.clear();
  failingLoads.clear();
  fetchCalls = [];
});

afterEach(() => {
  for (const socket of FakeWebSocket.instances) {
    if (socket.readyState === FakeWebSocket.CLOSED) continue;
    socket.readyState = FakeWebSocket.CLOSED;
    try { socket.onclose?.({}); } catch {}
  }
  FakeWebSocket.instances = [];
});

test('Bot does not send its prompt before auth_ok', async () => {
  FakeWebSocket.autoAuthenticate = false;
  const botId = await idleBot('auth');
  const socket = begin(botId, 'hello');
  socket.open();
  await flush();
  assert.equal(socket.sent.filter(frame => frame.type === 'auth').length, 1);
  socket.receive({ type: 'session_init', botChat: { botId, sessionId: `bot-${botId}` } });
  assert.equal(prompts(socket).length, 0);
  socket.receive({ type: 'auth_ok' });
  socket.receive({ type: 'session_init', botChat: { botId, sessionId: `bot-${botId}` } });
  assert.equal(prompts(socket).length, 1);
});

test('prompt send failure clears queued controls, keeps the draft and shows an error', async () => {
  const botId = await idleBot('startup');
  const socket = begin(botId, 'hello');
  assert.equal(controller.get(botId).status, 'queued');

  socket.open();
  await flush();
  assert.equal(socket.sent.filter(frame => frame.type === 'auth').length, 1);
  socket.sendError = new Error('socket is not open');
  assert.doesNotThrow(() => socket.receive({
    type: 'session_init',
    botChat: { botId, sessionId: `bot-${botId}`, title: 'Bot Chat' },
  }));

  const chat = controller.get(botId);
  assert.equal(chat.status, 'idle', 'controls must not stay queued after a synchronous send failure');
  assert.match(String(chat.error), /无法发送消息.*socket is not open/);
  assert.equal(chat.draft, 'hello', 'an unaccepted draft must be retained');
  assert.equal(prompts(socket).length, 0);
  assert.ok(socket.closeCalls > 0, 'the broken socket must be closed');
});

test('stop send failure resets running controls, preserves output and shows an error', async () => {
  const botId = await idleBot('stop');
  const socket = begin(botId, 'hello');
  await sessionInit(socket, botId);
  const runId = runIdOf(socket);
  turnStarted(socket, runId, 'hello');
  assert.equal(controller.get(botId).status, 'running');

  socket.sendError = new Error('closed while aborting');
  assert.doesNotThrow(() => controller.stop(botId));

  const chat = controller.get(botId);
  assert.equal(chat.status, 'idle', 'stop failures must not leave the turn running');
  assert.match(String(chat.error), /无法停止回复.*closed while aborting/);
  assert.deepEqual(chat.messages.map(({ id, content }) => [id, content]), [[`${runId}:user`, 'hello']]);
  assert.ok(socket.closeCalls > 0);
});

test('approval response send failure resolves the prompt and shows an error', async () => {
  const botId = await idleBot('approval');
  const socket = begin(botId, 'need approval');
  await sessionInit(socket, botId);
  const runId = runIdOf(socket);
  turnStarted(socket, runId, 'need approval');
  socket.receive({
    type: 'approval_request', runId, approvalId: 'ask-1', method: 'confirm',
    title: '审批', message: 'ask', options: ['允许', '拒绝'],
  });
  const approval = useUIStore.getState().pendingApprovals.find((item) => item.id === `${runId}:ask-1`);
  assert.ok(approval, 'approval request should be enqueued');

  socket.sendError = new Error('approval socket closed');
  assert.doesNotThrow(() => approval.respond(true));

  assert.equal(
    useUIStore.getState().pendingApprovals.some((item) => item.id === `${runId}:ask-1`),
    false,
    'the approval card must not stay answerable'
  );
  const chat = controller.get(botId);
  assert.equal(chat.status, 'idle');
  assert.match(String(chat.error), /无法提交审批.*approval socket closed/);
});

test('approval response on a closed socket is reported instead of silently swallowed', async () => {
  const botId = await idleBot('approval-closed');
  const socket = begin(botId, 'need approval');
  await sessionInit(socket, botId);
  const runId = runIdOf(socket);
  turnStarted(socket, runId, 'need approval');
  socket.receive({
    type: 'approval_request', runId, approvalId: 'ask-2', method: 'confirm',
    title: '审批', message: 'ask', options: ['允许', '拒绝'],
  });
  const approval = useUIStore.getState().pendingApprovals.find((item) => item.id === `${runId}:ask-2`);
  assert.ok(approval);

  // The transport closed, but no close callback was observed yet.
  socket.readyState = FakeWebSocket.CLOSED;
  assert.doesNotThrow(() => approval.respond(true));

  const chat = controller.get(botId);
  assert.equal(chat.status, 'idle', 'a lost approval answer must not leave the turn running');
  assert.match(String(chat.error), /连接已断开/);
  assert.equal(
    useUIStore.getState().pendingApprovals.some((item) => item.id === `${runId}:ask-2`),
    false
  );
});

test('an asynchronous transport error while queued releases controls and keeps the draft', async () => {
  const botId = await idleBot('queued-error');
  const socket = begin(botId, 'hello');
  assert.equal(controller.get(botId).status, 'queued');

  socket.fail();

  const chat = controller.get(botId);
  assert.equal(chat.status, 'idle');
  assert.match(String(chat.error), /无法连接 Cortex Core/);
  assert.equal(chat.draft, 'hello');
  assert.equal(prompts(socket).length, 0);
});

test('a socket close after abort keeps cancelling controls from sticking', async () => {
  const botId = await idleBot('abort-close');
  const socket = begin(botId, 'hello');
  await sessionInit(socket, botId);
  const runId = runIdOf(socket);
  turnStarted(socket, runId, 'hello');
  socket.receive({ type: 'text_delta', runId, text: 'partial answer' });
  controller.stop(botId);
  assert.equal(controller.get(botId).status, 'cancelling');

  // Core closed the transport instead of sending a terminal event.
  socket.disconnect();

  const chat = controller.get(botId);
  assert.equal(chat.status, 'idle');
  assert.equal(chat.error, null);
  assert.deepEqual(
    chat.messages.map(({ id, content }) => [id, content]),
    [[`${runId}:user`, 'hello'], [`${runId}:assistant`, 'partial answer']]
  );
  assert.equal(FakeWebSocket.instances.length, 1);
});

test('a socket close after an approval answer preserves the accepted turn', async () => {
  const botId = await idleBot('approval-close');
  const socket = begin(botId, 'need approval');
  await sessionInit(socket, botId);
  const runId = runIdOf(socket);
  turnStarted(socket, runId, 'need approval');
  socket.receive({
    type: 'approval_request', runId, approvalId: 'ask-3', method: 'confirm',
    title: '审批', message: 'ask', options: ['允许', '拒绝'],
  });
  const approval = useUIStore.getState().pendingApprovals.find((item) => item.id === `${runId}:ask-3`);
  assert.ok(approval);
  approval.respond(true);
  assert.deepEqual(
    socket.sent.find((event) => event.type === 'approval_response'),
    { type: 'approval_response', runId, id: 'ask-3', confirmed: true }
  );

  socket.disconnect();

  const chat = controller.get(botId);
  assert.equal(chat.status, 'idle');
  assert.match(String(chat.error), /连接已断开/);
  assert.deepEqual(chat.messages.map(({ id }) => id), [`${runId}:user`]);
  assert.equal(
    useUIStore.getState().pendingApprovals.some((item) => item.id === `${runId}:ask-3`),
    false
  );
});

test('queued, running and cancelling states keep partial output and a single prompt', async () => {
  const botId = await idleBot('states');
  const socket = begin(botId, 'hello');
  assert.equal(controller.get(botId).status, 'queued');

  await sessionInit(socket, botId);
  assert.equal(controller.get(botId).status, 'queued');
  assert.equal(prompts(socket).length, 1);
  const runId = runIdOf(socket);

  turnStarted(socket, runId, 'hello');
  assert.equal(controller.get(botId).status, 'running');
  assert.equal(controller.get(botId).draft, '');
  socket.receive({ type: 'text_delta', runId, text: 'partial answer' });
  assert.equal(
    controller.get(botId).messages.find((message) => message.id === `${runId}:assistant`)?.content,
    'partial answer'
  );

  controller.stop(botId);
  assert.equal(
    controller.get(botId).status,
    'cancelling',
    'the UI needs an observable cancelling state'
  );
  assert.deepEqual(socket.sent.find((event) => event.type === 'abort'), { type: 'abort', runId });

  controller.setDraft(botId, 'queued behind stop');
  void controller.send(botId, null, false);
  assert.equal(FakeWebSocket.instances.length, 1, 'no duplicate prompt while cancelling');
  assert.equal(prompts(socket).length, 1);

  socket.receive({ type: 'stopped', runId });
  const chat = controller.get(botId);
  assert.equal(chat.status, 'idle');
  assert.equal(chat.error, null);
  assert.deepEqual(
    chat.messages.map(({ id, content }) => [id, content]),
    [[`${runId}:user`, 'hello'], [`${runId}:assistant`, 'partial answer']]
  );
});

test('a late turn acknowledgement after Stop stays cancelling and keeps the accepted turn', async () => {
  const botId = await idleBot('late-start');
  const socket = begin(botId, 'hello');
  await sessionInit(socket, botId);
  assert.equal(controller.get(botId).status, 'queued');
  assert.equal(prompts(socket).length, 1);
  const runId = runIdOf(socket);
  const abortCount = () => socket.sent.filter((event) => event.type === 'abort').length;

  // Stop while the turn is still queued: the prompt was dispatched, but Core
  // has not acknowledged the turn yet.
  controller.stop(botId);
  assert.equal(controller.get(botId).status, 'cancelling');
  assert.deepEqual(socket.sent.find((event) => event.type === 'abort'), { type: 'abort', runId });
  assert.equal(abortCount(), 1);

  // The queued acknowledgement arrives late. It must still record the accepted
  // user message and clean the draft, without re-enabling the turn.
  turnStarted(socket, runId, 'hello');
  let chat = controller.get(botId);
  assert.equal(chat.status, 'cancelling', 'a late acknowledgement must not revert to running');
  assert.equal(chat.draft, '', 'the accepted prompt still clears the draft');
  assert.deepEqual(
    chat.messages.map(({ id, content }) => [id, content]),
    [[`${runId}:user`, 'hello']]
  );

  // Stop stays disabled: status remains cancelling and no second abort is sent.
  controller.stop(botId);
  assert.equal(controller.get(botId).status, 'cancelling');
  assert.equal(abortCount(), 1, 'a disabled Stop must not abort the run twice');

  // A duplicate late acknowledgement is equally ignored.
  turnStarted(socket, runId, 'hello');
  chat = controller.get(botId);
  assert.equal(chat.status, 'cancelling');
  assert.deepEqual(chat.messages.map(({ id }) => id), [`${runId}:user`]);

  // Cancelling persists until the terminal event arrives.
  socket.receive({ type: 'stopped', runId });
  chat = controller.get(botId);
  assert.equal(chat.status, 'idle');
  assert.equal(chat.error, null);
  assert.deepEqual(
    chat.messages.map(({ id, content }) => [id, content]),
    [[`${runId}:user`, 'hello']]
  );
});

test('disconnect keeps accepted and partial messages and reload neither replays nor duplicates', async () => {
  const botId = await idleBot('disconnect');
  const socket = begin(botId, 'hello');
  await sessionInit(socket, botId);
  const runId = runIdOf(socket);
  turnStarted(socket, runId, 'hello');
  socket.receive({ type: 'text_delta', runId, text: 'partial answer' });

  socket.disconnect();
  let chat = controller.get(botId);
  assert.equal(chat.status, 'idle');
  assert.match(String(chat.error), /连接已断开/);
  assert.deepEqual(
    chat.messages.map(({ id, content }) => [id, content]),
    [[`${runId}:user`, 'hello'], [`${runId}:assistant`, 'partial answer']]
  );

  const socketCount = FakeWebSocket.instances.length;
  const promptCount = prompts(socket).length;
  storedMessages.set(botId, [
    { id: `${runId}:user`, role: 'user', content: 'hello', timestamp: '12:00' },
    { id: `${runId}:assistant`, role: 'assistant', content: 'partial answer', timestamp: '12:00' },
  ]);
  controller.load(botId);
  await flush();

  chat = controller.get(botId);
  assert.equal(chat.status, 'idle');
  assert.deepEqual(
    chat.messages.map(({ id, content }) => [id, content]),
    [[`${runId}:user`, 'hello'], [`${runId}:assistant`, 'partial answer']]
  );
  assert.equal(FakeWebSocket.instances.length, socketCount, 'reload must not open a send socket');
  assert.equal(prompts(socket).length, promptCount, 'reload must not resend the prompt');
});

test('disconnect before acceptance keeps the draft and reload does not auto-replay it', async () => {
  const botId = await idleBot('unaccepted');
  const socket = begin(botId, 'maybe delivered');
  await sessionInit(socket, botId);
  const runId = runIdOf(socket);
  assert.equal(prompts(socket).length, 1);

  socket.disconnect();
  let chat = controller.get(botId);
  assert.equal(chat.status, 'idle');
  assert.equal(chat.draft, 'maybe delivered');
  assert.match(String(chat.error), /连接已断开/);

  storedMessages.set(botId, [
    { id: `${runId}:user`, role: 'user', content: 'maybe delivered', timestamp: '12:00' },
  ]);
  const socketCount = FakeWebSocket.instances.length;
  const promptCount = prompts(socket).length;
  controller.load(botId);
  await flush();

  chat = controller.get(botId);
  assert.deepEqual(chat.messages.map(({ id }) => id), [`${runId}:user`]);
  assert.equal(chat.draft, 'maybe delivered', 'a delivery with no acceptance is never discarded');
  assert.equal(FakeWebSocket.instances.length, socketCount, 'no automatic retry with a new id');
  assert.equal(prompts(socket).length, promptCount);
});

test('provider transport errors use the shared formatter and retain partial output', async () => {
  const botId = await idleBot('provider');
  const socket = begin(botId, 'hello');
  await sessionInit(socket, botId);
  const runId = runIdOf(socket);
  turnStarted(socket, runId, 'hello');
  socket.receive({ type: 'text_delta', runId, text: 'partial answer' });

  socket.receive({
    type: 'error', runId,
    message: 'Client network socket disconnected before secure TLS connection was established (ECONNRESET)',
  });

  const chat = controller.get(botId);
  assert.equal(chat.status, 'idle');
  assert.match(String(chat.error), /网络连接中断/);
  assert.doesNotMatch(String(chat.error), /ECONNRESET/);
  assert.equal(
    chat.messages.find((message) => message.id === `${runId}:assistant`)?.content,
    'partial answer'
  );
});

test('per-Bot state is isolated and duplicate sends create no second socket', async () => {
  const first = await idleBot('isolated-a');
  const second = await idleBot('isolated-b');

  const firstSocket = begin(first, 'alpha');
  void controller.send(first, null, false);
  assert.equal(FakeWebSocket.instances.length, 1, 'a duplicate send must be ignored');
  await sessionInit(firstSocket, first);
  const firstRun = runIdOf(firstSocket);
  assert.equal(prompts(firstSocket).length, 1);

  const secondSocket = begin(second, 'beta');
  assert.notEqual(secondSocket, firstSocket);
  assert.equal(controller.get(first).status, 'queued');
  assert.equal(controller.get(second).status, 'queued');

  turnStarted(firstSocket, firstRun, 'alpha');
  firstSocket.receive({ type: 'text_delta', runId: firstRun, text: 'A only' });
  assert.equal(controller.get(first).status, 'running');
  assert.equal(controller.get(second).status, 'queued');
  assert.equal(controller.get(second).messages.length, 0, 'output must not leak across Bots');

  await sessionInit(secondSocket, second);
  const secondRun = runIdOf(secondSocket);
  turnStarted(secondSocket, secondRun, 'beta');
  assert.equal(controller.get(second).status, 'running');

  controller.setDraft(first, 'again');
  controller.setDraft(second, 'again');
  void controller.send(first, null, false);
  void controller.send(second, null, false);
  assert.equal(FakeWebSocket.instances.length, 2);
  assert.equal(prompts(firstSocket).length, 1);
  assert.equal(prompts(secondSocket).length, 1);
  assert.deepEqual(
    controller.get(first).messages.map(({ content }) => content),
    ['alpha', 'A only']
  );
  assert.deepEqual(
    controller.get(second).messages.map(({ content }) => content),
    ['beta']
  );
});

test('the approved project binding and Bot-only routes are preserved', async () => {
  const botId = await idleBot('project');
  const project = '/tmp/synthetic project with spaces';
  const socket = begin(botId, 'PROJECT_CWD', project, true);
  await sessionInit(socket, botId);

  const prompt = prompts(socket)[0];
  assert.equal(prompt.profile, botId);
  assert.equal(prompt.sessionId, `bot-${botId}`);
  assert.equal(prompt.expectedWorkspacePath, project);
  assert.equal(prompt.projectTask, true);
  const socketUrl = new URL(socket.url);
  assert.equal(socketUrl.pathname, '/agent');
  assert.equal(socketUrl.searchParams.get('bot'), botId);
  assert.equal(socketUrl.searchParams.get('profile'), null);
  assert.equal(fetchCalls.at(-1).pathname, `/api/bot-manager/bots/${botId}/chat`);
});

test('a reload failure is visible and does not discard the current messages', async () => {
  const botId = await idleBot('reload-error');
  const socket = begin(botId, 'hello');
  await sessionInit(socket, botId);
  const runId = runIdOf(socket);
  turnStarted(socket, runId, 'hello');
  socket.receive({ type: 'text_delta', runId, text: 'partial answer' });
  socket.disconnect();
  const before = controller.get(botId).messages;

  failingLoads.add(botId);
  controller.load(botId);
  await flush();

  const chat = controller.get(botId);
  assert.equal(chat.status, 'idle');
  assert.match(String(chat.error), /synthetic load failure/);
  assert.deepEqual(chat.messages, before);
});
