import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import WebSocket from 'ws';
import { registerTestCore, testCoreFetch, testCoreWsOptions } from './test-support/core-auth.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const resources = process.env.CORTEX_TEST_RESOURCES;
const node = resources ? path.join(resources, 'node') : process.execPath;
const core = resources ? path.join(resources, 'core/cortex-core.mjs') : path.join(root, 'server/cortex-core.mjs');

const fakeEngine = String.raw`
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
const root = process.env.CORTEX_DIRECT_TEST_ROOT;
const session = process.env.CORTEX_SESSION_ID;
const profile = process.env.CORTEX_PROFILE;
const arg = (name) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null;
const file = arg('--session') || path.join(arg('--session-dir'), session + '.jsonl');
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.closeSync(fs.openSync(file, 'a'));
const emit = (event) => console.log(JSON.stringify(event));
let timer;
let active;
let steeringText = '';
let answerApproval;
const approvalExtension = await import(pathToFileURL(path.join(
  process.env.PI_CODING_AGENT_DIR, 'extensions', 'cortex-approval.js'
)).href);
let toolCall;
approvalExtension.default({ on(name, callback) { if (name === 'tool_call') toolCall = callback; } });

async function checkApproval(answer) {
  const outcome = await toolCall({ toolName: 'read', input: { path: 'fixture.txt' } }, {
    ui: { confirm(title, message) {
      return new Promise((resolve) => {
        answerApproval = resolve;
        emit({ type: 'extension_ui_request', id: 'approval-mode-probe', method: 'confirm', title, message });
      });
    } },
  });
  settle(answer + (outcome?.block ? ' blocked' : ' permitted'));
}
function settle(text) {
  if (!active) return;
  clearInterval(timer);
  active = null;
  if (text) {
    const delta = steeringText ? text + ' · received: ' + steeringText : text;
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta } });
  }
  steeringText = '';
  emit({ type: 'agent_settled' });
}
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const message = JSON.parse(line);
  if (message.type === 'cortex_set_turn_scope') {
    emit({ type: 'response', id: message.id, command: message.type, success: true, data: { turnId: message.turnId } });
  } else if (message.type === 'prompt') {
    const previous = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).length;
    fs.appendFileSync(file, JSON.stringify(message.message) + '\n');
    const answer = 'reply ' + profile + ' context ' + previous + ' model ' + arg('--model') +
      (message.message.includes('PROJECT_CWD') ? ' cwd ' + process.cwd() : '');
    active = answer;
    emit({ type: 'response', id: message.id, command: 'prompt', success: true });
    emit({ type: 'agent_start' });
    if (message.message.includes('WAIT_APPROVAL')) {
      emit({ type: 'extension_ui_request', id: 'approve-local', method: 'confirm', title: '试验审批',
        message: process.env.CORTEX_RUN_APPROVAL_MODE || 'workbench' });
    } else if (message.message.includes('WAIT_FOR_RELEASE')) {
      timer = setInterval(() => {
        if (!fs.existsSync(path.join(root, 'release-' + session))) return;
        clearInterval(timer);
        if (message.message.includes('CHECK_APPROVAL_MODE')) void checkApproval(answer);
        else settle(answer);
      }, 15);
    } else if (message.message.includes('CHECK_APPROVAL_MODE')) {
      void checkApproval(answer);
    } else {
      settle(answer);
    }
  } else if (message.type === 'get_state') {
    emit({ type: 'response', id: message.id, command: 'get_state', success: true, data: { sessionFile: file } });
  } else if (message.type === 'steer') {
    steeringText = message.message;
    emit({ type: 'response', id: message.id, command: 'steer', success: true, data: { disposition: 'queued' } });
  } else if (message.type === 'extension_ui_response') {
    if (message.id === 'approve-local') settle((message.confirmed ? 'approved ' : 'denied ') + active);
    if (message.id === 'approval-mode-probe') {
      answerApproval?.(Boolean(message.confirmed));
      answerApproval = undefined;
    }
  } else if (message.type === 'abort') {
    settle('');
  }
});
`;

