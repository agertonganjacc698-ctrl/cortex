import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createExternalAgentManager } from '../server/external-agents.mjs';
import { fixtureExternalSandbox } from './test-support/f03-external-sandbox.mjs';

// A tiny local ACP agent. It never talks to a real model: behavior for each
// prompt is read from a fixture JSON file, and every method it sees is logged
// so tests can assert exactly which protocol calls happened.
const MOCK_SOURCE = String.raw`
import fs from 'node:fs';

const statePath = process.argv[2];
const logPath = process.argv[3];

function log(line) {
  try { fs.appendFileSync(logPath, line + '\n'); } catch {}
}

function readBehavior() {
  try { return JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { return {}; }
}

function send(message) { process.stdout.write(JSON.stringify(message) + '\n'); }
function reply(id, result) { send({ jsonrpc: '2.0', id, result }); }
function errorReply(id, message) { send({ jsonrpc: '2.0', id, error: { code: -32603, message } }); }

let buffer = '';
let promptIndex = 0;
let pendingPromptId = null;
let promptTimer = null;
let permissionContinuation = null;

log('env:' + Object.keys(process.env).sort().join(','));

process.on('SIGTERM', () => { log('exit'); process.exit(0); });
process.on('SIGINT', () => { log('exit'); process.exit(0); });

function finishPrompt(behavior, id) {
  for (const update of behavior.updates || []) {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'mock-session', update } });
  }
  if (behavior.toolError) {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'mock-session', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'failed', title: 'mock tool failed' } } });
  }
  if (behavior.never) return;
  promptTimer = setTimeout(() => {
    if (pendingPromptId !== id) return;
    pendingPromptId = null;
    if (behavior.omitStopReason) reply(id, {});
    else reply(id, { stopReason: behavior.stopReason || 'end_turn' });
  }, behavior.delayMs || 0);
}

function handlePrompt(message) {
  const state = readBehavior();
  const behavior = Array.isArray(state.prompts) ? (state.prompts[promptIndex++] || {}) : state;
  log('prompt:' + (behavior.stopReason || 'end_turn'));
  pendingPromptId = message.id;
  if (behavior.permission) {
    send({ jsonrpc: '2.0', id: 100, method: 'session/request_permission', params: { sessionId: 'mock-session', toolCall: { toolCallId: 'tool-1', title: 'needs permission' }, options: [] } });
    permissionContinuation = () => finishPrompt(behavior, message.id);
    return;
  }
  finishPrompt(behavior, message.id);
}

function handle(message) {
  if (typeof message.method === 'string') {
    log('method:' + message.method);
    if (message.id !== undefined && message.id !== null) {
      if (message.method === 'initialize') return reply(message.id, { protocolVersion: 1, agentCapabilities: {} });
      if (message.method === 'session/new') return reply(message.id, { sessionId: 'mock-session' });
      if (message.method === 'session/prompt') return handlePrompt(message);
      if (message.method === 'shutdown') { reply(message.id, {}); log('exit'); process.exit(0); }
      return errorReply(message.id, 'unsupported method');
    }
    if (message.method === 'session/cancel') {
      log('cancelled:' + pendingPromptId);
      if (pendingPromptId !== null) {
        clearTimeout(promptTimer);
        const id = pendingPromptId;
        pendingPromptId = null;
        reply(id, { stopReason: 'cancelled' });
      }
    }
    return;
  }
  if (message.id === 100) {
    log('permission:' + JSON.stringify(message.result || message.error || null));
    if (permissionContinuation) {
      const continuation = permissionContinuation;
      permissionContinuation = null;
      continuation();
    }
  }
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  const lines = buffer.split('\n');
  buffer = lines.pop() || '';
  for (const line of lines) {
    if (!line.trim()) continue;
    try { handle(JSON.parse(line)); } catch (error) { log('error:' + error.message); }
  }
});
process.stdin.on('end', () => process.exit(0));
`;

function writeJson(file, value, mode = 0o600) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode });
  if (process.platform !== 'win32') fs.chmodSync(file, mode);
}

