import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FakeWebSocket,
  cleanupEngine,
  delay,
  flush,
  lastAssistant,
  loadRuntime,
  makeProject,
  makeSession,
  resetRuntime,
  waitFor,
} from './live-transport-harness.mjs';

const runtime = await loadRuntime();
const { CortexEngineClient, chatStore, settingsStore, workspaceStore, profileStore } =
  runtime;
const {
  MAX_MESSAGE_ACTIVITY_ENTRIES,
  migrateMessageActivity,
  normalizeMessageActivity,
  projectMessageActivity,
} = await import('../src/lib/messageActivity.ts');

function textSlices(message) {
  return (message.activity || [])
    .filter((entry) => entry.kind === 'text')
    .map((entry) => message.content.slice(entry.start, entry.end));
}

async function settledWithin(promise, timeoutMs = 300) {
  return Promise.race([
    promise.then(
      () => ({ status: 'resolved' }),
      (error) => ({ status: 'rejected', error })
    ),
    delay(timeoutMs).then(() => ({ status: 'timeout' })),
  ]);
}

function promptFrames(ws) {
  return ws.frames('prompt');
}

test('Core health protocol must match before testing the authenticated connection', async () => {
  const previousFetch = globalThis.fetch;
  const url = 'ws://127.0.0.1:8765/agent';
  try {
    for (const body of [{ protocol: 2 }, { protocol: 2, authProtocol: 2 }, { protocol: 2, authProtocol: '1' }, { protocol: 1, authProtocol: 1 }]) {
      FakeWebSocket.reset();
      globalThis.fetch = async () => new Response(JSON.stringify(body), { status: 200 });
      const result = await new CortexEngineClient().testConnection(url);
      assert.equal(result.success, false);
      assert.match(result.error, /匹配|升级/);
      assert.equal(FakeWebSocket.instances.length, 0, 'incompatible health cannot open a socket');
    }
    globalThis.fetch = async () => new Response(JSON.stringify({ protocol: 2 }), { status: 200 });
    const httpMismatch = await new CortexEngineClient().testConnection('http://127.0.0.1:8765/events');
    assert.equal(httpMismatch.success, false);
    assert.match(httpMismatch.error, /认证协议/);
    globalThis.fetch = async () => new Response(JSON.stringify({ protocol: 2, authProtocol: 1 }), { status: 200 });
    assert.equal((await new CortexEngineClient().testConnection('http://127.0.0.1:8765/events')).success, true);
    FakeWebSocket.reset();
    const opening = new CortexEngineClient().testConnection(url);
    await waitFor(() => FakeWebSocket.instances.length === 1, 'compatible health opens socket');
    const ws = FakeWebSocket.instances[0];
    ws.open();
    assert.equal((await opening).success, true);
    assert.equal(ws.frames('auth').length, 1, 'health success must still authenticate WS');
  } finally {
    globalThis.fetch = previousFetch;
    FakeWebSocket.reset();
  }
});

test('no prompt is sent until the server acknowledges authentication', async () => {
  resetRuntime(runtime);
  FakeWebSocket.autoAuthenticate = false;
  const engine = new CortexEngineClient();
  try {
    const pending = engine.sendPrompt('authenticated turn');
    const ws = FakeWebSocket.instances[0];
    ws.open();
    await waitFor(() => ws.frames('auth').length === 1, 'client auth frame');
    assert.equal(ws.frames('auth')[0].secret, 'a'.repeat(64));
    assert.equal(promptFrames(ws).length, 0);
    ws.message({ type: 'session_init', sessionId: 's1' });
    await flush();
    assert.equal(promptFrames(ws).length, 0, 'business frame cannot substitute for auth_ok');
    ws.message({ type: 'auth_ok' });
    await waitFor(() => promptFrames(ws).length === 1, 'prompt after auth_ok');
    ws.message({ type: 'done', runId: promptFrames(ws)[0].runId });
    assert.equal((await settledWithin(pending)).status, 'resolved');
  } finally {
    await cleanupEngine(engine);
  }
});

test('prewarm while a prompt socket is connecting reuses that socket', async () => {
  resetRuntime(runtime);
  const engine = new CortexEngineClient();
  try {
    const prompt = engine.sendPrompt('hello');
    const warm = engine.prewarm();

    assert.equal(
      FakeWebSocket.instances.length,
      1,
      'prewarm must join the prompt socket instead of replacing it'
    );
    const ws = FakeWebSocket.instances[0];
    ws.open();
    await warm;

    const prompts = promptFrames(ws);
    assert.equal(prompts.length, 1, 'the prompt is sent on the shared socket');
    assert.equal(ws.frames('warmup').length, 1, 'warmup is sent on the shared socket');
    assert.equal(prompts[0].sessionId, 's1');
    assert.equal(chatStore.getState().streamingSessions.s1, true);

    ws.message({ type: 'text_delta', runId: prompts[0].runId, text: 'shared' });
    await waitFor(() => lastAssistant(runtime, 's1')?.content === 'shared', 'delta flush');
    ws.message({ type: 'done', runId: prompts[0].runId });

    assert.equal((await settledWithin(prompt)).status, 'resolved');
    assert.equal(chatStore.getState().streamingSessions.s1, false);
    assert.equal(lastAssistant(runtime, 's1').thinking.isFinished, true);
  } finally {
    await cleanupEngine(engine);
  }
});

