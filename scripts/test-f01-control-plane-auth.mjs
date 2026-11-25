import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pathToFileURL } from 'node:url';
import WebSocket from 'ws';
import { FAKE_TURN_SCOPE_HANDLER } from './test-support/fake-turn-scope.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const hash = data => crypto.createHash('sha256').update(data).digest('hex');
function manifest(dir, prefix = '') {
  const out = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = path.join(prefix, entry.name), full = path.join(dir, entry.name);
    if (entry.isDirectory()) Object.assign(out, manifest(full, rel));
    else if (entry.isFile()) out[rel] = hash(fs.readFileSync(full));
    else if (entry.isSymbolicLink()) out[rel] = `link:${fs.readlinkSync(full)}`;
  }
  return out;
}
async function waitFor(fn, label, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await pause(50); }
  throw new Error(`Timed out: ${label}`);
}
async function freePort() {
  const s = net.createServer(); await new Promise((ok, fail) => { s.once('error', fail); s.listen(0, '127.0.0.1', ok); });
  const port = s.address().port; await new Promise(ok => s.close(ok)); return port;
}
async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode) return;
  child.kill('SIGTERM');
  await Promise.race([new Promise(resolve => child.once('exit', resolve)), pause(2500)]);
  if (child.exitCode === null && !child.signalCode) { child.kill('SIGKILL'); await new Promise(resolve => child.once('exit', resolve)); }
}
function connect(base, origin) {
  const ws = new WebSocket(base.replace('http:', 'ws:'), origin ? { origin } : {});
  const messages = [];
  ws.on('message', data => { try { messages.push(JSON.parse(String(data))); } catch {} });
  return { ws, messages, open: new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); }) };
}