function makeFixture(t, document) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-acp-test-'));
  const configFile = path.join(dir, 'external-agents.json');
  if (document !== undefined) writeJson(configFile, document);
  const mockPath = path.join(dir, 'mock-acp-agent.mjs');
  fs.writeFileSync(mockPath, MOCK_SOURCE, { mode: 0o600 });
  const sandbox = fixtureExternalSandbox([mockPath]);
  fixtureScratch.set(dir, sandbox.scratch);
  const manager = createExternalAgentManager({ configFile, createSandbox: sandbox.createSandbox });
  t.after(() => {
    try { manager.close(); } catch {}
    sandbox.cleanup();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return { dir, configFile, mockPath, manager };
}

const fixtureScratch = new Map();
function statePath(dir) { return path.join(fixtureScratch.get(dir) || dir, 'state.json'); }
function logPath(dir) { return path.join(fixtureScratch.get(dir) || dir, 'mock.log'); }

function writeState(dir, behavior) {
  writeJson(statePath(dir), behavior);
}

function readLog(dir) {
  try { return fs.readFileSync(logPath(dir), 'utf8'); } catch { return ''; }
}

function mockRecord(dir, mockPath, extra = {}) {
  return {
    id: 'mock',
    name: 'Mock Agent',
    transport: 'acp',
    command: process.execPath,
    args: [mockPath, statePath(dir), logPath(dir)],
    ...extra,
  };
}

function contextFor(dir, sessionId = 'session-a') {
  return { profileId: 'profile-a', sessionId, cwd: dir };
}

function textUpdate(text) {
  return { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } };
}

async function waitFor(predicate, label, timeout = 3000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error('Timed out waiting for ' + label);
    await delay(20);
  }
}

async function startAndWaitRunning(manager, context, dir, mockPath) {
  const started = manager.start(context, { agentId: 'mock', prompt: 'work' });
  await waitFor(() => {
    const run = manager.status(context).runs.find((item) => item.id === started.id);
    return run?.status === 'running';
  }, 'run to start');
  return started;
}

test('connections, saveConnection and removeConnection preserve legacy records and write 0600 atomically', (t) => {
  const legacy = { id: 'legacy', name: 'Legacy', command: process.execPath };
  const { dir, configFile, mockPath, manager } = makeFixture(t, { agents: [legacy] });

  assert.deepEqual(manager.connections(), [
    { id: 'legacy', name: 'Legacy', transport: 'acp', command: process.execPath, args: [] },
  ]);

  const saved = manager.saveConnection(mockRecord(dir, mockPath));
  assert.deepEqual(saved, mockRecord(dir, mockPath));
  assert.equal(fs.statSync(configFile).mode & 0o777, 0o600);

  let document = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  assert.equal(document.agents.length, 2);
  // The legacy record is not rewritten: missing transport/args stay absent.
  assert.deepEqual(document.agents[0], legacy);

  const updated = manager.saveConnection({ ...mockRecord(dir, mockPath), name: 'Renamed' });
  assert.equal(updated.name, 'Renamed');
  assert.equal(manager.connections().find((item) => item.id === 'mock').name, 'Renamed');
  assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).agents.length, 2);

  assert.equal(manager.removeConnection('legacy'), true);
  assert.equal(manager.removeConnection('legacy'), false);
  assert.deepEqual(manager.connections().map((item) => item.id), ['mock']);

  document = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  assert.equal(document.agents.length, 1);
  assert.equal(document.agents[0].id, 'mock');
  assert.equal(fs.statSync(configFile).mode & 0o777, 0o600);
  assert.equal(fs.readdirSync(dir).filter((name) => name.includes('.tmp-')).length, 0);
});

test('saveConnection rejects unsupported transports, unsafe executables and invalid argv', (t) => {
  const { dir, mockPath, manager } = makeFixture(t, { agents: [] });
  const base = mockRecord(dir, mockPath);

  assert.throws(() => manager.saveConnection({ ...base, transport: 'websocket' }), /不支持的 Agent 传输/);
  assert.throws(() => manager.saveConnection({ ...base, command: 'node' }), /绝对可执行路径/);
  assert.throws(() => manager.saveConnection({ ...base, command: path.join(dir, 'missing-bin') }), /不存在/);
  assert.throws(() => manager.saveConnection({ ...base, command: dir }), /可执行文件无效/);
  if (process.platform !== 'win32') {
    const plain = path.join(dir, 'plain-file');
    fs.writeFileSync(plain, '#!/bin/sh\n', { mode: 0o600 });
    assert.throws(() => manager.saveConnection({ ...base, command: plain }), /不可执行/);
  }
  assert.throws(() => manager.saveConnection({ ...base, args: '--flag' }), /参数/);
  assert.throws(() => manager.saveConnection({ ...base, args: ['ok', 42] }), /参数/);
  assert.throws(() => manager.saveConnection({ ...base, args: ['x'.repeat(2049)] }), /参数/);
  assert.throws(() => manager.saveConnection({ ...base, id: 'Not Valid' }), /ID/);
  assert.deepEqual(manager.connections(), []);
});