test('a prompt joins a public prewarm that is still connecting', async () => {
  resetRuntime(runtime);
  const engine = new CortexEngineClient();
  try {
    const warm = engine.prewarm();
    const prompt = engine.sendPrompt('after warmup');

    assert.equal(
      FakeWebSocket.instances.length,
      1,
      'the prompt must reuse the connecting warmup socket'
    );
    const ws = FakeWebSocket.instances[0];
    ws.open();
    await warm;

    assert.equal(ws.frames('warmup').length, 1);
    const prompts = promptFrames(ws);
    assert.equal(prompts.length, 1);
    ws.message({ type: 'done', runId: prompts[0].runId });
    assert.equal((await settledWithin(prompt)).status, 'resolved');
    assert.equal(chatStore.getState().streamingSessions.s1, false);
  } finally {
    await cleanupEngine(engine);
  }
});

test('disposeSession while connecting rejects the waiter and ignores a late open callback', async () => {
  resetRuntime(runtime);
  const engine = new CortexEngineClient();
  try {
    const prompt = engine.sendPrompt('dispose while connecting');
    const ws = FakeWebSocket.instances[0];
    assert.equal(ws.readyState, FakeWebSocket.CONNECTING);

    engine.disposeSession('s1');
    assert.equal(ws.closeCalls, 1);
    assert.equal(engine.connections.has('s1'), false);
    assert.equal(chatStore.getState().streamingSessions.s1, false);
    assert.equal(chatStore.getState().abortControllers.s1, null);

    ws.emitOpen();
    ws.emitClose();
    await flush();

    assert.equal(promptFrames(ws).length, 0, 'a disposed socket never receives the prompt');
    assert.equal((await settledWithin(prompt, 400)).status, 'resolved');
    assert.equal(engine.connections.has('s1'), false);
    assert.equal(settingsStore.getState().coreBridge.isConnected, false);
  } finally {
    await cleanupEngine(engine);
  }
});

test('overlapping same-key sendPrompt calls share one socket but keep one active turn', async () => {
  resetRuntime(runtime);
  const engine = new CortexEngineClient();
  try {
    const first = engine.sendPrompt('first');
    const duplicate = engine.sendPrompt('duplicate');

    assert.equal(
      FakeWebSocket.instances.length,
      1,
      'a same-key duplicate must not replace the in-flight socket'
    );
    const ws = FakeWebSocket.instances[0];
    ws.open();
    await flush();

    const prompts = promptFrames(ws);
    assert.equal(
      prompts.length,
      1,
      'Core tracks one currentRunId per socket, so only the owner may prompt'
    );
    assert.equal(prompts[0].prompt, 'first');
    assert.equal(
      (await settledWithin(duplicate)).status,
      'resolved',
      'the dropped duplicate settles instead of hanging on a stranded run'
    );

    ws.message({ type: 'done', runId: prompts[0].runId });
    assert.equal((await settledWithin(first)).status, 'resolved');
    assert.equal(chatStore.getState().streamingSessions.s1, false);

    // The next turn is sequential, not overlapping: it must start on the same
    // open socket once the owner has finished.
    const next = engine.sendPrompt('next');
    await flush();
    const framesAfterNext = promptFrames(ws);
    assert.equal(framesAfterNext.length, 2, 'a sequential prompt after finish is sent');
    assert.equal(framesAfterNext[1].prompt, 'next');
    assert.equal(FakeWebSocket.instances.length, 1, 'the open socket is reused');
    assert.equal(chatStore.getState().streamingSessions.s1, true);

    ws.message({ type: 'done', runId: framesAfterNext[1].runId });
    assert.equal((await settledWithin(next)).status, 'resolved');
    assert.equal(chatStore.getState().streamingSessions.s1, false);
  } finally {
    await cleanupEngine(engine);
  }
});

test('a synchronous duplicate sendPrompt adds no optimistic rows and keeps the owner controller', async () => {
  resetRuntime(runtime);
  const engine = new CortexEngineClient();
  try {
    const first = engine.sendPrompt('first');
    const ownerController = chatStore.getState().abortControllers.s1;
    assert.ok(ownerController, 'the owner allocated the session controller');

    const duplicate = engine.sendPrompt('duplicate');

    const session = chatStore
      .getState()
      .sessions.find((candidate) => candidate.id === 's1');
    assert.deepEqual(
      session.messages
        .filter((message) => message.role === 'user')
        .map((message) => message.content),
      ['first'],
      'the duplicate must not append optimistic user content'
    );
    assert.equal(
      session.messages.filter((message) => message.role === 'assistant').length,
      1,
      'the duplicate must not append an assistant placeholder'
    );
    assert.equal(
      chatStore.getState().abortControllers.s1,
      ownerController,
      'the duplicate must not replace the owner abort controller'
    );
    assert.equal(chatStore.getState().streamingSessions.s1, true);
    assert.equal(FakeWebSocket.instances.length, 1);

    const ws = FakeWebSocket.instances[0];
    assert.equal(ws.readyState, FakeWebSocket.CONNECTING);
    ws.open();
    await flush();

    const prompts = promptFrames(ws);
    assert.equal(prompts.length, 1, 'only the owner writes a prompt frame');
    assert.equal(prompts[0].prompt, 'first');
    assert.equal(
      (await settledWithin(duplicate)).status,
      'resolved',
      'the duplicate resolves as a no-op'
    );

    ws.message({ type: 'done', runId: prompts[0].runId });
    assert.equal((await settledWithin(first)).status, 'resolved');
    assert.equal(chatStore.getState().streamingSessions.s1, false);
  } finally {
    await cleanupEngine(engine);
  }
});

