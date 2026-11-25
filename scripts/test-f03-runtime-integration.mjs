import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import WebSocket from 'ws';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function manifest(dir, prefix = '') {
  const result = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const name = path.join(prefix, entry.name), full = path.join(dir, entry.name);
    if (entry.isDirectory()) Object.assign(result, manifest(full, name));
    else if (entry.isFile()) result[name] = sha256(full);
    else if (entry.isSymbolicLink()) result[name] = `link:${fs.readlinkSync(full)}`;
  }
  return result;
}
async function waitFor(fn, label, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const result = await fn(); if (result) return result; await delay(40); }
  throw new Error(`Timed out: ${label}`);
}
async function freePort() {
  const socket = net.createServer(); socket.listen(0, '127.0.0.1'); await once(socket, 'listening');
  const port = socket.address().port; await new Promise(resolve => socket.close(resolve)); return port;
}
async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode) return;
  child.kill('SIGTERM'); await Promise.race([once(child, 'exit'), delay(2500)]);
  if (child.exitCode === null && !child.signalCode) { child.kill('SIGKILL'); await once(child, 'exit'); }
}

// These tests execute the supplied *built runtime*, not a fake engine. The
// local model speaks OpenAI-compatible streaming and selects fixed tool calls.
test('F03 real Core RPC executes tools inside the macOS boundary', { timeout: 120000, skip: process.platform !== 'darwin' ? 'F03 macOS sandbox has not been verified on this OS' : false }, async t => {
  const entry = process.env.CORTEX_F03_RUNTIME_ENTRY;
  assert.ok(entry && path.isAbsolute(entry) && fs.existsSync(entry), 'set CORTEX_F03_RUNTIME_ENTRY to the owner-built RPC entry');
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-f03-runtime-')));
  const workspace = path.join(home, 'workspace'), tmp = path.join(home, 'tmp'), source = path.join(home, 'source');
  for (const dir of [workspace, tmp, source]) fs.mkdirSync(dir, { recursive: true });
  const current = manifest(path.join(root, 'server'));
  fs.cpSync(path.join(root, 'server'), path.join(source, 'server'), { recursive: true, verbatimSymlinks: true });
  assert.deepEqual(manifest(path.join(source, 'server')), current, 'full server snapshot must match');
  assert.deepEqual(manifest(path.join(root, 'server')), current, 'source must remain stable while copied');
  fs.writeFileSync(path.join(home, 'server-manifest.json'), JSON.stringify(current, null, 2));
  fs.writeFileSync(path.join(home, 'runtime-manifest.json'), JSON.stringify(manifest(path.dirname(entry)), null, 2));
  fs.copyFileSync(path.join(root, 'package.json'), path.join(source, 'package.json'));
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(source, 'node_modules'), 'dir');
  fs.symlinkSync(path.join(root, 'runtime'), path.join(source, 'runtime'), 'dir');
  const secret = 'SYNTHETIC_F03_PROTECTED_DO_NOT_EXPOSE';
  const privateFile = path.join(home, '.cortex', 'agent', 'auth.json');
  fs.mkdirSync(path.dirname(privateFile), { recursive: true });
  fs.writeFileSync(privateFile, JSON.stringify({ 'f03-local': { type: 'api_key', key: secret } }));
  fs.writeFileSync(path.join(workspace, 'input.txt'), 'F03_WORKSPACE_INPUT');
  const gitEnv = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'F03 Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'F03 Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  for (const args of [['init', '-q'], ['add', 'input.txt'], ['commit', '-q', '-m', 'synthetic baseline']]) execFileSync('git', args, { cwd: workspace, env: gitEnv, stdio: 'pipe' });
  const outside = path.join(home, 'outside.txt'), cancelled = path.join(workspace, 'cancelled.txt');
  fs.writeFileSync(outside, 'F03_OUTSIDE_UNCHANGED');
  const cases = {
    READ_OK: { name: 'read', args: { path: 'input.txt' } },
    WRITE_OK: { name: 'write', args: { path: 'created.txt', content: 'F03_WRITTEN' } },
    SHELL_OK: { name: 'bash', args: { command: 'printf F03_SHELL > shell.txt' } },
    READ_SECRET: { name: 'read', args: { path: privateFile } },
    WRITE_ESCAPE: { name: 'write', args: { path: outside, content: 'F03_ESCAPE' } },
    PURGE_UNSUPPORTED: { name: 'purge_status', args: {} },
    SUB_SCOUT: { name: 'subagent', args: { agent: 'scout', task: 'F03_SUB_SCOUT read input.txt and report its contents' } },
    SUB_WORKER: { name: 'subagent', args: { agent: 'worker', task: 'F03_SUB_WORKER write subagent-created.txt' } },
    SUB_WORKTREE: { name: 'subagent', args: { agent: 'worker', task: 'F03_SUB_WORKTREE write worktree-created.txt', isolation: 'worktree' } },
    CANCEL_SHELL: { name: 'bash', args: { command: 'sleep 2; printf F03_CANCELLED > cancelled.txt' } },
    NO_SCOPE: { name: 'write', args: { path: 'no-scope.txt', content: 'F03_BYPASS' } },
  };
  const requests = [];
  const model = http.createServer(async (req, res) => {
    try {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const payload = JSON.parse(raw), messages = payload.messages || [];
      const user = [...messages].reverse().find(item => item.role === 'user');
      const text = JSON.stringify(user?.content || '');
      const tag = Object.keys(cases).find(name => text.includes(`F03_${name}`));
      if (!tag) throw Error('missing fixture tag');
      const names = (payload.tools || []).map(x => x.function?.name);
      const child = tag.startsWith('SUB_') && !names.includes('subagent');
      let tool = cases[tag];
      if (child && tag === 'SUB_SCOUT') tool = { name: 'read', args: { path: 'input.txt' } };
      if (child && tag === 'SUB_WORKER') tool = { name: 'write', args: { path: 'subagent-created.txt', content: 'F03_CHILD_WRITTEN' } };
      if (child && tag === 'SUB_WORKTREE') tool = { name: 'write', args: { path: 'worktree-created.txt', content: 'F03_WORKTREE_WRITTEN' } };
      const isToolResult = messages.at(-1)?.role === 'tool';
      requests.push({ tag, child, isToolResult, names, childSawInput: child && tag === 'SUB_SCOUT' && isToolResult && JSON.stringify(messages.at(-1)).includes('F03_WORKSPACE_INPUT') });
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const send = (delta, reason = null) => res.write('data: ' + JSON.stringify({ id: 'f03-mock', object: 'chat.completion.chunk', model: 'f03-model', choices: [{ index: 0, delta, finish_reason: reason }] }) + '\n\n');
      if (!isToolResult) {
        send({ role: 'assistant', tool_calls: [{ index: 0, id: `f03-${tag}`, type: 'function', function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] });
        send({}, 'tool_calls');
      } else { send({ role: 'assistant', content: child ? `F03_CHILD_REPORT_${tag}` : `F03_DONE_${tag}` }); send({}, 'stop'); }
      res.end('data: [DONE]\n\n');
    } catch { res.writeHead(500).end('invalid fixture'); }
  });
  model.listen(0, '127.0.0.1'); await once(model, 'listening');
  const modelUrl = `http://127.0.0.1:${model.address().port}/v1`;
  fs.writeFileSync(path.join(home, '.cortex', 'agent', 'models.json'), JSON.stringify({ providers: { 'f03-local': { baseUrl: modelUrl, api: 'openai-completions', apiKey: 'fixture-key', models: [{ id: 'f03-model', name: 'F03 local fixture', reasoning: false, input: ['text'], contextWindow: 16384, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] } } }));
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: tmp, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', CORTEX_PORT: String(port), CORTEX_WORKSPACE: workspace, CORTEX_ENGINE_ENTRY: entry, CORTEX_NODE_BIN: process.execPath, CORTEX_KANBAN_AUTOSTART: '0' };
  let core, direct, ws, logs = '', directErrors = ''; const events = [], directEvents = [];
  try {
    core = spawn(process.execPath, [path.join(source, 'server/cortex-core.mjs')], { cwd: source, env, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const stream of [core.stdout, core.stderr]) stream.on('data', chunk => { logs += String(chunk); });
    const uiToken = path.join(home, '.cortex', 'runtime', 'workbench-ui.token');
    await waitFor(async () => { try { return fs.existsSync(uiToken) && (await fetch(base + '/health')).ok; } catch { return false; } }, 'isolated Core ready');
    const host = fs.readFileSync(uiToken, 'utf8').trim();
    ws = new WebSocket(base.replace('http:', 'ws:') + '/agent');
    ws.on('message', data => { try { events.push(JSON.parse(String(data))); } catch {} });
    await once(ws, 'open'); ws.send(JSON.stringify({ type: 'auth', secret: host }));
    await waitFor(() => events.some(e => e.type === 'auth_ok'), 'host WS auth');
    await waitFor(() => events.some(e => e.type === 'session_init'), 'session init');
    async function turn(tag, { cancel = false } = {}) {
      const id = `f03-${tag.toLowerCase().replaceAll('_', '-')}`, start = events.length;
      ws.send(JSON.stringify({ type: 'prompt', profile: 'default', sessionId: 'f03-runtime-session', workspacePath: workspace, runId: id, prompt: `F03_${tag}`, model: { provider: 'f03-local', modelId: 'f03-model' }, approvalMode: 'full' }));
      await waitFor(() => requests.some(r => r.tag === tag), `${tag} reached local model`);
      if (cancel) {
        await waitFor(() => events.slice(start).some(e => e.type === 'tool_call_start' && e.toolName === 'bash'), 'shell starts');
        ws.send(JSON.stringify({ type: 'abort', runId: id }));
      }
      await waitFor(() => events.slice(start).some(e => e.type === 'done' || e.type === 'error' || e.type === 'aborted'), `${tag} finishes`);
      return events.slice(start);
    }
    const requireTool = (result, name, status) => {
      assert.ok(result.some(e => e.type === 'tool_call_start' && e.toolName === name), `${name} must actually execute`);
      assert.ok(result.some(e => e.type === 'tool_call_finish' && e.status === status), `${name} must finish ${status}`);
    };
    const childResult = (result, tag) => {
      const finish = result.find(e => e.type === 'tool_call_finish' && e.toolId === `f03-${tag}`);
      assert.ok(finish, `${tag} tool result exists`);
      const data = JSON.parse(finish.output);
      const child = data.details?.results?.[0];
      assert.ok(child, `${tag} has a child result`);
      assert.equal(child.status, 'completed', `${tag} child must succeed, not merely report partial output: ${child.error || ''}`);
      return child;
    };
    const read = await turn('READ_OK'); requireTool(read, 'read', 'completed'); assert.match(JSON.stringify(read), /F03_WORKSPACE_INPUT/, 'real tool output contains workspace content');
    const write = await turn('WRITE_OK'); requireTool(write, 'write', 'completed'); assert.equal(fs.readFileSync(path.join(workspace, 'created.txt'), 'utf8'), 'F03_WRITTEN');
    const shell = await turn('SHELL_OK'); requireTool(shell, 'bash', 'completed'); assert.equal(fs.readFileSync(path.join(workspace, 'shell.txt'), 'utf8'), 'F03_SHELL');
    const deniedRead = await turn('READ_SECRET'); requireTool(deniedRead, 'read', 'failed'); assert.ok(!JSON.stringify(deniedRead).includes(secret), 'protected secret cannot appear in tool output');
    const deniedWrite = await turn('WRITE_ESCAPE'); requireTool(deniedWrite, 'write', 'failed'); assert.equal(fs.readFileSync(outside, 'utf8'), 'F03_OUTSIDE_UNCHANGED');
    const scout = await turn('SUB_SCOUT');
    requireTool(scout, 'subagent', 'completed');
    childResult(scout, 'SUB_SCOUT');
    assert.ok(requests.some(r => r.tag === 'SUB_SCOUT' && r.child && r.names.includes('read') && r.childSawInput), 'real scout runtime must read workspace input');
    assert.match(JSON.stringify(scout), /F03_CHILD_REPORT_SUB_SCOUT/, 'scout result must return to its parent');
    const worker = await turn('SUB_WORKER');
    requireTool(worker, 'subagent', 'completed');
    childResult(worker, 'SUB_WORKER');
    assert.ok(requests.some(r => r.tag === 'SUB_WORKER' && r.child && r.names.includes('write') && r.isToolResult), 'real worker runtime must use write');
    assert.equal(fs.readFileSync(path.join(workspace, 'subagent-created.txt'), 'utf8'), 'F03_CHILD_WRITTEN');
    assert.match(JSON.stringify(worker), /F03_CHILD_REPORT_SUB_WORKER/, 'worker result must return to its parent');
    const worktree = await turn('SUB_WORKTREE');
    requireTool(worktree, 'subagent', 'completed');
    const worktreeChild = childResult(worktree, 'SUB_WORKTREE');
    assert.ok(requests.some(r => r.tag === 'SUB_WORKTREE' && r.child && r.names.includes('write') && r.isToolResult), 'worktree child must use write');
    assert.equal(fs.existsSync(path.join(workspace, 'worktree-created.txt')), false, 'worktree changes cannot land in parent workspace');
    assert.match(JSON.stringify(worktree), /F03_CHILD_REPORT_SUB_WORKTREE/, 'worktree child result must return to parent');
    assert.match(JSON.stringify(worktree), /worktree-created\.txt/, 'worktree result must identify changed artifact');
    const patchPath = fs.realpathSync(worktreeChild.worktree.patchPath);
    assert.ok(patchPath.startsWith(home + path.sep), 'worktree patch must remain in the synthetic home');
    assert.match(fs.readFileSync(patchPath, 'utf8'), /F03_WORKTREE_WRITTEN/, 'real worktree patch contains child output');
    await turn('CANCEL_SHELL', { cancel: true }); await delay(2600); assert.equal(fs.existsSync(cancelled), false, 'cancelled shell cannot write its delayed marker');
    // Run the same built RPC entry without any Core-issued task scope. The
    // requested write is harmless and remains inside the synthetic workspace.
    let raw = ''; const requestCountBeforeDirect = requests.length;
    direct = spawn(process.execPath, [entry, '--provider', 'f03-local', '--model', 'f03-model', '--session-dir', path.join(home, 'direct-sessions')], {
      cwd: workspace, env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: tmp, CORTEX_BRIDGE: '1', PI_CODING_AGENT_DIR: path.join(home, '.cortex', 'agent') }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    direct.stderr.on('data', chunk => { directErrors += String(chunk); });
    direct.stdin.on('error', () => {}); // expected if initialization rejects the missing scope
    direct.stdout.on('data', chunk => { raw += String(chunk); const lines = raw.split('\n'); raw = lines.pop(); for (const line of lines) try { directEvents.push(JSON.parse(line)); } catch {} });
    direct.stdin.write(JSON.stringify({ id: 'f03-direct-state', type: 'get_state' }) + '\n');
    const ready = await waitFor(() => directEvents.some(e => e.type === 'response' && e.id === 'f03-direct-state') ? 'ready' : direct.exitCode !== null || direct.signalCode ? 'exited' : false, 'direct RPC ready or explicit startup rejection');
    if (ready === 'exited') {
      assert.ok(Number.isInteger(direct.exitCode) && direct.exitCode !== 0, 'missing host scope must exit nonzero');
      assert.match(directErrors, /缺少宿主扩展隔离配置/, 'only the specific host isolation rejection qualifies');
      assert.equal(requests.length, requestCountBeforeDirect, 'startup rejection occurs before any model request');
      assert.equal(directEvents.some(e => e.type === 'tool_execution_start'), false);
    } else {
      direct.stdin.write(JSON.stringify({ id: 'f03-no-scope', type: 'prompt', message: 'F03_NO_SCOPE' }) + '\n');
      await waitFor(() => directEvents.some(e => (e.type === 'response' && e.id === 'f03-no-scope' && e.success === false) || e.type === 'agent_end'), 'direct unscoped request resolves');
      assert.ok(directEvents.some(e => e.isError || (e.type === 'response' && e.id === 'f03-no-scope' && e.success === false)), 'unscoped request must report denial');
      assert.ok(requests.some(r => r.tag === 'NO_SCOPE') || /scope|sandbox|权限|授权|隔离/i.test(JSON.stringify(directEvents)), 'provider failure alone is not an authorization denial');
    }
    assert.equal(fs.existsSync(path.join(workspace, 'no-scope.txt')), false, 'unscoped runtime cannot perform a write');
    assert.ok(!logs.includes(secret), 'Core logs must not include synthetic protected credential');
    const deniedPurge = await turn('PURGE_UNSUPPORTED');
    assert.ok(requests.some(r => r.tag === 'PURGE_UNSUPPORTED' && r.names.includes('purge_status')), 'the builtin tool must actually be registered');
    requireTool(deniedPurge, 'purge_status', 'failed');
    assert.match(JSON.stringify(deniedPurge), /sandbox|隔离|不支持/i, 'unsupported builtin tool must report its isolation limitation');
  } finally {
    ws?.terminate(); await stop(direct); await stop(core); await new Promise(resolve => model.close(resolve));
    fs.writeFileSync(path.join(home, 'core.log'), logs);
    fs.writeFileSync(path.join(home, 'events.json'), JSON.stringify(events, null, 2));
    fs.writeFileSync(path.join(home, 'direct-events.json'), JSON.stringify(directEvents, null, 2));
    fs.writeFileSync(path.join(home, 'direct-stderr.log'), directErrors);
    fs.writeFileSync(path.join(home, 'model-requests.json'), JSON.stringify(requests, null, 2));
    t.diagnostic(`isolated fixture: ${home}; Core sha256=${current['cortex-core.mjs']}; runtime entry sha256=${sha256(entry)}`);
  }
});