test('config reads reject duplicate ids', (t) => {
  const { manager } = makeFixture(t, {
    agents: [
      { id: 'same', name: 'One', command: process.execPath },
      { id: 'same', name: 'Two', command: process.execPath },
    ],
  });
  assert.throws(() => manager.connections(), /重复 ID/);
});

test('saveConnection creates a missing config with private permissions', (t) => {
  const { dir, configFile, mockPath, manager } = makeFixture(t);
  assert.deepEqual(manager.connections(), []);
  manager.saveConnection(mockRecord(dir, mockPath));
  assert.equal(fs.statSync(configFile).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).agents.length, 1);
});

test('legacy and unsupported records survive add and remove of another connection', (t) => {
  const unsupported = {
    id: 'future', name: 'Future', transport: 'future-transport',
    command: process.execPath, args: [],
  };
  const { dir, configFile, mockPath, manager } = makeFixture(t, { agents: [unsupported] });
  assert.deepEqual(manager.connections().map((item) => item.id), ['future']);

  manager.saveConnection(mockRecord(dir, mockPath));
  assert.equal(manager.removeConnection('mock'), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(configFile, 'utf8')).agents, [unsupported]);
});

test('config refuses symlinked, unsafe and non-regular files', { skip: process.platform === 'win32' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-acp-unsafe-'));
  const managers = [];
  t.after(() => {
    for (const manager of managers) {
      try { manager.close(); } catch {}
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const realFile = path.join(dir, 'real.json');
  writeJson(realFile, { agents: [] });
  const linkFile = path.join(dir, 'symlinked.json');
  fs.symlinkSync(realFile, linkFile);
  const linkManager = createExternalAgentManager({ configFile: linkFile });
  managers.push(linkManager);
  const record = { id: 'mock', name: 'Mock', transport: 'acp', command: process.execPath, args: [] };
  assert.throws(() => linkManager.connections(), /符号链接/);
  assert.throws(() => linkManager.saveConnection(record), /符号链接/);
  assert.deepEqual(JSON.parse(fs.readFileSync(realFile, 'utf8')), { agents: [] });

  const unsafeFile = path.join(dir, 'unsafe.json');
  writeJson(unsafeFile, { agents: [] });
  fs.chmodSync(unsafeFile, 0o666);
  const unsafeManager = createExternalAgentManager({ configFile: unsafeFile });
  managers.push(unsafeManager);
  assert.throws(() => unsafeManager.connections(), /仅由当前用户可写/);
  assert.throws(() => unsafeManager.saveConnection(record), /仅由当前用户可写/);

  const directoryConfig = path.join(dir, 'config-dir');
  fs.mkdirSync(directoryConfig);
  const directoryManager = createExternalAgentManager({ configFile: directoryConfig });
  managers.push(directoryManager);
  assert.throws(() => directoryManager.connections(), /普通文件/);
});

const sandboxTest = (name, fn) => test(name, { skip: process.platform !== 'darwin' }, fn);

test('unsupported platforms reject external execution without a sandbox', { skip: process.platform === 'darwin' }, async (t) => {
  const { dir, mockPath, manager } = makeFixture(t, { agents: [] });
  manager.saveConnection(mockRecord(dir, mockPath));
  const context = contextFor(dir);
  const started = manager.start(context, { agentId: 'mock', prompt: 'synthetic' });
  const result = await manager.result(context, started.id);
  assert.equal(result.status, 'failed');
  assert.match(result.error, /macOS/);
});

sandboxTest('testConnection performs only ACP initialize, shuts the child down and leaks no env', async (t) => {
  const { dir, mockPath, manager } = makeFixture(t, { agents: [] });
  writeState(dir, {});
  manager.saveConnection(mockRecord(dir, mockPath));

  process.env.CORTEX_TEST_SECRET = 'must-not-leak';
  process.env.DEEPSEEK_API_KEY = 'must-not-leak';
  t.after(() => {
    delete process.env.CORTEX_TEST_SECRET;
    delete process.env.DEEPSEEK_API_KEY;
  });

  const outcome = await manager.testConnection('mock', dir);
  assert.deepEqual(outcome, { ok: true, protocolVersion: 1 });

  await waitFor(() => readLog(dir).includes('exit'), 'mock child shutdown');
  const log = readLog(dir);
  assert.match(log, /method:initialize/);
  assert.doesNotMatch(log, /method:session\/new/);
  assert.doesNotMatch(log, /method:session\/prompt/);
  assert.doesNotMatch(log, /CORTEX_TEST_SECRET/);
  assert.doesNotMatch(log, /DEEPSEEK_API_KEY/);
  assert.match(log, /env:.*\bPATH\b/);

  await assert.rejects(manager.testConnection('missing', dir), /请选择已登记/);
  await assert.rejects(manager.testConnection('mock', 'relative'), /绝对路径/);
  await assert.rejects(manager.testConnection('mock', path.join(dir, 'missing-cwd')), /不存在/);
});

sandboxTest('start and result report an accepted end_turn turn with bounded updates', async (t) => {
  const { dir, mockPath, manager } = makeFixture(t, { agents: [] });
  manager.saveConnection(mockRecord(dir, mockPath));
  writeState(dir, { delayMs: 40, updates: [textUpdate('hello from mock')] });
  const context = contextFor(dir);

  const started = manager.start(context, { agentId: 'mock', prompt: 'do work' });
  assert.equal(started.status, 'connecting');

  const updates = [];
  const final = await manager.result(context, started.id, { onUpdate: (value) => updates.push(value) });
  assert.equal(final.status, 'completed');
  assert.equal(final.stopReason, 'end_turn');
  assert.match(final.output, /hello from mock/);
  assert.ok(updates.length >= 2);
  assert.equal(updates.at(-1).status, 'completed');

  const terminalUpdates = [];
  const again = await manager.result(context, started.id, { onUpdate: (value) => terminalUpdates.push(value) });
  assert.equal(again.status, 'completed');
  assert.equal(terminalUpdates.length, 1);
});

sandboxTest('result never accepts max_tokens, turn limits, refusals, unknown stops or cancellation', async (t) => {
  const { dir, mockPath, manager } = makeFixture(t, { agents: [] });
  manager.saveConnection(mockRecord(dir, mockPath));
  const context = contextFor(dir);

  const cases = [
    ['max_tokens', 'failed'],
    ['max_turn_requests', 'failed'],
    ['refusal', 'failed'],
    ['something_new', 'failed'],
    ['cancelled', 'cancelled'],
  ];
  for (const [stopReason, expected] of cases) {
    writeState(dir, { stopReason });
    const run = manager.start(context, { agentId: 'mock', prompt: 'x' });
    const final = await manager.result(context, run.id);
    assert.notEqual(final.status, 'completed', stopReason);
    assert.equal(final.status, expected, stopReason);
    assert.equal(final.stopReason, stopReason);
  }

  writeState(dir, { omitStopReason: true });
  const missing = await manager.result(context, manager.start(context, { agentId: 'mock', prompt: 'x' }).id);
  assert.equal(missing.status, 'failed');
  assert.match(missing.error, /结束原因/);

  writeState(dir, { stopReason: 'end_turn', toolError: true });
  const toolFailure = await manager.result(context, manager.start(context, { agentId: 'mock', prompt: 'x' }).id);
  assert.equal(toolFailure.status, 'failed');
  assert.match(toolFailure.error, /工具执行失败/);

  writeState(dir, {
    stopReason: 'end_turn',
    permission: true,
    updates: [textUpdate('continued after denial')],
  });
  const denied = await manager.result(context, manager.start(context, { agentId: 'mock', prompt: 'x' }).id);
  assert.equal(denied.status, 'completed');
  assert.match(denied.output, /权限请求未获授权/);
  assert.match(readLog(dir), /permission:.*cancelled/);
});

sandboxTest('followup keeps the ACP session and result observes each turn', async (t) => {
  const { dir, mockPath, manager } = makeFixture(t, { agents: [] });
  manager.saveConnection(mockRecord(dir, mockPath));
  writeState(dir, {
    prompts: [
      { stopReason: 'end_turn', updates: [textUpdate('first answer')] },
      { stopReason: 'end_turn', updates: [textUpdate('second answer')] },
    ],
  });
  const context = contextFor(dir);

  const started = manager.start(context, { agentId: 'mock', prompt: 'first' });
  const first = await manager.result(context, started.id);
  assert.equal(first.status, 'completed');
  assert.match(first.output, /first answer/);

  manager.followup(context, started.id, { prompt: 'second' });
  const second = await manager.result(context, started.id);
  assert.equal(second.status, 'completed');
  assert.match(second.output, /first answer/);
  assert.match(second.output, /second answer/);
  assert.equal(logTextCount(readLog(dir), 'method:session/new'), 1);
});

function logTextCount(log, needle) {
  return log.split(needle).length - 1;
}

sandboxTest('cancel resolves a waiting result as cancelled', async (t) => {
  const { dir, mockPath, manager } = makeFixture(t, { agents: [] });
  manager.saveConnection(mockRecord(dir, mockPath));
  writeState(dir, { never: true });
  const context = contextFor(dir);

  const started = await startAndWaitRunning(manager, context, dir, mockPath);
  const waiting = manager.result(context, started.id);
  manager.cancel(context, started.id);
  const final = await waiting;
  assert.equal(final.status, 'cancelled');
  assert.match(readLog(dir), /cancelled:/);
});

sandboxTest('result cancels the run and rejects on abort', async (t) => {
  const { dir, mockPath, manager } = makeFixture(t, { agents: [] });
  manager.saveConnection(mockRecord(dir, mockPath));
  writeState(dir, { never: true });
  const context = contextFor(dir);

  const started = await startAndWaitRunning(manager, context, dir, mockPath);
  const controller = new AbortController();
  const waiting = manager.result(context, started.id, { signal: controller.signal });
  controller.abort();
  await assert.rejects(waiting, (error) => error.name === 'AbortError' && error.code === 'ABORT_ERR');

  await waitFor(() => {
    const run = manager.status(context).runs.find((item) => item.id === started.id);
    return run && !['connecting', 'running', 'stopping'].includes(run.status);
  }, 'run to become terminal');
  assert.equal(manager.status(context).runs.find((item) => item.id === started.id).status, 'cancelled');
});

sandboxTest('result times out and cancels the run', async (t) => {
  const { dir, mockPath, manager } = makeFixture(t, { agents: [] });
  manager.saveConnection(mockRecord(dir, mockPath));
  writeState(dir, { never: true });
  const context = contextFor(dir);

  const started = await startAndWaitRunning(manager, context, dir, mockPath);
  await assert.rejects(
    manager.result(context, started.id, { timeoutMs: 120 }),
    (error) => error.code === 'RESULT_TIMEOUT',
  );
  await waitFor(() => {
    const run = manager.status(context).runs.find((item) => item.id === started.id);
    return run && !['connecting', 'running', 'stopping'].includes(run.status);
  }, 'run to become terminal');
  assert.equal(manager.status(context).runs.find((item) => item.id === started.id).status, 'cancelled');
});

sandboxTest('manager.close settles pending result waiters and rejects new work', async (t) => {
  const { dir, mockPath, manager } = makeFixture(t, { agents: [] });
  manager.saveConnection(mockRecord(dir, mockPath));
  writeState(dir, { never: true });
  const context = contextFor(dir);

  const started = await startAndWaitRunning(manager, context, dir, mockPath);
  const waiting = manager.result(context, started.id);
  const settled = assert.rejects(waiting, (error) => error.code === 'MANAGER_CLOSED');
  manager.close();
  await settled;

  assert.throws(() => manager.start(context, { agentId: 'mock', prompt: 'x' }), /已关闭/);
  await assert.rejects(manager.result(context, started.id), /已关闭/);
});

sandboxTest('result, cancel, followup and status enforce the existing scope', async (t) => {
  const { dir, mockPath, manager } = makeFixture(t, { agents: [] });
  manager.saveConnection(mockRecord(dir, mockPath));
  writeState(dir, { never: true });
  const contextA = contextFor(dir, 'session-a');
  const contextB = contextFor(dir, 'session-b');

  const started = await startAndWaitRunning(manager, contextA, dir, mockPath);
  assert.equal(manager.status(contextB).runs.length, 0);
  await assert.rejects(manager.result(contextB, started.id), (error) => error.status === 404);
  assert.throws(() => manager.cancel(contextB, started.id), (error) => error.status === 404);
  assert.throws(() => manager.followup(contextB, started.id, { prompt: 'x' }), (error) => error.status === 404);

  manager.cancel(contextA, started.id);
  await manager.result(contextA, started.id).catch(() => {});
});