test('a turn stopped while connecting cannot clear the replacement that starts after it', async () => {
  resetRuntime(runtime);
  const engine = new CortexEngineClient();
  try {
    const stopped = engine.sendPrompt('stopped');
    const ws = FakeWebSocket.instances[0];
    assert.equal(ws.readyState, FakeWebSocket.CONNECTING);

    chatStore.getState().stopStreaming();
    assert.equal(chatStore.getState().streamingSessions.s1, false);
    assert.equal(chatStore.getState().abortControllers.s1, null);

    const replacement = engine.sendPrompt('replacement');
    const replacementController = chatStore.getState().abortControllers.s1;
    assert.ok(replacementController, 'the replacement owns a fresh controller');
    assert.equal(chatStore.getState().streamingSessions.s1, true);
    assert.equal(
      FakeWebSocket.instances.length,
      1,
      'the replacement joins the still-connecting socket'
    );

    ws.open();
    await flush();

    const prompts = promptFrames(ws);
    assert.equal(prompts.length, 1, 'the stopped turn never writes a prompt');
    assert.equal(prompts[0].prompt, 'replacement');
    assert.equal(
      chatStore.getState().streamingSessions.s1,
      true,
      'late cleanup from the stopped turn must not stop the replacement'
    );
    assert.equal(
      chatStore.getState().abortControllers.s1,
      replacementController,
      'late cleanup from the stopped turn must not clear the replacement controller'
    );
    assert.equal(
      (await settledWithin(stopped)).status,
      'resolved',
      'the stopped turn settles after the socket opens'
    );

    const assistants = runtime.chatStore
      .getState()
      .sessions.find((session) => session.id === 's1')
      .messages.filter((message) => message.role === 'assistant');
    assert.equal(assistants.length, 2, 'each send owns its own placeholder');
    assert.equal(
      assistants[0].thinking.isFinished,
      true,
      'the stopped placeholder is settled'
    );
    assert.equal(
      assistants[1].thinking.isFinished,
      false,
      'the replacement placeholder stays active'
    );

    ws.message({ type: 'text_delta', runId: prompts[0].runId, text: 'replacement-output' });
    await waitFor(
      () => lastAssistant(runtime, 's1')?.content === 'replacement-output',
      'replacement delta'
    );
    ws.message({ type: 'done', runId: prompts[0].runId });
    assert.equal((await settledWithin(replacement)).status, 'resolved');
    assert.equal(chatStore.getState().streamingSessions.s1, false);
    assert.equal(chatStore.getState().abortControllers.s1, null);
  } finally {
    await cleanupEngine(engine);
  }
});

test('a stopped socket that fails later cannot clear the replacement run on a new connection', async () => {
  resetRuntime(runtime, {
    sessions: [makeSession('s1', 'p1'), makeSession('s2', 'p2')],
    activeSessionId: 's1',
  });
  const engine = new CortexEngineClient();
  try {
    const stopped = engine.sendPrompt('stopped');
    const oldWs = FakeWebSocket.instances[0];
    assert.equal(oldWs.readyState, FakeWebSocket.CONNECTING);

    chatStore.getState().stopStreaming();
    // A different key retires the stopped socket, so the replacement runs on a
    // new connection before the retired socket finishes failing.
    chatStore.getState().moveSessionToProject('s1', 'p2');
    const replacement = engine.sendPrompt('replacement');
    const replacementController = chatStore.getState().abortControllers.s1;
    assert.ok(replacementController);
    assert.equal(FakeWebSocket.instances.length, 2);
    const liveWs = FakeWebSocket.instances[1];
    assert.equal(oldWs.closeCalls, 1, 'the stopped connecting socket is retired');

    liveWs.open();
    await flush();

    assert.equal(promptFrames(liveWs).length, 1);
    assert.equal(promptFrames(liveWs)[0].prompt, 'replacement');
    assert.equal(
      chatStore.getState().streamingSessions.s1,
      true,
      'the stopped socket failure must not stop the replacement'
    );
    assert.equal(chatStore.getState().abortControllers.s1, replacementController);
    assert.equal((await settledWithin(stopped)).status, 'resolved');
    assert.equal(engine.connections.get('s1').ws, liveWs);

    // Late callbacks from the retired socket must not disturb the successor.
    oldWs.emitError();
    oldWs.emitClose();
    await flush();
    assert.equal(chatStore.getState().streamingSessions.s1, true);
    assert.equal(chatStore.getState().abortControllers.s1, replacementController);
    assert.equal(engine.connections.get('s1').ws, liveWs);

    const [frame] = promptFrames(liveWs);
    liveWs.message({ type: 'done', runId: frame.runId });
    assert.equal((await settledWithin(replacement)).status, 'resolved');
    assert.equal(chatStore.getState().streamingSessions.s1, false);
    assert.equal(chatStore.getState().abortControllers.s1, null);
  } finally {
    await cleanupEngine(engine);
  }
});

test('stale open/error/close/message callbacks from a replaced socket cannot mutate its successor', async () => {
  resetRuntime(runtime, {
    sessions: [makeSession('s1', 'p1'), makeSession('s2', 'p2')],
    activeSessionId: 's1',
  });
  const engine = new CortexEngineClient();
  try {
    const supersededPrompt = engine.sendPrompt('old workspace');

    assert.equal(FakeWebSocket.instances.length, 1);
    const oldWs = FakeWebSocket.instances[0];
    assert.equal(oldWs.readyState, FakeWebSocket.CONNECTING);

    // A workspace change before the first socket opens gives the next ensure a
    // different key, so the old connecting socket is legitimately replaced.
    chatStore.getState().moveSessionToProject('s1', 'p2');
    const warm = engine.prewarm();
    assert.equal(FakeWebSocket.instances.length, 2);
    const liveWs = FakeWebSocket.instances[1];
    assert.equal(oldWs.closeCalls, 1, 'the stale connecting socket is closed');

    // Both callbacks are deliberately delivered late, before/around the new
    // socket opening.
    oldWs.emitOpen();
    liveWs.open();
    await warm;

    const outcome = await settledWithin(supersededPrompt, 400);
    assert.equal(
      outcome.status,
      'resolved',
      'the superseded prompt settles instead of hanging on the detached socket'
    );
    assert.equal(
      promptFrames(oldWs).length,
      0,
      'no prompt is written to the replaced socket by a late open callback'
    );
    assert.equal(engine.connections.get('s1').ws, liveWs);
    assert.equal(settingsStore.getState().coreBridge.isConnected, true);

    // Late transport callbacks from the old socket must not flip global state
    // or delete the successor.
    oldWs.emitError();
    oldWs.emitClose();
    assert.equal(settingsStore.getState().coreBridge.isConnected, true);
    assert.equal(engine.connections.get('s1').ws, liveWs);

    oldWs.message({ type: 'text_delta', text: 'STALE-TEXT' });
    oldWs.message({ type: 'session_init', sessionId: 's1', workspace: { projectName: 'Stale' } });
    await delay(60);
    const assistant = lastAssistant(runtime, 's1');
    assert.ok(!String(assistant?.content || '').includes('STALE-TEXT'));
    assert.equal(workspaceStore.getState().projectName, '', 'stale session_init is ignored');
  } finally {
    await cleanupEngine(engine);
  }
});