// This is a real Core process and real loopback HTTP/WS/SSE; only the engine is synthetic.
test('F01 host authorization rejects before effects and preserves authorized transports', { timeout: 90000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-f01-tests-'));
  const snapshot = path.join(dir, 'source'), home = path.join(dir, 'home'), tmp = path.join(dir, 'tmp');
  let workspace = path.join(dir, 'workspace');
  for (const p of [snapshot, home, tmp, workspace]) fs.mkdirSync(p, { recursive: true });
  workspace = fs.realpathSync(workspace);
  const beforeCopy = manifest(path.join(root, 'server'));
  fs.cpSync(path.join(root, 'server'), path.join(snapshot, 'server'), { recursive: true, verbatimSymlinks: true });
  const copied = manifest(path.join(snapshot, 'server'));
  assert.deepEqual(copied, beforeCopy, 'entire server snapshot must match source');
  assert.deepEqual(manifest(path.join(root, 'server')), beforeCopy, 'source must remain stable during snapshot');
  fs.writeFileSync(path.join(dir, 'server-manifest.json'), JSON.stringify(copied, null, 2));
  fs.copyFileSync(path.join(root, 'package.json'), path.join(snapshot, 'package.json'));
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(snapshot, 'node_modules'), 'dir');
  fs.symlinkSync(path.join(root, 'runtime'), path.join(snapshot, 'runtime'), 'dir');
  const { createRunStore, createRunRecord } = await import(pathToFileURL(path.join(snapshot, 'server/run-store.mjs')).href);
  const seeded = createRunRecord({ id: 'f01-sse-run', mode: 'goal', prompt: 'synthetic', profileId: 'default', sessionId: 'f01', workspacePath: workspace });
  createRunStore(path.join(home, '.cortex')).createRun({ ...seeded, status: 'paused' });
  const marker = path.join(dir, 'engine.jsonl'), engine = path.join(dir, 'engine.mjs');
  fs.writeFileSync(engine, `import fs from 'node:fs'; import readline from 'node:readline';
const marker=${JSON.stringify(marker)};
const out = value => process.stdout.write(JSON.stringify(value)+'\\n');
${FAKE_TURN_SCOPE_HANDLER}
fs.appendFileSync(marker,JSON.stringify({event:'spawn',hasHostSecret:Object.keys(process.env).some(k=>/UI_SECRET|UI_TOKEN/.test(k)),toolToken:process.env.CORTEX_INTERNAL_TOOL_TOKEN||'',profile:process.env.CORTEX_PROFILE||''})+'\\n');
readline.createInterface({input:process.stdin}).on('line',line=>{
  let m; try { m=JSON.parse(line); } catch { return; }
  if (acceptTurnScope(m,out)) {
    if (process.env.CORTEX_TURN_ID === m.turnId) fs.appendFileSync(marker,JSON.stringify({event:'scope',profile:process.env.CORTEX_PROFILE||'',turnId:m.turnId,toolToken:process.env.CORTEX_INTERNAL_TOOL_TOKEN})+'\\n');
    return;
  }
  if(m.type!=='prompt')return;
  fs.appendFileSync(marker,JSON.stringify({event:'prompt',message:m.message})+'\\n');
  // Keep the named turn active while its scoped tool capabilities are tested.
  if (process.env.CORTEX_TURN_ID === 'f01-alpha-run') return;
  const text='SYNTHETIC_F01_RESPONSE';
  for(const e of [{type:'message_update',assistantMessageEvent:{type:'text_delta',delta:text}},{type:'message_end',message:{role:'assistant',content:[{type:'text',text}]}},{type:'agent_settled'}])out(e);
});\n`);
  fs.writeFileSync(path.join(workspace, 'f01-media.png'), Buffer.from([137,80,78,71,13,10,26,10]));
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: tmp, CORTEX_PORT: String(port), CORTEX_WORKSPACE: workspace, CORTEX_ENGINE_ENTRY: engine, CORTEX_NODE_BIN: process.execPath, CORTEX_KANBAN_AUTOSTART: '0', CORTEX_DEV_UI_ORIGIN: 'http://localhost:1420' };
  const tokenPath = path.join(home, '.cortex', 'runtime', 'workbench-ui.token');
  const children = []; const sockets = []; let logs = '';
  const start = () => { const child = spawn(process.execPath, [path.join(snapshot, 'server/cortex-core.mjs')], { cwd: snapshot, env, stdio: ['ignore', 'pipe', 'pipe'] }); children.push(child); for (const stream of [child.stdout, child.stderr]) stream.on('data', b => { logs += b; }); return child; };
  const call = (url, { secret, origin, method = 'GET', body, headers = {} } = {}) => fetch(base + url, { method, headers: { ...(secret ? { 'X-Cortex-UI-Secret': secret } : {}), ...(origin ? { Origin: origin } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const auth = (url, opts = {}) => call(url, { ...opts, secret: token });
  const effectSnapshot = () => ({ state: Object.fromEntries(Object.entries(manifest(path.join(home, '.cortex'))).filter(([name]) => !name.startsWith('runtime/') && name !== 'core.lock')), engine: fs.existsSync(marker) ? hash(fs.readFileSync(marker)) : null });
  let token;
  try {
    let core = start();
    await waitFor(async () => { try { return (await call('/health')).ok && fs.existsSync(tokenPath); } catch { return false; } }, 'Core health and token');
    token = fs.readFileSync(tokenPath, 'utf8').trim(); assert.ok(token.length >= 24);
    assert.equal(fs.statSync(tokenPath).mode & 0o077, 0, 'token file is owner-only');
    await t.test('denials precede conversation mutation, engine spawn and stream/resource access', async () => {
      const baseline = effectSnapshot();
      for (const origin of [undefined, 'http://localhost:1420', 'http://localhost:43123', 'https://untrusted.example']) {
        for (const secret of [undefined, 'synthetic-invalid-token']) {
          for (const [url, method, body] of [
            ['/api/conversations', 'PUT', { profile: 'default', sessions: [{ id: 'denied', messages: [] }], activeSessionId: 'denied' }],
            ['/api/models/save-key', 'POST', { provider: 'denied', apiKey: 'SYNTHETIC_DENIED' }],
            ['/api/runs', 'POST', { mode: 'goal', prompt: 'denied', sessionId: 'denied', workspacePath: workspace, autoStart: true }],
            ['/api/models/key?provider=fixture', 'GET'], ['/api/runs/events?profile=default&sessionId=denied', 'GET'],
            ['/api/file?path=' + encodeURIComponent(path.join(workspace, 'f01-media.png')), 'GET'],
          ]) {
            const response = await call(url, { secret, origin, method, body });
            assert.ok([401, 403].includes(response.status), `${method} ${url}: ${response.status}`);
            const text = await response.text(); assert.ok(!text.includes(token));
            if (response.status === 401) assert.equal(JSON.parse(text).code, 'HOST_AUTH_REQUIRED');
          }
        }
      }
      for (const frame of [{ type: 'prompt', profile: 'default', sessionId: 'denied', prompt: 'must not spawn', runId: 'denied' }, { type: 'auth', secret: 'wrong' }]) {
        const socket = connect(base); sockets.push(socket.ws); await socket.open; socket.ws.send(JSON.stringify(frame));
        await waitFor(() => socket.ws.readyState === WebSocket.CLOSED, 'unauthorized WS close', 8000);
        assert.ok(!socket.messages.some(m => m.type === 'session_init' || m.type === 'auth_ok'));
      }
      const silent = connect(base); sockets.push(silent.ws); await silent.open;
      await waitFor(() => silent.ws.readyState === WebSocket.CLOSED, 'silent WS authentication timeout', 7500);
      assert.ok(!silent.messages.some(m => m.type === 'session_init'));
      for (const origin of ['http://localhost:43123', 'https://untrusted.example']) {
        const blocked = connect(base, origin); sockets.push(blocked.ws);
        await assert.rejects(blocked.open, 'untrusted WS origin rejected before credentials');
      }
      assert.deepEqual(effectSnapshot(), baseline, 'denied requests must not alter conversations or spawn engine');
      for (const origin of ['http://localhost:43123', 'https://untrusted.example']) {
        assert.equal((await call('/api/models/status', { secret: token, origin })).status, 403, 'valid token does not bypass origin policy');
      }
      assert.equal((await call('/api/models/status', { secret: token, origin: 'http://localhost:1420' })).status, 200);
      assert.equal((await auth('/api/models/status')).status, 200, 'no Origin still requires and accepts host identity');
    });
    await t.test('host key lifecycle and credential-free read routes', async () => {
      const key = 'SYNTHETIC_F01_KEY_ONLY', replacement = 'SYNTHETIC_F01_REPLACEMENT';
      const save = body => auth('/api/models/save-key', { method: 'POST', body: { provider: 'f01-fixture', ...body } });
      const read = async () => { const response = await auth('/api/models/key?provider=f01-fixture'); assert.equal(response.status, 200); const text = await response.text(); assert.ok(!text.includes(key) && !text.includes(replacement)); return JSON.parse(text); };
      assert.equal((await save({ apiKey: key })).status, 200); assert.equal((await read()).hasApiKey, true);
      assert.equal((await save({ apiKey: '' })).status, 400); assert.equal((await read()).hasApiKey, true);
      assert.equal((await auth('/api/profiles', { method: 'POST', body: { id: 'f01-alpha', name: 'F01 Alpha' } })).status, 200);
      const alphaRead = async () => { const r = await auth('/api/models/key?provider=f01-fixture&profile=f01-alpha'); assert.equal(r.status, 200); const text = await r.text(); assert.ok(!text.includes(key) && !text.includes(replacement)); return JSON.parse(text); };
      assert.deepEqual(await alphaRead(), { hasApiKey: false, hasSharedKey: true, profile: 'f01-alpha' });
      assert.equal((await auth('/api/models/save-key?profile=f01-alpha', { method: 'POST', body: { provider: 'f01-fixture', apiKey: replacement } })).status, 200);
      assert.deepEqual(await alphaRead(), { hasApiKey: true, hasSharedKey: false, profile: 'f01-alpha' });
      assert.equal((await auth('/api/models/save-key?profile=f01-alpha', { method: 'POST', body: { provider: 'f01-fixture', clear: true } })).status, 200);
      assert.deepEqual(await alphaRead(), { hasApiKey: false, hasSharedKey: true, profile: 'f01-alpha' });
      assert.equal((await read()).hasApiKey, true, 'clearing Profile override preserves default credential');
      assert.equal((await save({ apiKey: replacement })).status, 200); assert.equal((await read()).hasApiKey, true);
      for (const route of ['/api/models/status', '/api/models/custom', '/api/models/key?provider=f01-fixture']) {
        const response = await auth(route); assert.equal(response.status, 200); const text = await response.text(); assert.ok(!text.includes(key) && !text.includes(replacement), route);
      }
      assert.equal((await save({ clear: true })).status, 200); assert.equal((await read()).hasApiKey, false);
      assert.equal((await save({ apiKey: key })).status, 200); // synthetic configuration for fake engine
    });
    await t.test('authenticated SSE and media return scoped data', async () => {
      const response = await auth('/api/file?path=' + encodeURIComponent(path.join(workspace, 'f01-media.png'))); assert.equal(response.status, 200); assert.match((await response.json()).dataUrl, /^data:image\/png;base64,/);
      const controller = new AbortController();
      const sse = await fetch(base + '/api/runs/events?profile=default&sessionId=f01&afterSeq=0', { headers: { 'X-Cortex-UI-Secret': token }, signal: controller.signal });
      assert.equal(sse.status, 200); const reader = sse.body.getReader(); const chunk = await reader.read(); assert.match(Buffer.from(chunk.value).toString(), /event: connected/);
      assert.equal((await auth('/api/runs/f01-sse-run/cancel?profile=default', { method: 'POST', body: {} })).status, 200);
      let frames = '';
      await Promise.race([(async () => { while (!/event: run_event\n[^]*?f01-sse-run[^]*?\n\n/.test(frames)) { const next = await reader.read(); if (next.done) throw new Error('SSE closed'); frames += Buffer.from(next.value || '').toString(); } })(), pause(5000).then(() => { controller.abort(); throw new Error('SSE run event timeout'); })]);
      assert.match(frames, /f01-sse-run/); controller.abort(); await reader.cancel().catch(() => {});
    });
    await t.test('authenticated WS accepts a normal turn without exposing host secret to engine', async () => {
      const socket = connect(base, 'http://localhost:1420'); sockets.push(socket.ws); await socket.open;
      await pause(150); assert.equal(socket.messages.length, 0, 'no business event before authentication');
      socket.ws.send(JSON.stringify({ type: 'auth', secret: token }));
      await waitFor(() => socket.messages.some(m => m.type === 'auth_ok'), 'WS auth_ok');
      await waitFor(() => socket.messages.some(m => m.type === 'session_init'), 'WS session_init');
      socket.ws.send(JSON.stringify({ type: 'prompt', profile: 'default', sessionId: 'f01-chat', workspacePath: workspace, prompt: 'F01 synthetic', runId: 'f01-chat-run' }));
      await waitFor(() => fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').includes('"event":"prompt"'), 'fake engine prompt');
      const records = fs.readFileSync(marker, 'utf8').trim().split('\n').map(JSON.parse);
      assert.ok(records.some(x => x.event === 'spawn')); assert.ok(records.filter(x => x.event === 'spawn').every(x => !x.hasHostSecret));
      assert.ok(!fs.readFileSync(marker, 'utf8').includes(token), 'host token not inherited by fake engine');
      await waitFor(() => socket.messages.some(m => m.type === 'agent_settled' || m.type === 'done'), 'normal turn completes');
      const count = records.filter(x => x.event === 'prompt').length;
      socket.ws.send(JSON.stringify({ type: 'prompt', profile: 'default', sessionId: 'f01-plan', workspacePath: workspace, prompt: 'F01 plan', planMode: true, runId: 'f01-plan-run' }));
      await waitFor(() => fs.readFileSync(marker, 'utf8').trim().split('\n').map(JSON.parse).filter(x => x.event === 'prompt').length > count, 'Plan reaches fake engine');
      socket.ws.close();
    });
    await t.test('authorized Goal creation enters the production execution path', async () => {
      const before = fs.readFileSync(marker, 'utf8').trim().split('\n').map(JSON.parse).filter(x => x.event === 'prompt').length;
      const response = await auth('/api/runs?profile=default', { method: 'POST', body: { mode: 'goal', prompt: 'F01 synthetic goal', sessionId: 'f01-goal', workspacePath: workspace, autoStart: true, permissionMode: 'smart' } });
      assert.equal(response.status, 200); const result = await response.json(); assert.equal(result.run.mode, 'goal');
      await waitFor(() => fs.readFileSync(marker, 'utf8').trim().split('\n').map(JSON.parse).filter(x => x.event === 'prompt').length > before, 'Goal reaches fake engine');
      await auth(`/api/runs/${encodeURIComponent(result.run.id)}/cancel?profile=default`, { method: 'POST', body: {} });
    });
    await t.test('named Profile tool lease remains scoped and cannot become host', async () => {
      const alphaWorkspace = path.join(home, '.cortex', 'profiles', 'f01-alpha', 'workspace');
      fs.mkdirSync(alphaWorkspace, { recursive: true });
      const socket = connect(base); sockets.push(socket.ws); await socket.open;
      socket.ws.send(JSON.stringify({ type: 'auth', secret: token }));
      await waitFor(() => socket.messages.some(m => m.type === 'auth_ok'), 'alpha WS auth');
      socket.ws.send(JSON.stringify({ type: 'prompt', profile: 'f01-alpha', sessionId: 'f01-alpha-session', workspacePath: alphaWorkspace, prompt: 'synthetic alpha', runId: 'f01-alpha-run' }));
      const entry = await waitFor(() => {
        const entries = fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').trim().split('\n').map(JSON.parse) : [];
        return entries.find(x => x.event === 'scope' && x.profile === 'f01-alpha' && x.turnId === 'f01-alpha-run' && x.toolToken);
      }, 'alpha tool lease');
      const alphaSpawn = fs.readFileSync(marker, 'utf8').trim().split('\n').map(JSON.parse).find(x => x.event === 'spawn' && x.profile === 'f01-alpha');
      assert.equal(alphaSpawn?.toolToken, '', 'interactive engine starts without a turn lease');
      const tool = { 'X-Cortex-Tool-Token': entry.toolToken };
      const search = await call('/api/sessions/search', { method: 'POST', headers: tool, body: { profile: 'f01-alpha', limit: 1 } });
      assert.equal(search.status, 200); assert.notEqual((await search.json()).success, false, 'authorized search must run');
      const spoof = await call('/api/sessions/search', { method: 'POST', headers: tool, body: { profile: 'default', limit: 1 } });
      assert.equal(spoof.status, 403); assert.equal((await spoof.json()).code, 'TOOL_SCOPE_MISMATCH');
      const snapshotBeforeSpoof = effectSnapshot();
      const wrongStatus = await call('/api/subagents/status', { method: 'POST', headers: tool, body: { id: 'f01-spoof', profileId: 'default', sessionId: 'f01-alpha-session', runId: 'f01-alpha-run', status: 'running' } });
      assert.equal(wrongStatus.status, 403); assert.equal((await wrongStatus.json()).code, 'TOOL_SCOPE_MISMATCH');
      assert.deepEqual(effectSnapshot(), snapshotBeforeSpoof, 'scope denial has no persisted effect or extra spawn');
      const defaultStatuses = await (await auth('/api/subagents?profile=default')).json();
      assert.ok(!defaultStatuses.agents.some(item => item.id === 'f01-spoof'), 'scope denial must not create an in-memory status');
      const ownStatus = await call('/api/subagents/status', { method: 'POST', headers: tool, body: { id: 'f01-own', profileId: 'f01-alpha', sessionId: 'f01-alpha-session', runId: 'f01-alpha-run', status: 'running' } });
      assert.equal(ownStatus.status, 200);
      const alphaStatuses = await (await auth('/api/subagents?profile=f01-alpha&sessionId=f01-alpha-session')).json();
      assert.ok(alphaStatuses.agents.some(item => item.id === 'f01-own'), 'valid tool call reaches Profile-bound state');
      assert.equal((await call('/api/models/status', { headers: tool })).status, 401, 'tool lease is not host identity');
      const issueChild = async taskId => {
        const response = await call('/api/internal/subagent-lease', { method: 'POST', headers: tool, body: { action: 'issue', taskId, attempt: 1, cwd: fs.realpathSync(alphaWorkspace) } });
        assert.equal(response.status, 200); const result = await response.json(); assert.ok(result.token); assert.notEqual(result.token, entry.toolToken); return result.token;
      };
      const child = await issueChild('f01-child');
      const childHeaders = { 'X-Cortex-Tool-Token': child };
      assert.equal((await call('/api/sessions/search', { method: 'POST', headers: childHeaders, body: { profile: 'f01-alpha', limit: 1 } })).status, 200);
      assert.equal((await call('/api/sessions/search', { method: 'POST', headers: childHeaders, body: { profile: 'default', limit: 1 } })).status, 403);
      assert.equal((await call('/api/models/status', { headers: childHeaders })).status, 401);
      assert.equal((await call('/api/subagents/status', { method: 'POST', headers: childHeaders, body: { id: 'f01-child-spoof', status: 'running' } })).status, 401);
      assert.equal((await call('/api/internal/subagent-lease', { method: 'POST', headers: childHeaders, body: { action: 'issue', taskId: 'nested', attempt: 1, cwd: fs.realpathSync(alphaWorkspace) } })).status, 401);
      assert.equal((await call('/api/internal/subagent-lease', { method: 'POST', headers: tool, body: { action: 'revoke', token: child } })).status, 200);
      assert.equal((await call('/api/sessions/search', { method: 'POST', headers: childHeaders, body: { profile: 'f01-alpha' } })).status, 401, 'explicitly revoked child cannot search');
      const childOnParentExit = await issueChild('f01-child-parent-exit');
      socket.ws.close();
      await waitFor(async () => (await call('/api/sessions/search', { method: 'POST', headers: tool, body: { profile: 'f01-alpha' } })).status === 401, 'lease revoked on engine exit');
      assert.equal((await call('/api/sessions/search', { method: 'POST', headers: { 'X-Cortex-Tool-Token': childOnParentExit }, body: { profile: 'f01-alpha' } })).status, 401, 'parent exit revokes derived child');
    });
    await t.test('failed second instance preserves live token; restart retires it', async () => {
      const second = start(); await waitFor(() => second.exitCode !== null || second.signalCode, 'second instance exits');
      assert.equal(fs.readFileSync(tokenPath, 'utf8').trim(), token);
      assert.equal((await auth('/api/models/status')).status, 200);
      await stop(core); const old = token; core = start();
      await waitFor(async () => { try { return (await call('/health')).ok && fs.existsSync(tokenPath) && fs.readFileSync(tokenPath, 'utf8').trim() !== old; } catch { return false; } }, 'new instance token');
      token = fs.readFileSync(tokenPath, 'utf8').trim();
      assert.equal((await call('/api/models/status', { secret: old })).status, 401);
      assert.equal((await auth('/api/models/status')).status, 200);
      const before = effectSnapshot();
      const staleSocket = connect(base); sockets.push(staleSocket.ws); await staleSocket.open;
      staleSocket.ws.send(JSON.stringify({ type: 'auth', secret: old }));
      await waitFor(() => staleSocket.ws.readyState === WebSocket.CLOSED, 'old WS identity rejected');
      assert.ok(!staleSocket.messages.some(m => m.type === 'auth_ok' || m.type === 'session_init'));
      assert.deepEqual(effectSnapshot(), before, 'old WS identity has no business effects');
      assert.ok(!logs.includes(old), 'retired host credential absent from logs');
    });
    assert.ok(!logs.includes(token), 'host credential absent from Core logs');
  } finally {
    for (const ws of sockets) ws.terminate();
    for (const child of children) await stop(child);
    fs.writeFileSync(path.join(dir, 'core.log'), logs);
    t.diagnostic(`Isolated artifacts: ${dir}; server manifest sha256=${hash(JSON.stringify(copied))}`);
  }
});