test('Bot DMs retain their own history, queue and control across the real Core', { timeout: 25000 }, async () => {
  const fixture = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cortex-bot-direct-')));
  const engine = path.join(fixture, 'fake-engine.mjs');
  await fs.writeFile(engine, fakeEngine);
  const listener = net.createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise((done) => listener.close(done));
  const base = 'http://127.0.0.1:' + port;
  registerTestCore(base, fixture);
  const sockets = new Set();
  let child;
  let output = '';

  async function poll(read, label) {
    for (let n = 0; n < 350; n++) {
      const result = await read();
      if (result) return result;
      await delay(20);
    }
    assert.fail('Timed out: ' + label + '\n' + output.slice(-5000));
  }

  async function api(endpoint, method = 'GET', data, expectedStatus = 200) {
    const res = await testCoreFetch(base + endpoint, {
      method,
      ...(data && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }),
    });
    const json = await res.json();
    assert.equal(res.status, expectedStatus, JSON.stringify(json));
    return json;
  }

  async function start() {
    child = spawn(node, [core], {
      cwd: fixture,
      env: {
        PATH: process.env.PATH, HOME: fixture, CORTEX_WORKSPACE: fixture,
        CORTEX_DIRECT_TEST_ROOT: fixture, CORTEX_PORT: String(port),
        CORTEX_ENGINE_ENTRY: engine, CORTEX_NODE_BIN: node, CORTEX_KANBAN_AUTOSTART: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (buf) => { output += buf; });
    await poll(async () => {
      try { return (await fetch(base + '/health')).ok; } catch { return false; }
    }, 'Core startup');
  }

  async function stop() {
    for (const socket of sockets) socket.close();
    if (!child || child.exitCode !== null) return;
    const exit = once(child, 'exit');
    child.kill();
    await exit;
  }

  async function conversation(bot) {
    const events = [];
    const socketUrl = base.replace('http:', 'ws:') + '/agent' + (bot ? '?bot=' + bot : '');
    const socket = new WebSocket(socketUrl, testCoreWsOptions(socketUrl));
    sockets.add(socket);
    socket.addEventListener('message', (message) => events.push(JSON.parse(message.data)));
    socket.addEventListener('close', () => sockets.delete(socket), { once: true });
    const wait = (kind, id) => poll(
      () => events.find((event) => event.type === kind && (id == null || event.runId === id)),
      kind + ' for ' + (id || bot || 'workbench')
    );
    const send = (item) => socket.send(JSON.stringify(item));
    const hello = await wait('session_init');
    if (bot) assert.deepEqual(hello.botChat, { botId: bot, sessionId: 'bot-' + bot, title: 'Bot Chat' });
    function prompt(id, text, profile = bot, sessionId = bot ? 'bot-' + bot : id, approvalMode) {
      send({
        type: 'prompt', runId: id, sessionId, profile, prompt: text, windowId: 'test-workbench', approvalMode,
        ...(bot ? {} : { model: { provider: 'fixture', modelId: 'first' } }),
      });
    }
    return { events, socket, send, wait, prompt };
  }

  try {
    await start();
    await api('/api/profiles', 'POST', { id: 'research', model: 'chosen' });
    await api('/api/profiles', 'POST', { id: 'other' });
    for (const id of ['default', 'research', 'other']) {
      const profile = (await api('/api/profiles/' + id)).profile;
      await fs.writeFile(path.join(profile.agentDir, 'models.json'), JSON.stringify({
        providers: { fixture: { baseUrl: 'http://localhost:1', models: [{ id: 'first' }, { id: 'chosen' }] } },
      }));
    }

    const legacy = { id: 'bot-research', title: 'Bot Chat', lastUpdatedAt: 1, messages: [
      { id: 'old', role: 'user', content: 'Earlier Bot chat', timestamp: '12:00' },
    ] };
    const defaultWork = { id: 'work-default', title: 'Work', lastUpdatedAt: 1, messages: [] };
    const researchProfile = (await api('/api/profiles/research')).profile;
    await fs.writeFile(path.join(researchProfile.stateDir, 'conversations.json'), JSON.stringify({
      sessions: [legacy], activeSessionId: legacy.id,
    }));
    assert.deepEqual((await api('/api/bots')).bots.map(({ id }) => id), ['default', 'research']);
    await api('/api/bots', 'POST', { id: 'other', source: { kind: 'profile', profileId: 'other' } });
    await api('/api/bots', 'POST', { id: 'research-review', source: { kind: 'profile', profileId: 'research' } });
    await api('/api/conversations', 'PUT', {
      profile: 'default', sessions: [defaultWork], activeSessionId: defaultWork.id,
    });
    assert.deepEqual((await api('/api/bots/research/chat')).messages, legacy.messages);
    assert.deepEqual((await api('/api/bots/other/chat')).messages, []);
    const oldEngineSession = path.join(researchProfile.sessionDir, 'legacy-bot.jsonl');
    const oldScratch = path.join(fixture, '.cortex', 'work', 'bot-research');
    await fs.writeFile(oldEngineSession, JSON.stringify('Earlier engine context') + '\n');
    await fs.writeFile(path.join(researchProfile.stateDir, 'session-map.json'), JSON.stringify({
      [`bot-research::${oldScratch}::standalone`]: oldEngineSession,
    }));

    const work = await conversation();
    work.prompt('work-default', 'WAIT_FOR_RELEASE', 'default');
    await work.wait('step_start', 'work-default');
    const research = await conversation('research');
    research.prompt('research-first', 'Hello research');
    const result = await research.wait('done', 'research-first');
    assert.match(result.entry.content, /reply research context 1 model chosen/);
    research.socket.close();
    assert.equal(work.events.some(({ type }) => type === 'done'), false);
    const reviewer = await conversation('research-review');
    reviewer.prompt('research-review', 'Independent Bot with same Profile');
    assert.match((await reviewer.wait('done', 'research-review')).entry.content, /reply research context 0/);
    reviewer.socket.close();
    assert.equal((await api('/api/conversations?profile=research')).sessions.some(({ id }) => id.startsWith('bot-')), false);
    const defaultBot = await conversation('default');
    defaultBot.prompt('default-bot', 'Hello default');
    await defaultBot.wait('queued', 'default-bot');
    await fs.writeFile(path.join(fixture, 'release-work-default'), '');
    await work.wait('done', 'work-default');
    await defaultBot.wait('done', 'default-bot');
    defaultBot.socket.close();
    assert.equal((await api('/api/conversations')).activeSessionId, defaultWork.id);

    const namedWork = await conversation();
    namedWork.prompt('work-named', 'WAIT_FOR_RELEASE', 'research');
    await namedWork.wait('step_start', 'work-named');
    const cancelled = await conversation('research');
    cancelled.prompt('queued-cancel', 'Discard this queued message');
    await cancelled.wait('queued', 'queued-cancel');
    cancelled.send({ type: 'abort', runId: 'another-run' });
    await delay(50);
    assert.equal(cancelled.events.some(({ type }) => type === 'stopped'), false);
    cancelled.send({ type: 'abort', runId: 'queued-cancel' });
    await cancelled.wait('stopped', 'queued-cancel');
    cancelled.socket.close();

    const queued = await conversation('research');
    queued.prompt('research-second', 'WAIT_APPROVAL');
    await queued.wait('queued', 'research-second');
    assert.equal(queued.events.some(({ type }) => type === 'bot_turn_started'), false);
    await fs.writeFile(path.join(fixture, 'release-work-named'), '');
    await namedWork.wait('done', 'work-named');
    const approval = await queued.wait('approval_request', 'research-second');
    assert.equal(approval.message, 'ask');
    assert.equal(namedWork.events.some(({ type }) => type === 'approval_request'), false);
    queued.send({ type: 'approval_response', runId: 'work-named', id: approval.approvalId, confirmed: true });
    await delay(50);
    assert.equal(queued.events.some(({ type }) => type === 'done'), false);
    queued.send({ type: 'approval_response', runId: 'research-second', id: approval.approvalId, confirmed: true });
    const second = await queued.wait('done', 'research-second');
    assert.match(second.entry.content, /approved reply research context 2 model chosen/);
    queued.socket.close();

    const waiting = await conversation('other');
    waiting.prompt('other-stop', 'WAIT_FOR_RELEASE');
    await waiting.wait('bot_turn_started', 'other-stop');
    waiting.send({ type: 'abort', runId: 'other-stop' });
    await waiting.wait('stopped', 'other-stop');
    waiting.socket.close();

    const mismatched = await conversation('other');
    mismatched.prompt('wrong-profile', 'Wrong route', 'research');
    await mismatched.wait('error', 'wrong-profile');
    mismatched.socket.close();

    await api('/api/conversations', 'PUT', {
      profile: 'research', sessions: [{ ...legacy, lastUpdatedAt: Date.now() + 10000 }],
    });
    const history = (await api('/api/bots/research/chat')).messages;
    assert.deepEqual(history.map(({ id }) => id), [
      'old', 'research-first:user', 'research-first:assistant', 'research-second:user', 'research-second:assistant',
    ]);
    assert.deepEqual((await api('/api/bots/other/chat')).messages.map(({ id }) => id), ['other-stop:user']);
    await stop();
    await start();
    assert.deepEqual((await api('/api/bots/research/chat')).messages, history);
    const afterRestart = await conversation('research');
    afterRestart.prompt('research-third', 'Still here');
    assert.match((await afterRestart.wait('done', 'research-third')).entry.content, /context 3/);
    afterRestart.socket.close();

    // An older desktop install could remove a Profile and leave its Bot behind.
    const savedProfile = path.join(fixture, 'saved-research');
    const botRoute = '/api/bot-manager/bots/research';
    const latestHistory = (await api(botRoute + '/chat')).messages;
    await fs.rename(researchProfile.home, savedProfile);
    assert.equal((await api(botRoute)).bot.ready, false);
    assert.deepEqual(await api(botRoute + '/chat', 'GET', undefined, 404), {
      error: '关联的 Profile 已不存在。',
      code: 'PROFILE_NOT_FOUND',
    });
    assert.equal((await api(botRoute, 'DELETE', { confirm: 'other' }, 400)).code, 'CONFIRMATION_REQUIRED');
    assert.equal((await api(botRoute)).bot.archived, false);
    assert.equal((await api(botRoute, 'DELETE', { confirm: 'research' })).ok, true);
    assert.equal((await api(botRoute)).bot.archived, true);

    await fs.rename(savedProfile, researchProfile.home);
    assert.equal((await api(botRoute)).bot.ready, false);
    assert.equal((await api(botRoute, 'PATCH', { archived: false })).bot.ready, true);
    assert.deepEqual((await api(botRoute + '/chat')).messages, latestHistory);

    const project = path.join(fixture, 'A project with spaces');
    await fs.mkdir(project);
    const reviewRoute = '/api/bot-manager/bots/research-review';
    await api(reviewRoute, 'PATCH', { workspacePath: 'relative' }, 400);
    await api(reviewRoute, 'PATCH', { workspacePath: engine }, 400);
    const binding = await api(reviewRoute, 'PATCH', { workspacePath: project });
    assert.equal(binding.bot.workspacePath, await fs.realpath(project));
    const submitToProject = async (id, workspace, type) => {
      const chat = await conversation('research-review');
      chat.send({ type: 'prompt', profile: 'research-review', sessionId: 'bot-research-review', runId: id,
        prompt: 'PROJECT_CWD', expectedWorkspacePath: workspace });
      const event = await chat.wait(type, id);
      chat.socket.close();
      return event;
    };
    const stale = await submitToProject('stale-project', null, 'error');
    assert.match(stale.message, /项目已更改/);
    const current = await submitToProject('bound-project', binding.bot.workspacePath, 'done');
    assert.ok(current.entry.content.endsWith('cwd ' + binding.bot.workspacePath));
    await fs.rmdir(project);
    assert.match((await submitToProject('removed-project', binding.bot.workspacePath, 'error')).message, /项目文件夹不可用/);
    assert.equal((await api(reviewRoute, 'PATCH', { workspacePath: null })).bot.workspacePath, undefined);

    const full = await conversation();
    const ask = await conversation();
    full.prompt('full-first', 'WAIT_FOR_RELEASE CHECK_APPROVAL_MODE', 'default', 'permission-full', 'full');
    await full.wait('step_start', 'full-first');
    ask.prompt('ask-first', 'CHECK_APPROVAL_MODE', 'default', 'permission-ask', 'ask');
    const asked = await ask.wait('approval_request', 'ask-first');

    await fs.writeFile(path.join(fixture, 'release-permission-full'), '');
    const fullOutcome = await poll(() => full.events.find(({ type, runId }) =>
      runId === 'full-first' && ['approval_request', 'done', 'error'].includes(type)
    ), 'full-access result');
    assert.equal(fullOutcome.type, 'done', 'another session cannot make full access ask for a read');
    ask.send({ type: 'approval_response', id: asked.approvalId, confirmed: true });
    await ask.wait('done', 'ask-first');

    full.prompt('full-switch-to-ask', 'CHECK_APPROVAL_MODE', 'default', 'permission-full', 'ask');
    const switched = await full.wait('approval_request', 'full-switch-to-ask');
    full.send({ type: 'approval_response', id: switched.approvalId, confirmed: true });
    await full.wait('done', 'full-switch-to-ask');
    assert.ok(full.events.some(({ type, text }) => type === 'text_delta' && text?.includes('context 1')),
      'permission changes retain the current engine session history');

    const priority = await conversation();
    priority.prompt('steering-active', 'WAIT_FOR_RELEASE', 'default', 'steering-fixture');
    await priority.wait('step_start', 'steering-active');
    const sendSteer = (id, runId, message) => priority.send({ type: 'rpc', id, command: 'steer', params: { runId, message } });
    const steerResponse = (id) => poll(() => priority.events.find(({ type, rpcId }) =>
      type === 'rpc_response' && rpcId === id
    ), id);
    sendSteer('steer-stale', 'earlier-run', '忽略这条旧请求');
    assert.equal((await steerResponse('steer-stale')).success, false);
    sendSteer('steer-command', 'steering-active', '/plan');
    assert.equal((await steerResponse('steer-command')).success, false);
    sendSteer('steer-live', 'steering-active', '补充这条普通消息');
    assert.deepEqual((await steerResponse('steer-live')).data, { disposition: 'queued' });
    assert.equal(priority.events.some(({ type }) => type === 'done'), false);
    await fs.writeFile(path.join(fixture, 'release-steering-fixture'), '');
    await priority.wait('done', 'steering-active');
    assert.ok(priority.events.some(({ type, text }) => type === 'text_delta' && text.includes('received: 补充这条普通消息')));
    sendSteer('steer-idle', 'steering-active', '已经结束');
    assert.equal((await steerResponse('steer-idle')).success, false);
  } finally {
    await stop();
    await fs.rm(fixture, { recursive: true, force: true });
  }
});