test('background session_init does not overwrite the active workspace projectName', async () => {
  resetRuntime(runtime, {
    sessions: [makeSession('s1', 'p1'), makeSession('s2', 'p2')],
    activeSessionId: 's2',
    projectName: 'ActiveWorkspace',
  });
  const engine = new CortexEngineClient();
  try {
    const backgroundWarm = engine.prewarm();
    chatStore.getState().setActiveSession('s1');

    const backgroundWs = FakeWebSocket.instances[0];
    backgroundWs.open();
    await backgroundWarm;
    backgroundWs.message({
      type: 'session_init',
      sessionId: 's2',
      workspace: { projectName: 'BackgroundProject', rootDir: '/tmp/fixture-beta' },
    });
    await flush();
    assert.equal(
      workspaceStore.getState().projectName,
      'ActiveWorkspace',
      'a background conversation cannot relabel the active workspace'
    );

    const activeWarm = engine.prewarm();
    const activeWs = FakeWebSocket.instances[1];
    activeWs.open();
    await activeWarm;
    activeWs.message({
      type: 'session_init',
      sessionId: 's1',
      workspace: { projectName: 'ActiveProjectRenamed', rootDir: '/tmp/fixture-alpha' },
    });
    await flush();
    assert.equal(
      workspaceStore.getState().projectName,
      'ActiveProjectRenamed',
      'the active conversation still updates the workspace name'
    );
  } finally {
    await cleanupEngine(engine);
  }
});

test('Stop still finishes the run when ws.send(abort) throws while OPEN', async () => {
  resetRuntime(runtime);
  const engine = new CortexEngineClient();
  try {
    const prompt = engine.sendPrompt('stop me');
    const ws = FakeWebSocket.instances[0];
    ws.open();
    await flush();
    assert.equal(promptFrames(ws).length, 1);

    assert.ok(chatStore.getState().abortControllers.s1, 'prompt installed an abort controller');
    ws.sendHook = (frame) => {
      if (frame.type === 'abort') throw new Error('fixture abort send failure');
    };

    const failures = [];
    try {
      chatStore.getState().stopStreaming();
    } catch (error) {
      failures.push(`Stop threw: ${error.message}`);
    }
    const outcome = await settledWithin(prompt, 400);
    if (outcome.status === 'timeout') failures.push('sendPrompt never resolved after Stop');

    const assistant = lastAssistant(runtime, 's1');
    if (assistant?.thinking?.isFinished !== true) {
      failures.push('assistant thinking was not settled');
    }
    if (chatStore.getState().streamingSessions.s1 !== false) {
      failures.push('session remained streaming');
    }
    if (chatStore.getState().abortControllers.s1 !== null) {
      failures.push('abort controller was not cleared');
    }
    assert.deepEqual(failures, []);
  } finally {
    await cleanupEngine(engine);
  }
});

test('an unknown-prompt error is surfaced exactly once and never retried', async () => {
  resetRuntime(runtime);
  const engine = new CortexEngineClient();
  try {
    const prompt = engine.sendPrompt('unknown prompt fixture');
    const ws = FakeWebSocket.instances[0];
    ws.open();
    await flush();
    const [frame] = promptFrames(ws);
    assert.ok(frame);

    ws.message({ type: 'error', message: 'unknown prompt: fixture' });
    assert.equal((await settledWithin(prompt)).status, 'resolved');

    const assistant = lastAssistant(runtime, 's1');
    assert.match(assistant.content, /unknown prompt: fixture/);
    assert.equal(assistant.thinking.isFinished, true);
    assert.equal(chatStore.getState().streamingSessions.s1, false);

    ws.serverClose();
    await delay(120);
    assert.equal(promptFrames(ws).length, 1, 'the engine must not resend an unknown prompt');
    assert.equal(FakeWebSocket.instances.length, 1, 'no replacement socket is opened');
  } finally {
    await cleanupEngine(engine);
  }
});

