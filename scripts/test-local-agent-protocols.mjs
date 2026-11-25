import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createExternalAgentManager, detectLocalAgentCommands } from '../server/external-agents.mjs';
import { fixtureExternalSandbox } from './test-support/f03-external-sandbox.mjs';

// A fake Codex app-server. It speaks the same newline-delimited JSON-RPC as
// the real CLI and logs argv, cwd and env so tests can assert the policy that
// was actually applied before any model call.
const CODEX_FAKE_SOURCE = String.raw`
import fs from 'node:fs';

const logPath = process.argv[2];
const statePath = process.argv[3];
function log(line) { try { fs.appendFileSync(logPath, line + '\n'); } catch {} }
function state() { try { return JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { return {}; } }
function send(message) { try { process.stdout.write(JSON.stringify(message) + '\n'); } catch {} }
function reply(id, result) { send({ jsonrpc: '2.0', id, result }); }
function errorReply(id, message) { send({ jsonrpc: '2.0', id, error: { code: -32603, message } }); }

log('argv:' + JSON.stringify(process.argv.slice(2)));
log('cwd:' + process.cwd());
log('pid:' + process.pid);
log('env:' + Object.keys(process.env).sort().join(','));
process.on('SIGTERM', () => { log('exit'); process.exit(0); });
process.on('SIGINT', () => { log('exit'); process.exit(0); });

let buffer = '';
let promptIndex = 0;
let threadId = 'thread';
let activeTurn = '';
let pendingPermission = null;
let keepAlive = null;

function behaviorFor(index) {
  const value = state();
  if (Array.isArray(value.prompts)) return value.prompts[index] || {};
  return value;
}

function completeTurn(turnId, behavior) {
  if (behavior.never) {
    keepAlive = setInterval(() => {}, 1000);
    return;
  }
  const finish = () => {
    const turn = { id: turnId, status: behavior.status || 'completed' };
    if (behavior.error) turn.error = { message: behavior.error };
    setTimeout(() => {
      if (activeTurn !== turnId) return;
      activeTurn = '';
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn } });
    }, behavior.delayMs || 5);
  };
  if (behavior.permission) {
    send({
      jsonrpc: '2.0', id: 900, method: 'item/commandExecution/requestApproval',
      params: { threadId, turnId, itemId: 'item-approval', availableDecisions: ['accept', 'decline'] },
    });
    pendingPermission = finish;
    return;
  }
  finish();
}

function handle(message) {
  if (message.id === 900) {
    log('permission:' + JSON.stringify(message.result || message.error || null));
    const continuation = pendingPermission;
    pendingPermission = null;
    if (continuation) continuation();
    return;
  }
  if (typeof message.method !== 'string') return;
  if (message.method === 'initialize') {
    log('method:initialize');
    return reply(message.id, { userAgent: 'fake-codex' });
  }
  if (message.method === 'initialized') {
    log('method:initialized');
    return;
  }
  if (message.method === 'thread/start') {
    log('thread/start:' + JSON.stringify(message.params));
    threadId = 'thread-' + process.pid;
    return reply(message.id, { thread: { id: threadId } });
  }
  if (message.method === 'turn/start') {
    const behavior = behaviorFor(promptIndex);
    promptIndex += 1;
    log('turn/start:' + JSON.stringify(message.params));
    const turnId = 'turn-' + process.pid + '-' + promptIndex;
    activeTurn = turnId;
    reply(message.id, { turn: { id: turnId, status: 'inProgress' } });
    if (typeof behavior.delta === 'string') {
      send({
        jsonrpc: '2.0', method: 'item/agentMessage/delta',
        params: { threadId, turnId, itemId: 'item-' + turnId, delta: behavior.delta },
      });
    }
    completeTurn(turnId, behavior);
    return;
  }
  if (message.method === 'turn/interrupt') {
    log('turn/interrupt:' + JSON.stringify(message.params));
    reply(message.id, {});
    if (activeTurn) {
      const turnId = activeTurn;
      activeTurn = '';
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'interrupted' } } });
    }
    return;
  }
  if (message.id !== undefined) errorReply(message.id, 'unsupported');
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  const lines = buffer.split('\n');
  buffer = lines.pop() || '';
  for (const line of lines) {
    if (!line.trim()) continue;
    try { handle(JSON.parse(line)); } catch (error) { log('parse-error:' + error.message); }
  }
});
`;

