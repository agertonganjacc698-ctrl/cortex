import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(fn) { for (let i = 0; i < 200; i++) { const result = fn(); if (result) return result; await pause(30); } throw Error('fixture timed out'); }
async function port() { const server = net.createServer(); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); const n = server.address().port; await new Promise(resolve => server.close(resolve)); return n; }
test('Core rejects corrupt state and preserves backup, Bot data and tombstones', { timeout: 30000 }, async () => {
  const fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-f05-core-')));
  const home = path.join(fixture, 'home'), workspace = path.join(fixture, 'work'), tmp = path.join(fixture, 'tmp');
  for (const dir of [home, workspace, tmp]) fs.mkdirSync(dir);
  const state = path.join(home, '.cortex'); fs.mkdirSync(state);
  const engine = path.join(home, 'engine.mjs');
  fs.writeFileSync(engine, `import readline from 'node:readline'; const out=x=>process.stdout.write(JSON.stringify(x)+'\\n'); readline.createInterface({input:process.stdin}).on('line',l=>{const m=JSON.parse(l); if(m.type==='cortex_set_turn_scope') out({type:'response',command:m.type,id:m.id,success:true,data:{turnId:m.turnId}});});`);
  const n = await port(), base = `http://127.0.0.1:${n}`;
  const env = { PATH: process.env.PATH, HOME: home, TMPDIR: tmp, CORTEX_PORT: String(n), CORTEX_WORKSPACE: workspace, CORTEX_ENGINE_ENTRY: engine, CORTEX_NODE_BIN: process.execPath, CORTEX_KANBAN_AUTOSTART: '0' };
  const core = spawn(process.execPath, ['server/cortex-core.mjs'], { cwd: process.cwd(), env, stdio: 'ignore' }); let ws;
  try {
    await waitFor(() => fs.existsSync(path.join(state, 'runtime/workbench-ui.token')));
    const secret = fs.readFileSync(path.join(state, 'runtime/workbench-ui.token'), 'utf8').trim();
    const headers = { 'X-Cortex-UI-Secret': secret, 'Content-Type': 'application/json' };
    const request = (method, body) => fetch(`${base}/api/conversations`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
    let response = await request('GET'); assert.equal(response.status, 200); assert.deepEqual((await response.json()).sessions, []);
    const file = path.join(state, 'conversations.json');
    const original = { sessions: [{ id: 'old', messages: [] }, { id: 'bot-synthetic', messages: [{ id: 'm' }] }], activeSessionId: 'old', deletedSessions: { removed: Date.now() }, deletedProjects: { project: Date.now() }, future: { preserved: true } };
    fs.writeFileSync(file, JSON.stringify(original));
    response = await request('PUT', { sessions: [{ id: 'new', messages: [] }], activeSessionId: 'new' }); assert.equal(response.status, 200);
    let stored = JSON.parse(fs.readFileSync(file)); assert.ok(stored.sessions.some(x => x.id === 'bot-synthetic')); assert.ok(stored.deletedSessions.removed); assert.ok(stored.deletedProjects.project); assert.deepEqual(stored.future, { preserved: true });
    assert.deepEqual(JSON.parse(fs.readFileSync(`${file}.bak`)), original);
    const goodBackup = fs.readFileSync(`${file}.bak`, 'utf8');
    fs.writeFileSync(file, '{damaged');
    for (const method of ['GET', 'PUT']) {
      response = await request(method, method === 'PUT' ? { sessions: [] } : undefined);
      assert.equal(response.status, 500); assert.equal((await response.json()).code, 'JSON_STATE_CORRUPT');
      assert.equal(fs.readFileSync(file, 'utf8'), '{damaged'); assert.equal(fs.readFileSync(`${file}.bak`, 'utf8'), goodBackup);
    }
    fs.writeFileSync(file, '[]'); response = await request('PUT', { sessions: [] }); assert.equal(response.status, 500); assert.equal((await response.json()).code, 'JSON_STATE_INVALID'); assert.equal(fs.readFileSync(file, 'utf8'), '[]');
    fs.writeFileSync(file, JSON.stringify(original)); fs.unlinkSync(`${file}.bak`); fs.mkdirSync(`${file}.bak`);
    response = await request('PUT', { sessions: [] }); assert.equal(response.status, 500); assert.equal((await response.json()).code, 'JSON_STATE_WRITE_FAILED'); assert.deepEqual(JSON.parse(fs.readFileSync(file)), original);
    const runs = path.join(state, 'runs.json'); fs.writeFileSync(runs, '{broken-runs');
    response = await fetch(`${base}/api/runs?profile=default`, { headers });
    assert.equal(response.status, 500); assert.equal((await response.json()).code, 'JSON_STATE_CORRUPT');
    response = await fetch(`${base}/api/runs?profile=default`, { method: 'POST', headers, body: JSON.stringify({ prompt: 'synthetic', sessionId: 'x' }) });
    assert.equal(response.status, 500); assert.equal((await response.json()).code, 'JSON_STATE_CORRUPT');
    assert.equal(fs.readFileSync(runs, 'utf8'), '{broken-runs');
    const map = path.join(state, 'session-map.json'); fs.writeFileSync(map, '{broken-map');
    ws = new WebSocket(base.replace('http:', 'ws:') + '/agent', { headers: { 'X-Cortex-UI-Secret': secret } });
    const events = []; ws.on('message', data => { try { events.push(JSON.parse(String(data))); } catch {} });
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    await waitFor(() => events.some(x => x.type === 'session_init'));
    ws.send(JSON.stringify({ type: 'prompt', profile: 'default', sessionId: 'map-session', workspacePath: workspace, runId: 'map-failure', prompt: 'synthetic', model: { provider: 'fake', modelId: 'fake' }, approvalMode: 'smart' }));
    await waitFor(() => events.some(x => x.type === 'error' && /JSON_STATE_CORRUPT|状态文件/.test(x.message || '')));
    assert.equal(fs.readFileSync(map, 'utf8'), '{broken-map');
  } finally {
    ws?.terminate(); core.kill('SIGTERM'); await Promise.race([new Promise(resolve => core.once('exit', resolve)), pause(3000)]); if (core.exitCode === null && core.signalCode === null) core.kill('SIGKILL');
  }
});

test('Core produces session keys and resumes only the exact window mapping', { timeout: 30000 }, async () => {
  const fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-f05-map-')));
  const home = path.join(fixture, 'home'), workspace = path.join(fixture, 'work'), tmp = path.join(fixture, 'tmp');
  for (const dir of [home, workspace, tmp]) fs.mkdirSync(dir);
  const state = path.join(home, '.cortex'); fs.mkdirSync(state);
  const engine = path.join(home, 'engine.mjs'), log = path.join(home, 'engine-args.jsonl');
  fs.writeFileSync(engine, `import fs from 'node:fs'; import path from 'node:path'; import readline from 'node:readline';
  const arg=n=>process.argv.includes(n)?process.argv[process.argv.indexOf(n)+1]:null;
  const file=arg('--session')||path.join(arg('--session-dir'),'test-session.jsonl'); fs.writeFileSync(file,'fixture');
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({session:arg('--session'), file})+'\\n');
  const out=x=>process.stdout.write(JSON.stringify(x)+'\\n');
  readline.createInterface({input:process.stdin}).on('line',l=>{const m=JSON.parse(l);
  if(m.type==='cortex_set_turn_scope')out({type:'response',command:m.type,id:m.id,success:true,data:{turnId:m.turnId}});
  else if(m.type==='get_state')out({type:'response',command:m.type,id:m.id,success:true,data:{sessionFile:file}});
  else if(m.type==='prompt'){out({type:'response',command:m.type,id:m.id,success:true});out({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'fixture'}]}});out({type:'agent_settled'});}});`);
  const n = await port(), base = `http://127.0.0.1:${n}`;
  const env = { PATH: process.env.PATH, HOME: home, TMPDIR: tmp, CORTEX_PORT: String(n), CORTEX_WORKSPACE: workspace, CORTEX_ENGINE_ENTRY: engine, CORTEX_NODE_BIN: process.execPath, CORTEX_KANBAN_AUTOSTART: '0' };
  const core = spawn(process.execPath, ['server/cortex-core.mjs'], { cwd: process.cwd(), env, stdio: 'ignore' });
  const sockets = [];
  try {
    await waitFor(() => fs.existsSync(path.join(state, 'runtime/workbench-ui.token')));
    const secret = fs.readFileSync(path.join(state, 'runtime/workbench-ui.token'), 'utf8').trim();
    const run = async (windowId, runId) => {
      const ws = new WebSocket(base.replace('http:', 'ws:') + '/agent', { headers: { 'X-Cortex-UI-Secret': secret } }); sockets.push(ws);
      const events = []; ws.on('message', d => { try { events.push(JSON.parse(String(d))); } catch {} });
      await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
      await waitFor(() => events.some(x => x.type === 'session_init'));
      ws.send(JSON.stringify({ type: 'prompt', profile: 'default', sessionId: 'mapping', windowId, workspacePath: workspace, runId, prompt: 'synthetic', model: { provider: 'fake', modelId: 'fake' }, approvalMode: 'smart' }));
      await waitFor(() => events.some(x => x.type === 'done' && x.runId === runId));
      await waitFor(() => fs.existsSync(path.join(state, 'session-map.json')));
      ws.close(); await pause(250);
    };
    await run('window-a', 'first');
    const map = JSON.parse(fs.readFileSync(path.join(state, 'session-map.json')));
    const exact = `mapping::window-a::${workspace}::standalone`, stable = `mapping::${workspace}::standalone`;
    assert.ok(map[exact]); assert.equal(map[exact], map[stable]);
    await run('window-a', 'second');
    const rows = () => fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(rows()[1].session, map[exact]);
    await run('window-b', 'third');
    assert.equal(rows()[2].session, null, 'other window must not resume stable alias');
  } finally {
    for (const ws of sockets) ws.terminate(); core.kill('SIGTERM'); await Promise.race([new Promise(resolve => core.once('exit', resolve)), pause(3000)]); if (core.exitCode === null && core.signalCode === null) core.kill('SIGKILL');
  }
});