test('independent session streams survive switching conversations and closing one socket', async () => {
  resetRuntime(runtime, {
    sessions: [makeSession('s1', 'p1'), makeSession('s2', 'p2')],
    activeSessionId: 's1',
  });
  const engine = new CortexEngineClient();
  try {
    const first = engine.sendPrompt('first session');
    const firstWs = FakeWebSocket.instances[0];

    chatStore.getState().setActiveSession('s2');
    const second = engine.sendPrompt('second session');
    const secondWs = FakeWebSocket.instances[1];

    assert.equal(FakeWebSocket.instances.length, 2, 'each session owns a socket');
    assert.equal(firstWs.readyState, FakeWebSocket.CONNECTING);
    assert.equal(firstWs.closeCalls, 0, 'switching sessions does not close the first socket');

    firstWs.open();
    secondWs.open();
    await flush();
    const [firstFrame] = promptFrames(firstWs);
    const [secondFrame] = promptFrames(secondWs);
    assert.equal(firstFrame.sessionId, 's1');
    assert.equal(secondFrame.sessionId, 's2');

    firstWs.message({ type: 'text_delta', runId: firstFrame.runId, text: 'alpha-output' });
    secondWs.message({ type: 'text_delta', runId: secondFrame.runId, text: 'beta-output' });
    await waitFor(
      () =>
        lastAssistant(runtime, 's1')?.content === 'alpha-output' &&
        lastAssistant(runtime, 's2')?.content === 'beta-output',
      'independent deltas'
    );
    assert.equal(chatStore.getState().streamingSessions.s1, true);
    assert.equal(chatStore.getState().streamingSessions.s2, true);

    secondWs.serverClose();
    assert.equal((await settledWithin(second)).status, 'resolved');
    assert.equal(chatStore.getState().streamingSessions.s2, false);
    assert.equal(chatStore.getState().streamingSessions.s1, true);
    assert.equal(engine.connections.get('s1').ws, firstWs);
    assert.equal(engine.connections.has('s2'), false);
    assert.equal(settingsStore.getState().coreBridge.isConnected, true);

    firstWs.message({ type: 'text_delta', runId: firstFrame.runId, text: '+more' });
    firstWs.message({ type: 'done', runId: firstFrame.runId });
    assert.equal((await settledWithin(first)).status, 'resolved');
    assert.match(lastAssistant(runtime, 's1').content, /alpha-output\+more/);
    assert.equal(chatStore.getState().streamingSessions.s1, false);
  } finally {
    await cleanupEngine(engine);
  }
});

test('switching conversation while a socket is connecting keeps output in the captured session', async () => {
  resetRuntime(runtime, {
    sessions: [makeSession('s1', 'p1'), makeSession('s2', 'p2')],
    activeSessionId: 's1',
  });
  const engine = new CortexEngineClient();
  try {
    const prompt = engine.sendPrompt('captured session');
    const ws = FakeWebSocket.instances[0];
    chatStore.getState().setActiveSession('s2');
    ws.open();
    await flush();

    const [frame] = promptFrames(ws);
    assert.equal(frame.sessionId, 's1');
    assert.equal(frame.projectId, 'p1');
    ws.message({ type: 'text_delta', runId: frame.runId, text: 'only-s1' });
    await waitFor(() => lastAssistant(runtime, 's1')?.content === 'only-s1', 'captured delta');

    const s2Session = chatStore.getState().sessions.find((session) => session.id === 's2');
    assert.equal(s2Session.messages.length, 0, 'the newly active conversation is untouched');
    assert.equal(chatStore.getState().streamingSessions.s1, true);
    assert.equal(chatStore.getState().streamingSessions.s2, undefined);

    ws.message({ type: 'done', runId: frame.runId });
    assert.equal((await settledWithin(prompt)).status, 'resolved');
    assert.equal(chatStore.getState().streamingSessions.s1, false);
  } finally {
    await cleanupEngine(engine);
  }
});

test('disposeSession only tears down its own stream; profile reset tears down the rest', async () => {
  resetRuntime(runtime, {
    sessions: [makeSession('s1', 'p1'), makeSession('s2', 'p2')],
    activeSessionId: 's1',
  });
  const engine = new CortexEngineClient();
  try {
    const first = engine.sendPrompt('dispose me');
    const firstWs = FakeWebSocket.instances[0];
    chatStore.getState().setActiveSession('s2');
    const second = engine.sendPrompt('keep me');
    const secondWs = FakeWebSocket.instances[1];
    firstWs.open();
    secondWs.open();
    await flush();

    engine.disposeSession('s1');
    assert.equal((await settledWithin(first)).status, 'resolved');
    assert.equal(firstWs.readyState, FakeWebSocket.CLOSED);
    assert.equal(chatStore.getState().streamingSessions.s1, false);
    assert.equal(chatStore.getState().abortControllers.s1, null);
    assert.equal(chatStore.getState().streamingSessions.s2, true);
    assert.equal(engine.connections.has('s1'), false);
    assert.equal(engine.connections.get('s2').ws, secondWs);

    engine.resetForProfileSwitch();
    assert.equal((await settledWithin(second)).status, 'resolved');
    assert.equal(secondWs.readyState, FakeWebSocket.CLOSED);
    assert.equal(chatStore.getState().streamingSessions.s2, false);
    assert.equal(chatStore.getState().abortControllers.s2, null);
    assert.equal(engine.connections.size, 0);
    assert.equal(settingsStore.getState().coreBridge.isConnected, false);
  } finally {
    await cleanupEngine(engine);
  }
});

test('a profile switch during connect cancels the profile-bound prompt without sending it', async () => {
  resetRuntime(runtime, { currentProfileId: 'alpha' });
  const engine = new CortexEngineClient();
  try {
    const prompt = engine.sendPrompt('profile bound');
    const ws = FakeWebSocket.instances[0];
    assert.ok(ws, 'the prompt opens a socket for the captured profile');
    assert.equal(profileStore.getState().currentProfileId, 'alpha');

    profileStore.getState().switchProfile('default');
    ws.open();
    const outcome = await settledWithin(prompt, 400);

    assert.equal(outcome.status, 'resolved');
    assert.equal(promptFrames(ws).length, 0, 'the prompt never reaches the old profile socket');
    assert.equal(lastAssistant(runtime, 's1').thinking.isFinished, true);
    assert.equal(chatStore.getState().streamingSessions.s1, false);
    assert.equal(engine.connections.has('s1'), false);
  } finally {
    await cleanupEngine(engine);
  }
});