// A fake Claude Code print-mode CLI. The probe answers --version without a
// model call; a prompt emits native stream-json and, unless told to hang,
// always emits a terminal result event.
const CLAUDE_FAKE_SOURCE = String.raw`
import fs from 'node:fs';

const logPath = process.argv[2];
const statePath = process.argv[3];
const args = process.argv.slice(2);
function log(line) { try { fs.appendFileSync(logPath, line + '\n'); } catch {} }
function state() { try { return JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { return {}; } }
function send(message) { try { process.stdout.write(JSON.stringify(message) + '\n'); } catch {} }

log('argv:' + JSON.stringify(args));
log('pid:' + process.pid);
log('env:' + Object.keys(process.env).sort().join(','));
process.on('SIGTERM', () => { log('exit'); process.exit(0); });
process.on('SIGINT', () => { log('exit'); process.exit(0); });

if (args.includes('--version')) {
  process.stdout.write('fake-claude 1.0.0\n', () => process.exit(0));
} else {
  let prompt = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { prompt += chunk; });
  process.stdin.on('end', () => {
    log('prompt:' + JSON.stringify(prompt));
    const resumeIndex = args.indexOf('--resume');
    const sessionIndex = args.indexOf('--session-id');
    const resumed = resumeIndex >= 0;
    const sessionId = resumed ? args[resumeIndex + 1] : args[sessionIndex + 1];
    log('resume:' + (resumed ? 'yes' : 'no') + ':' + sessionId);
    const value = state();
    const prompts = Array.isArray(value.prompts) ? value.prompts : null;
    const behavior = prompts ? (resumed ? (prompts[1] || {}) : (prompts[0] || {})) : value;
    if (Array.isArray(behavior.writePaths)) {
      for (const file of behavior.writePaths) {
        try { fs.writeFileSync(file, 'Claude Code scoped output'); } catch {}
      }
    }
    const tools = Array.isArray(behavior.tools) ? behavior.tools : [];
    send({
      type: 'system', subtype: 'init', session_id: sessionId, tools,
      permissionMode: behavior.permissionMode || 'default',
    });
    if (typeof behavior.partial === 'string') {
      send({
        type: 'stream_event',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: behavior.partial } },
        session_id: sessionId,
      });
    }
    if (typeof behavior.assistantText === 'string') {
      send({
        type: 'assistant',
        message: { content: [{ type: 'text', text: behavior.assistantText }] },
        session_id: sessionId,
      });
    }
    if (behavior.toolUse) {
      send({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: {} }] },
        session_id: sessionId,
      });
    }
    if (behavior.never) {
      setInterval(() => {}, 1000);
      return;
    }
    if (behavior.noResult) return;
    send({
      type: 'result',
      subtype: behavior.subtype || 'success',
      is_error: Boolean(behavior.isError),
      stop_reason: behavior.stopReason,
      result: behavior.resultText || '',
      session_id: sessionId,
    });
  });
}
`;

function writeJson(file, value, mode = 0o600) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode });
  if (process.platform !== 'win32') fs.chmodSync(file, mode);
}

function writeExecutable(file, source) {
  fs.writeFileSync(file, source, { mode: 0o700 });
  if (process.platform !== 'win32') fs.chmodSync(file, 0o700);
}

function makeFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-local-agents-'));
  const configFile = path.join(dir, 'external-agents.json');
  writeJson(configFile, { agents: [] });
  const codexPath = path.join(dir, 'fake-codex.mjs');
  const claudePath = path.join(dir, 'fake-claude.mjs');
  writeExecutable(codexPath, CODEX_FAKE_SOURCE);
  writeExecutable(claudePath, CLAUDE_FAKE_SOURCE);
  const sandbox = fixtureExternalSandbox([codexPath, claudePath]);
  fixtureScratch.set(dir, sandbox.scratch);
  const manager = createExternalAgentManager({ configFile, createSandbox: sandbox.createSandbox });
  t.after(() => {
    try { manager.close(); } catch {}
    sandbox.cleanup();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return { dir, configFile, codexPath, claudePath, manager };
}

const fixtureScratch = new Map();
function logPath(dir, name) { return path.join(fixtureScratch.get(dir) || dir, `${name}.log`); }
function statePath(dir, name) { return path.join(fixtureScratch.get(dir) || dir, `${name}.state.json`); }

function setState(dir, name, value) {
  writeJson(statePath(dir, name), value);
}

function readLog(dir, name) {
  try { return fs.readFileSync(logPath(dir, name), 'utf8'); } catch { return ''; }
}

function loggedArgvs(log) {
  return log.split('\n')
    .filter((line) => line.startsWith('argv:'))
    .map((line) => JSON.parse(line.slice('argv:'.length)));
}

function codexRecord(dir, codexPath, extra = {}) {
  return {
    id: 'codex',
    name: 'Codex',
    transport: 'codex',
    projects: [fs.realpathSync(dir)],
    command: process.execPath,
    args: [codexPath, logPath(dir, 'codex'), statePath(dir, 'codex')],
    ...extra,
  };
}

function claudeRecord(dir, claudePath, extra = {}) {
  return {
    id: 'claude',
    name: 'Claude Code',
    transport: 'claude-code',
    command: process.execPath,
    args: [claudePath, logPath(dir, 'claude'), statePath(dir, 'claude')],
    ...extra,
  };
}

function contextFor(dir, extra = {}) {
  return { profileId: 'profile-a', sessionId: 'session-a', cwd: dir, ...extra };
}

async function waitFor(predicate, label, timeout = 5000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error('Timed out waiting for ' + label);
    await delay(20);
  }
}

function runStatus(manager, context, id) {
  return manager.status(context).runs.find((item) => item.id === id)?.status;
}