test('text and thinking deltas inside one 50ms window keep arrival order', async () => {
  resetRuntime(runtime);
  const engine = new CortexEngineClient();
  try {
    const prompt = engine.sendPrompt('ordered output');
    const ws = FakeWebSocket.instances[0];
    ws.open();
    await flush();

    // No runId: the connection's single active turn owns these frames.
    ws.message({ type: 'text_delta', text: 'A' });
    ws.message({ type: 'thought_delta', text: 'TT' });
    ws.message({ type: 'text_delta', text: 'B' });

    await waitFor(
      () => lastAssistant(runtime, 's1')?.content === 'AB',
      'batched text flush'
    );
    const message = lastAssistant(runtime, 's1');
    assert.equal(message.thinking.content, 'TT', 'thinking aggregate is complete');
    assert.deepEqual(message.activity, [
      { kind: 'text', start: 0, end: 1 },
      { kind: 'thinking', start: 0, end: 2 },
      { kind: 'text', start: 1, end: 2 },
    ]);
    assert.deepEqual(textSlices(message), ['A', 'B']);

    ws.message({ type: 'done' });
    assert.equal((await settledWithin(prompt)).status, 'resolved');
  } finally {
    await cleanupEngine(engine);
  }
});

test('tool-start flushes prior output, records start order, and repeated starts add no rows', async () => {
  resetRuntime(runtime);
  const engine = new CortexEngineClient();
  try {
    const prompt = engine.sendPrompt('tool order');
    const ws = FakeWebSocket.instances[0];
    ws.open();
    await flush();

    ws.message({ type: 'text_delta', text: 'pre' });
    ws.message({
      type: 'tool_call_start',
      toolId: 't1',
      toolName: 'Read',
      command: 'ls',
    });
    ws.message({
      type: 'tool_call_start',
      toolId: 't1',
      toolName: 'Read',
      command: 'ls',
    });
    ws.message({ type: 'text_delta', text: 'post' });

    await waitFor(
      () => lastAssistant(runtime, 's1')?.content === 'prepost',
      'text around tool boundary'
    );
    let message = lastAssistant(runtime, 's1');
    assert.deepEqual(message.activity, [
      { kind: 'text', start: 0, end: 3 },
      { kind: 'tool', toolId: 't1' },
      { kind: 'text', start: 3, end: 7 },
    ]);
    assert.equal(message.toolCalls.length, 1, 'repeated start never duplicates a row');
    assert.equal(message.toolCalls[0].status, 'running');

    ws.message({ type: 'tool_call_output', toolId: 't1', output: 'result' });
    ws.message({ type: 'tool_call_finish', toolId: 't1', status: 'completed', durationMs: 12 });
    ws.message({
      type: 'tool_call_start',
      toolId: 't1',
      toolName: 'Read',
      command: 'ls -la',
    });
    await flush();

    message = lastAssistant(runtime, 's1');
    assert.equal(message.toolCalls.length, 1, 'late repeated start still updates by id');
    assert.equal(message.toolCalls[0].status, 'completed', 'repeated start does not reopen the row');
    assert.equal(message.toolCalls[0].output, 'result');
    assert.equal(message.toolCalls[0].durationMs, 12);
    assert.equal(message.toolCalls[0].command, 'ls -la');
    assert.equal(
      message.activity.filter((entry) => entry.kind === 'tool').length,
      1,
      'one timeline marker per tool id'
    );

    ws.message({ type: 'done' });
    assert.equal((await settledWithin(prompt)).status, 'resolved');
  } finally {
    await cleanupEngine(engine);
  }
});

test('multiple tools keep start order even when finishes arrive in reverse order', async () => {
  resetRuntime(runtime);
  const engine = new CortexEngineClient();
  try {
    const prompt = engine.sendPrompt('two tools');
    const ws = FakeWebSocket.instances[0];
    ws.open();
    await flush();

    ws.message({ type: 'tool_call_start', toolId: 't1', toolName: 'Read' });
    ws.message({ type: 'tool_call_start', toolId: 't2', toolName: 'Bash' });
    ws.message({ type: 'tool_call_finish', toolId: 't2', status: 'failed', durationMs: 4 });
    ws.message({ type: 'tool_call_finish', toolId: 't1', status: 'completed', durationMs: 9 });
    ws.message({ type: 'text_delta', text: 'done' });

    await waitFor(
      () => lastAssistant(runtime, 's1')?.content === 'done',
      'text after tools'
    );
    const message = lastAssistant(runtime, 's1');
    assert.deepEqual(
      message.activity.filter((entry) => entry.kind === 'tool'),
      [
        { kind: 'tool', toolId: 't1' },
        { kind: 'tool', toolId: 't2' },
      ],
      'timeline order follows tool starts, not completions'
    );
    assert.deepEqual(
      message.toolCalls.map((tool) => [tool.id, tool.status]),
      [
        ['t1', 'completed'],
        ['t2', 'failed'],
      ]
    );
    assert.deepEqual(message.activity[message.activity.length - 1], {
      kind: 'text',
      start: 0,
      end: 4,
    });

    ws.message({ type: 'done' });
    assert.equal((await settledWithin(prompt)).status, 'resolved');
  } finally {
    await cleanupEngine(engine);
  }
});

test('approval markers use the owning pending-request id and skip other runs', async () => {
  resetRuntime(runtime);
  const engine = new CortexEngineClient();
  try {
    const prompt = engine.sendPrompt('approval boundary');
    const ws = FakeWebSocket.instances[0];
    ws.open();
    await flush();
    const [frame] = promptFrames(ws);

    ws.message({ type: 'text_delta', text: 'before' });
    ws.message({
      type: 'approval_request',
      runId: frame.runId,
      approvalId: 'a1',
      method: 'confirm',
      title: 'Allow?',
    });

    let message = lastAssistant(runtime, 's1');
    assert.deepEqual(message.activity, [
      { kind: 'text', start: 0, end: 6 },
      { kind: 'approval', approvalId: 's1:a1' },
    ]);
    const approvals = runtime.uiStore.getState().pendingApprovals;
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0].id, 's1:a1');
    assert.equal(approvals[0].sessionId, 's1');

    // A duplicate frame must not add a second marker or a second request.
    ws.message({
      type: 'approval_request',
      runId: frame.runId,
      approvalId: 'a1',
      method: 'confirm',
      title: 'Allow?',
    });
    message = lastAssistant(runtime, 's1');
    assert.equal(
      message.activity.filter((entry) => entry.kind === 'approval').length,
      1
    );
    assert.equal(runtime.uiStore.getState().pendingApprovals.length, 1);

    // A frame for another run still dispatches, but must not be anchored here.
    ws.message({
      type: 'approval_request',
      runId: 'run-other',
      approvalId: 'a2',
      method: 'confirm',
      title: 'Other run',
    });
    message = lastAssistant(runtime, 's1');
    assert.deepEqual(
      message.activity.filter((entry) => entry.kind === 'approval'),
      [{ kind: 'approval', approvalId: 's1:a1' }]
    );

    // No legacy runId: the connection already establishes run ownership.
    ws.message({
      type: 'approval_request',
      approvalId: 'a3',
      method: 'confirm',
      title: 'Connection owned',
    });
    message = lastAssistant(runtime, 's1');
    assert.deepEqual(message.activity, [
      { kind: 'text', start: 0, end: 6 },
      { kind: 'approval', approvalId: 's1:a1' },
      { kind: 'approval', approvalId: 's1:a3' },
    ]);
    assert.equal(
      runtime.uiStore.getState().pendingApprovals.length,
      3,
      'dispatch itself is unchanged for every request'
    );

    ws.message({ type: 'done', runId: frame.runId });
    assert.equal((await settledWithin(prompt)).status, 'resolved');
  } finally {
    await cleanupEngine(engine);
  }
});

test('text_replace removes discarded text ranges and renders the replacement once', async () => {
  resetRuntime(runtime);
  const engine = new CortexEngineClient();
  try {
    const prompt = engine.sendPrompt('replacement');
    const ws = FakeWebSocket.instances[0];
    ws.open();
    await flush();

    ws.message({ type: 'text_delta', text: 'draft' });
    await waitFor(() => lastAssistant(runtime, 's1')?.content === 'draft', 'draft flush');
    ws.message({ type: 'thought_delta', text: 'why' });
    await waitFor(
      () => lastAssistant(runtime, 's1')?.thinking?.content === 'why',
      'thinking flush'
    );
    ws.message({ type: 'tool_call_start', toolId: 't1', toolName: 'Read' });
    ws.message({ type: 'text_delta', text: 'tail' });
    await waitFor(
      () => lastAssistant(runtime, 's1')?.content === 'drafttail',
      'tail flush'
    );

    ws.message({ type: 'text_replace', text: 'final answer' });
    let message = lastAssistant(runtime, 's1');
    assert.equal(message.content, 'final answer');
    assert.deepEqual(textSlices(message), ['final answer']);
    assert.ok(!message.activity.some(
      (entry) => entry.kind === 'text' && message.content.slice(entry.start, entry.end).includes('draft')
    ));
    assert.deepEqual(message.activity, [
      { kind: 'thinking', start: 0, end: 3 },
      { kind: 'tool', toolId: 't1' },
      { kind: 'text', start: 0, end: 12 },
    ]);

    ws.message({ type: 'text_delta', text: '!' });
    await waitFor(
      () => lastAssistant(runtime, 's1')?.content === 'final answer!',
      'post-replacement delta'
    );
    message = lastAssistant(runtime, 's1');
    assert.deepEqual(
      message.activity.filter((entry) => entry.kind === 'text'),
      [{ kind: 'text', start: 0, end: 13 }],
      'later deltas extend the replacement instead of duplicating it'
    );

    ws.message({ type: 'done' });
    assert.equal((await settledWithin(prompt)).status, 'resolved');
  } finally {
    await cleanupEngine(engine);
  }
});

test('text_replace discards text still pending in the current window', async () => {
  resetRuntime(runtime);
  const engine = new CortexEngineClient();
  try {
    const prompt = engine.sendPrompt('pending replacement');
    const ws = FakeWebSocket.instances[0];
    ws.open();
    await flush();

    ws.message({ type: 'text_delta', text: 'obsolete' });
    ws.message({ type: 'text_replace', text: 'fresh' });
    await delay(80);

    const message = lastAssistant(runtime, 's1');
    assert.equal(message.content, 'fresh', 'the rejected delta never reaches the aggregate');
    assert.deepEqual(message.activity, [{ kind: 'text', start: 0, end: 5 }]);
    assert.deepEqual(textSlices(message), ['fresh']);

    ws.message({ type: 'done' });
    assert.equal((await settledWithin(prompt)).status, 'resolved');
  } finally {
    await cleanupEngine(engine);
  }
});