test('detectLocalAgentCommands returns executable PATH commands synchronously', { skip: process.platform === 'win32' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-detect-agents-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const codex = path.join(bin, 'codex');
  const claude = path.join(bin, 'claude');
  const dsh = path.join(bin, 'dsh');
  const opencode = path.join(bin, 'opencode');
  writeExecutable(codex, '#!/bin/sh\nexit 0\n');
  writeExecutable(claude, '#!/bin/sh\nexit 0\n');
  writeExecutable(dsh, '#!/bin/sh\nexit 0\n');
  writeExecutable(opencode, '#!/bin/sh\nexit 0\n');
  const previous = process.env.PATH;
  process.env.PATH = bin + path.delimiter + String(previous || '');
  t.after(() => {
    process.env.PATH = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  assert.deepEqual(detectLocalAgentCommands(), [
    { preset: 'codex', name: 'Codex', transport: 'codex', command: codex, args: [] },
    { preset: 'claude-code', name: 'Claude Code', transport: 'claude-code', command: claude, args: [] },
    { preset: 'dsh', name: 'DeepSeek Harness', transport: 'acp', command: dsh, args: ['--profile', 'acp'] },
    { preset: 'opencode', name: 'OpenCode', transport: 'acp', command: opencode, args: ['acp'] },
  ]);
});

test('desktop scan finds bundled Codex and safely registers detected commands', { skip: process.platform !== 'darwin' }, (t) => {
  const { dir, manager } = makeFixture(t);
  const bin = path.join(dir, '.local/bin');
  fs.mkdirSync(bin, { recursive: true });
  const codex = path.join(dir, 'Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex');
  fs.mkdirSync(path.dirname(codex), { recursive: true });
  writeExecutable(codex, '#!/bin/sh\nexit 0\n');
  const claude = path.join(dir, 'Applications/Claude.app/Contents/MacOS/claude');
  fs.mkdirSync(path.dirname(claude), { recursive: true });
  writeExecutable(claude, '#!/bin/sh\nexit 0\n');
  const dsh = path.join(bin, 'dsh');
  const opencode = path.join(dir, '.opencode/bin/opencode');
  fs.mkdirSync(path.dirname(opencode), { recursive: true });
  writeExecutable(dsh, '#!/bin/sh\nexit 0\n');
  writeExecutable(opencode, '#!/bin/sh\nexit 0\n');
  const original = { home: process.env.HOME, path: process.env.PATH };
  process.env.HOME = dir;
  process.env.PATH = '/usr/bin:/bin';
  t.after(() => {
    process.env.HOME = original.home;
    process.env.PATH = original.path;
  });

  assert.deepEqual(manager.scanConnections().detected.map(({ transport, command, connectionId }) => ({ transport, command, connectionId })), [
    { transport: 'codex', command: codex, connectionId: null },
    { transport: 'claude-code', command: claude, connectionId: null },
    { transport: 'acp', command: dsh, connectionId: null },
    { transport: 'acp', command: opencode, connectionId: null },
  ]);
  assert.throws(() => manager.registerDetected('codex', claude), /重新扫描/);
  assert.equal(manager.connections().length, 0);
  const added = manager.registerDetected('codex', codex);
  assert.equal(added.id, 'codex');
  assert.deepEqual(added.projects, []);
  const alias = path.join(bin, 'codex-alias');
  fs.symlinkSync(codex, alias);
  manager.saveConnection({ ...added, command: alias, args: ['--custom'], projects: [dir] });
  assert.equal(manager.scanConnections().detected[0].connectionId, added.id);
  assert.deepEqual(manager.registerDetected('codex', codex).args, ['--custom']);
  assert.equal(manager.connections().length, 1);
  assert.throws(() => manager.registerDetected('acp', dsh, 'opencode'), /重新扫描/);
  const dshConnection = manager.registerDetected('acp', dsh, 'dsh');
  assert.equal(dshConnection.id, 'dsh');
  assert.deepEqual(dshConnection.args, ['--profile', 'acp']);
  assert.deepEqual(dshConnection.projects, []);
  assert.deepEqual(manager.registerDetected('acp', dsh, 'dsh'), dshConnection);
  const openCodeConnection = manager.registerDetected('acp', opencode, 'opencode');
  assert.deepEqual(openCodeConnection.args, ['acp']);
  assert.notEqual(openCodeConnection.id, dshConnection.id);
});

test('disk scan discovers arbitrary local installations and ACP manifests before starting any agent', { skip: process.platform === 'win32' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-deep-agent-scan-'));
  const disk = path.join(dir, 'Disk');
  const install = path.join(disk, 'Custom folders', 'Agent installation');
  fs.mkdirSync(install, { recursive: true });
  const dsh = path.join(install, 'dsh');
  const command = path.join(install, 'assistant-runtime');
  const marker = path.join(install, 'executed');
  const source = `#!/bin/sh\ntouch "${marker}"\n`;
  writeExecutable(dsh, source);
  writeExecutable(command, source);
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  fs.writeFileSync(path.join(install, 'agent.json'), JSON.stringify({
    id: 'fixture-assistant', name: 'Independent Assistant',
    distribution: { binary: { [`${process.platform}-${arch}`]: { cmd: './assistant-runtime', args: ['serve'] } } },
  }));
  fs.symlinkSync(disk, path.join(install, 'Alias back to disk'));
  const manager = createExternalAgentManager({ configFile: path.join(dir, 'connections.json'), diskScanRoots: [disk] });
  t.after(() => { manager.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  manager.startDiskScan();
  await waitFor(() => manager.scanConnections(true).diskScan.state === 'done', 'disk discovery');
  const snapshot = manager.scanConnections(true);
  assert.equal(snapshot.diskScan.directories, 3);
  assert.ok(snapshot.detected.some((item) => item.preset === 'dsh' && item.command === dsh));
  const custom = snapshot.detected.find((item) => item.preset === 'fixture-assistant');
  assert.equal(custom.command, fs.realpathSync(command));
  assert.equal(custom.connectionId, null);
  const added = manager.registerDetected('acp', custom.command, custom.preset);
  assert.deepEqual(added.args, ['serve']);
  assert.deepEqual(added.projects, []);
  assert.equal(fs.existsSync(marker), false);
});

const sandboxTest = (name, fn) => test(name, { skip: process.platform !== 'darwin' }, fn);

sandboxTest('codex maps initialize, thread/start, turn/start and deltas into a finished turn', async (t) => {
  const { dir, codexPath, manager } = makeFixture(t);
  manager.saveConnection(codexRecord(dir, codexPath));
  setState(dir, 'codex', { delta: 'codex says hi', status: 'completed' });
  process.env.CORTEX_TEST_SECRET = 'must-not-leak';
  t.after(() => { delete process.env.CORTEX_TEST_SECRET; });

  const context = contextFor(dir);
  const started = manager.start(context, {
    agentId: 'codex',
    prompt: 'do work literally $(touch pwned)',
  });
  const final = await manager.result(context, started.id);

  assert.equal(final.status, 'completed');
  assert.equal(final.stopReason, 'end_turn');
  assert.match(final.output, /codex says hi/);

  const log = readLog(dir, 'codex');
  assert.match(log, /method:initialize/);
  assert.match(log, /method:initialized/);
  assert.match(log, /thread\/start:.*"approvalPolicy":"never"/);
  assert.match(log, /thread\/start:.*"sandbox":"workspace-write"/);
  assert.ok(log.includes('do work literally $(touch pwned)'));
  assert.equal(fs.existsSync(path.join(dir, 'pwned')), false);
  assert.doesNotMatch(log, /CORTEX_TEST_SECRET/);

  const [argv] = loggedArgvs(log);
  assert.ok(argv.includes('--sandbox'));
  assert.equal(argv[argv.indexOf('--sandbox') + 1], 'workspace-write');
  assert.ok(argv.includes('--ask-for-approval'));
  assert.equal(argv[argv.indexOf('--ask-for-approval') + 1], 'never');
  assert.ok(argv.includes('app-server'));
  assert.equal(argv.includes('danger-full-access'), false);
});

sandboxTest('codex reports truncation as failed and interrupt as cancelled', async (t) => {
  const { dir, codexPath, manager } = makeFixture(t);
  manager.saveConnection(codexRecord(dir, codexPath));
  const context = contextFor(dir);

  setState(dir, 'codex', {
    delta: 'partial output',
    status: 'failed',
    error: 'maximum context window exceeded',
  });
  const truncated = manager.start(context, { agentId: 'codex', prompt: 'too long' });
  const truncatedFinal = await manager.result(context, truncated.id);
  assert.equal(truncatedFinal.status, 'failed');
  assert.equal(truncatedFinal.stopReason, 'max_tokens');
  assert.match(truncatedFinal.error, /长度上限/);

  setState(dir, 'codex', { never: true });
  const interrupted = manager.start(context, { agentId: 'codex', prompt: 'wait forever' });
  await waitFor(() => runStatus(manager, context, interrupted.id) === 'running', 'codex running');
  const waiting = manager.result(context, interrupted.id);
  manager.cancel(context, interrupted.id);
  const cancelled = await waiting;
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.stopReason, 'cancelled');
  assert.match(readLog(dir, 'codex'), /turn\/interrupt/);
});

sandboxTest('codex read-only uses read-only sandbox; generic ACP read-only is refused', async (t) => {
  const { dir, codexPath, manager } = makeFixture(t);
  manager.saveConnection(codexRecord(dir, codexPath));
  manager.saveConnection({
    id: 'acp', name: 'ACP', transport: 'acp', command: process.execPath, args: [],
  });
  setState(dir, 'codex', { delta: 'discussion', status: 'completed' });
  const context = contextFor(dir, { readOnly: true });

  const started = manager.start(context, { agentId: 'codex', prompt: 'discuss' });
  const final = await manager.result(context, started.id);
  assert.equal(final.status, 'completed');
  const log = readLog(dir, 'codex');
  assert.match(log, /thread\/start:.*"sandbox":"read-only"/);
  const [argv] = loggedArgvs(log);
  assert.equal(argv[argv.indexOf('--sandbox') + 1], 'read-only');

  assert.throws(
    () => manager.start(context, { agentId: 'acp', prompt: 'discuss' }),
    /只读隔离/,
  );
});

sandboxTest('codex never accepts an approval request', async (t) => {
  const { dir, codexPath, manager } = makeFixture(t);
  manager.saveConnection(codexRecord(dir, codexPath));
  setState(dir, 'codex', { delta: 'continued', permission: true, status: 'completed' });
  const context = contextFor(dir);

  const started = manager.start(context, { agentId: 'codex', prompt: 'request approval' });
  const final = await manager.result(context, started.id);
  assert.equal(final.status, 'completed');
  assert.match(final.output, /权限请求未获授权/);

  const log = readLog(dir, 'codex');
  assert.match(log, /permission:\{"decision":"decline"\}/);
  assert.doesNotMatch(log, /permission:.*accept/);
});

sandboxTest('codex connection projects gate the working directory and confine readiness tests', async (t) => {
  const { dir, codexPath, manager } = makeFixture(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-local-agents-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  manager.saveConnection(codexRecord(dir, codexPath));
  setState(dir, 'codex', { delta: 'inside', status: 'completed' });
  const context = contextFor(dir);

  const started = manager.start(context, { agentId: 'codex', prompt: 'inside' });
  const final = await manager.result(context, started.id);
  assert.equal(final.status, 'completed');

  assert.throws(
    () => manager.start({ ...context, cwd: outside }, { agentId: 'codex', prompt: 'outside' }),
    /项目根目录/,
  );
  assert.throws(
    () => manager.saveConnection(codexRecord(dir, codexPath, { id: 'bad', projects: ['relative'] })),
    /绝对路径/,
  );
  assert.deepEqual(manager.connections().find((item) => item.id === 'codex').projects, [fs.realpathSync(dir)]);

  const beforeReadiness = readLog(dir, 'codex');
  const readiness = await manager.testConnection('codex', dir);
  assert.deepEqual(readiness, { ok: true, protocolVersion: 1 });
  await waitFor(() => readLog(dir, 'codex').includes('exit'), 'codex readiness shutdown');
  assert.doesNotMatch(readLog(dir, 'codex').slice(beforeReadiness.length), /thread\/start/);
});

sandboxTest('codex uses one process and one thread per runner session', async (t) => {
  const { dir, codexPath, manager } = makeFixture(t);
  manager.saveConnection(codexRecord(dir, codexPath));
  setState(dir, 'codex', { delta: 'parallel', status: 'completed' });
  const context = contextFor(dir);

  const first = manager.start(context, { agentId: 'codex', prompt: 'one' });
  const second = manager.start(context, { agentId: 'codex', prompt: 'two' });
  const [one, two] = await Promise.all([
    manager.result(context, first.id),
    manager.result(context, second.id),
  ]);
  assert.notEqual(one.remoteSessionId, two.remoteSessionId);
  const pids = readLog(dir, 'codex').split('\n')
    .filter((line) => line.startsWith('pid:'))
    .map((line) => line.slice(4));
  assert.ok(new Set(pids).size >= 2);
});

sandboxTest('claude-code streams partials, disables tools, and requires an approved project for writing', async (t) => {
  const { dir, claudePath, manager } = makeFixture(t);
  manager.saveConnection(claudeRecord(dir, claudePath));
  setState(dir, 'claude', { partial: 'claude says hi', subtype: 'success' });
  process.env.CORTEX_TEST_SECRET = 'must-not-leak';
  t.after(() => { delete process.env.CORTEX_TEST_SECRET; });

  assert.throws(
    () => manager.start(contextFor(dir), { agentId: 'claude', prompt: 'write' }),
    /只读模式|项目根目录/,
  );

  const context = contextFor(dir, { readOnly: true });
  const started = manager.start(context, {
    agentId: 'claude',
    prompt: 'discuss literally $(touch claude-pwned)',
  });
  const final = await manager.result(context, started.id);
  assert.equal(final.status, 'completed');
  assert.equal(final.stopReason, 'end_turn');
  assert.match(final.output, /claude says hi/);

  const log = readLog(dir, 'claude');
  assert.match(log, /resume:no:/);
  assert.doesNotMatch(log, /CORTEX_TEST_SECRET/);
  assert.equal(fs.existsSync(path.join(dir, 'claude-pwned')), false);
  const promptArgv = loggedArgvs(log).find((argv) => argv.includes('--output-format'));
  assert.ok(promptArgv);
  assert.equal(promptArgv[promptArgv.indexOf('--output-format') + 1], 'stream-json');
  assert.equal(promptArgv[promptArgv.indexOf('--tools') + 1], '');
  assert.equal(promptArgv[promptArgv.indexOf('--permission-mode') + 1], 'default');
  assert.equal(promptArgv.includes('--dangerously-skip-permissions'), false);
  assert.equal(promptArgv.some((arg) => /bypassPermissions/i.test(arg)), false);
  assert.equal(promptArgv.includes('--model'), false);
  assert.ok(promptArgv.includes('--setting-sources'));
  assert.ok(promptArgv.includes('--strict-mcp-config'));
});

sandboxTest('claude-code distinguishes truncation, missing finish and read-only policy violations', async (t) => {
  const { dir, claudePath, manager } = makeFixture(t);
  manager.saveConnection(claudeRecord(dir, claudePath));
  const context = contextFor(dir, { readOnly: true });

  setState(dir, 'claude', { subtype: 'error_max_tokens', isError: true, resultText: 'cut off' });
  const truncated = await manager.result(
    context,
    manager.start(context, { agentId: 'claude', prompt: 'truncate' }).id,
  );
  assert.equal(truncated.status, 'failed');
  assert.equal(truncated.stopReason, 'max_tokens');
  assert.match(truncated.error, /长度上限/);

  setState(dir, 'claude', { subtype: 'error_max_turns', isError: true });
  const turnLimited = await manager.result(
    context,
    manager.start(context, { agentId: 'claude', prompt: 'turns' }).id,
  );
  assert.equal(turnLimited.status, 'failed');
  assert.equal(turnLimited.stopReason, 'max_turn_requests');

  setState(dir, 'claude', { noResult: true });
  const missing = await manager.result(
    context,
    manager.start(context, { agentId: 'claude', prompt: 'missing' }).id,
  );
  assert.equal(missing.status, 'failed');
  assert.match(missing.error, /未返回最终结果/);

  setState(dir, 'claude', { permissionMode: 'bypassPermissions' });
  const bypass = await manager.result(
    context,
    manager.start(context, { agentId: 'claude', prompt: 'bypass' }).id,
  );
  assert.equal(bypass.status, 'failed');
  assert.match(bypass.error, /只读模式下尝试绕过权限/);

  setState(dir, 'claude', { toolUse: true });
  const toolUse = await manager.result(
    context,
    manager.start(context, { agentId: 'claude', prompt: 'tool use' }).id,
  );
  assert.equal(toolUse.status, 'failed');
  assert.match(toolUse.error, /只读模式下尝试使用工具/);
});

sandboxTest('claude-code resumes its own external session and kills an active child on cancel', async (t) => {
  const { dir, claudePath, manager } = makeFixture(t);
  manager.saveConnection(claudeRecord(dir, claudePath));
  setState(dir, 'claude', {
    prompts: [
      { partial: 'first answer', subtype: 'success' },
      { partial: 'second answer', subtype: 'success' },
    ],
  });
  const context = contextFor(dir, { readOnly: true });

  const started = manager.start(context, { agentId: 'claude', prompt: 'first' });
  const first = await manager.result(context, started.id);
  assert.equal(first.status, 'completed');
  assert.match(first.output, /first answer/);

  manager.followup(context, started.id, { prompt: 'second' });
  const second = await manager.result(context, started.id);
  assert.equal(second.status, 'completed');
  assert.match(second.output, /first answer/);
  assert.match(second.output, /second answer/);

  let log = readLog(dir, 'claude');
  const noResume = log.match(/resume:no:([^\n]+)/);
  const yesResume = log.match(/resume:yes:([^\n]+)/);
  assert.ok(noResume);
  assert.ok(yesResume);
  assert.equal(yesResume[1], noResume[1]);

  setState(dir, 'claude', { never: true });
  const beforeHang = readLog(dir, 'claude');
  const hanging = manager.start(context, { agentId: 'claude', prompt: 'hang' });
  await waitFor(
    () => readLog(dir, 'claude').slice(beforeHang.length).includes('resume:no:'),
    'claude hanging prompt',
  );
  const waiting = manager.result(context, hanging.id);
  manager.cancel(context, hanging.id);
  const cancelled = await waiting;
  assert.equal(cancelled.status, 'cancelled');
  await waitFor(
    () => readLog(dir, 'claude').slice(beforeHang.length).includes('exit'),
    'claude child termination',
  );
});

sandboxTest('claude-code readiness probes --version without a prompt', async (t) => {
  const { dir, claudePath, manager } = makeFixture(t);
  manager.saveConnection(claudeRecord(dir, claudePath));

  const readiness = await manager.testConnection('claude', dir);
  assert.deepEqual(readiness, { ok: true, protocolVersion: 1 });
  const log = readLog(dir, 'claude');
  assert.match(log, /argv:.*--version/);
  assert.doesNotMatch(log, /prompt:/);
});

test('Claude Code writes in its approved project and the OS blocks writes outside it', { skip: process.platform !== 'darwin' }, async (t) => {
  const { dir, claudePath, manager } = makeFixture(t);
  const project = path.join(fs.realpathSync(dir), 'project');
  fs.mkdirSync(project);
  const inside = path.join(project, 'inside.md');
  const outside = path.join(dir, 'outside.md');
  fs.symlinkSync(outside, path.join(project, 'escape.md'));
  manager.saveConnection(claudeRecord(dir, claudePath, { projects: [project] }));
  setState(dir, 'claude', { writePaths: [inside, outside, path.join(project, 'escape.md')], subtype: 'success' });
  const scope = contextFor(project);
  const { id } = manager.start(scope, { agentId: 'claude', prompt: 'Exercise the project boundary' });
  assert.equal((await manager.result(scope, id)).status, 'completed');
  assert.equal(fs.readFileSync(inside, 'utf8'), 'Claude Code scoped output');
  assert.equal(fs.existsSync(outside), false);
});