test('stop/abort flushes buffered output and activity before settling', async () => {
  resetRuntime(runtime);
  const engine = new CortexEngineClient();
  try {
    const prompt = engine.sendPrompt('stop with buffered output');
    const ws = FakeWebSocket.instances[0];
    ws.open();
    await flush();

    ws.message({ type: 'tool_call_start', toolId: 't1', toolName: 'Bash' });
    ws.message({ type: 'text_delta', text: 'stop' });
    ws.message({ type: 'thought_delta', text: 'why' });
    // Buffered text/thinking must land when the run settles, not only on the
    // 50ms timer.
    chatStore.getState().stopStreaming();

    assert.equal((await settledWithin(prompt, 400)).status, 'resolved');
    const message = lastAssistant(runtime, 's1');
    assert.equal(message.content, 'stop');
    assert.equal(message.thinking.content, 'why');
    assert.equal(message.thinking.isFinished, true);
    assert.deepEqual(message.activity, [
      { kind: 'tool', toolId: 't1' },
      { kind: 'text', start: 0, end: 4 },
      { kind: 'thinking', start: 0, end: 3 },
    ]);
    assert.equal(message.toolCalls[0].status, 'failed');
    assert.equal(chatStore.getState().streamingSessions.s1, false);
  } finally {
    await cleanupEngine(engine);
  }
});

test('activity migration drops stale metadata instead of losing sanitized text', () => {
  const toolCalls = [{ id: 't1', name: 'Read', status: 'completed' }];
  const message = {
    content: 'hello',
    thinking: { content: 'think', isExpanded: false, isFinished: true },
    toolCalls,
    activity: [
      { kind: 'thinking', start: 0, end: 5 },
      { kind: 'tool', toolId: 't1' },
      { kind: 'text', start: 0, end: 5 },
    ],
  };
  const sameLengths = { content: 5, thinking: 5 };

  const projection = projectMessageActivity(message);
  assert.equal(projection.legacy, false);
  assert.deepEqual(
    projection.segments.map((segment) => segment.kind),
    ['thinking', 'tool', 'text']
  );
  assert.deepEqual(
    projection.segments.filter((segment) => segment.kind === 'text').map((segment) => segment.text),
    ['hello']
  );

  const legacy = projectMessageActivity({ ...message, activity: undefined });
  assert.equal(legacy.legacy, true);
  assert.equal(legacy.content, 'hello');
  assert.equal(legacy.thinking, 'think');
  assert.equal(legacy.toolCalls.length, 1);

  assert.deepEqual(
    migrateMessageActivity(message, sameLengths),
    message.activity,
    'unchanged source lengths keep offsets'
  );
  assert.deepEqual(
    migrateMessageActivity({ ...message, content: 'HELLO' }, sameLengths),
    message.activity,
    'same-length sanitization keeps valid offsets'
  );
  assert.equal(
    migrateMessageActivity({ ...message, content: 'hello world' }, sameLengths),
    undefined,
    'length-changing sanitization drops the sidecar, never text'
  );
  assert.equal(
    migrateMessageActivity(
      { ...message, activity: [{ kind: 'text', start: 0, end: 3 }] },
      sameLengths
    ),
    undefined,
    'partial coverage would hide surviving text'
  );

  assert.deepEqual(
    normalizeMessageActivity(
      [
        { kind: 'text', start: 0, end: 5 },
        { kind: 'tool', toolId: 'missing' },
      ],
      'hello',
      '',
      undefined,
      toolCalls
    ),
    [{ kind: 'text', start: 0, end: 5 }],
    'orphan tool markers are not kept'
  );

  const overCap = [];
  for (let index = 0; index < 600; index += 1) {
    overCap.push({ kind: 'text', start: index, end: index + 1 });
    overCap.push({ kind: 'approval', approvalId: `a${index}` });
  }
  assert.ok(overCap.length > MAX_MESSAGE_ACTIVITY_ENTRIES);
  assert.equal(
    normalizeMessageActivity(overCap, 'x'.repeat(600), '', undefined, []),
    undefined,
    'over-cap order metadata is dropped in favor of the legacy fallback'
  );
});

test('store hydration keeps valid order metadata and drops it when sanitization changes length', async () => {
  const persisted = [makeSession('s1', 'p1')];
  persisted[0].messages = [
    {
      id: 'kept',
      role: 'assistant',
      content: 'hello',
      timestamp: '10:00',
      thinking: { content: 'think', isExpanded: false, isFinished: true },
      toolCalls: [],
      activity: [
        { kind: 'thinking', start: 0, end: 5 },
        { kind: 'text', start: 0, end: 5 },
      ],
    },
    {
      id: 'dropped',
      role: 'assistant',
      content: 'pi',
      timestamp: '10:00',
      thinking: { content: '', isExpanded: false, isFinished: true },
      toolCalls: [],
      activity: [{ kind: 'text', start: 0, end: 2 }],
    },
  ];
  const data = new Map([
    [
      'cortex-chat-clean-v4',
      JSON.stringify({
        state: { sessions: persisted, activeSessionId: 's1' },
        version: 0,
      }),
    ],
  ]);
  const previousWindow = globalThis.window;
  globalThis.window = {
    localStorage: {
      getItem: (key) => data.get(key) ?? null,
      setItem: (key, value) => {
        data.set(key, value);
      },
      removeItem: (key) => {
        data.delete(key);
      },
    },
    sessionStorage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    },
    addEventListener: () => {},
  };
  try {
    await chatStore.persist.rehydrate();
    const session = chatStore
      .getState()
      .sessions.find((candidate) => candidate.id === 's1');
    const kept = session.messages.find((message) => message.id === 'kept');
    const dropped = session.messages.find((message) => message.id === 'dropped');
    assert.deepEqual(kept.activity, [
      { kind: 'thinking', start: 0, end: 5 },
      { kind: 'text', start: 0, end: 5 },
    ]);
    assert.equal(kept.content, 'hello');
    assert.equal(dropped.content, 'Cortex', 'sanitized text survives in full');
    assert.equal(
      dropped.activity,
      undefined,
      'stale offsets are dropped instead of hiding sanitized text'
    );
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    resetRuntime(runtime);
  }
});
