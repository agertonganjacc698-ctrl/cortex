import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';
import { createSandboxFileOperations } from '../server/tool-file-ops.mjs';
import { createSubagentStore } from '../server/subagent-store.mjs';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(fn) { for (let i = 0; i < 400; i++) { const value = fn(); if (value) return value; await sleep(25); } throw Error('fixture timeout'); }
async function freePort() { const s = net.createServer(); await new Promise(resolve => s.listen(0, '127.0.0.1', resolve)); const n = s.address().port; await new Promise(resolve => s.close(resolve)); return n; }

test('Core binds sandbox to host scope, rejects a forged child cwd, and waits for clear ACK', { timeout: 30000 }, async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-f03-host-')));
  const home = path.join(root, 'home'); const tmp = path.join(root, 'tmp');
  const work = path.join(root, 'work'); const other = path.join(root, 'other');
  for (const dir of [home, tmp, work, other]) fs.mkdirSync(dir);
  const log = path.join(home, 'engine.jsonl'); const engine = path.join(home, 'engine.mjs'); const release = path.join(home, 'release');
  fs.writeFileSync(engine, `import fs from 'node:fs'; import readline from 'node:readline';\nconst log=o=>fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(o)+'\\n'); const out=o=>process.stdout.write(JSON.stringify(o)+'\\n'); let scope; log({kind:'init',config:JSON.parse(process.env.CORTEX_SANDBOX_CONFIG),module:process.env.CORTEX_SANDBOX_MODULE}); readline.createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);if(m.type==='cortex_set_turn_scope'){scope=m;log({kind:'set',turn:m.turnId,readOnly:m.sandboxReadOnly,token:m.internalToken});out({type:'response',command:m.type,id:m.id,success:true,data:{turnId:m.turnId}})}else if(m.type==='cortex_clear_turn_scope'){log({kind:'clear',turn:m.turnId}); setTimeout(()=>out({type:'response',command:m.type,id:m.id,success:true,data:{turnId:m.turnId}}),100)}else if(m.type==='prompt'){log({kind:'prompt',turn:scope.turnId}); const t=setInterval(()=>{if(!fs.existsSync(${JSON.stringify(release)}))return;fs.unlinkSync(${JSON.stringify(release)});clearInterval(t);out({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'ok'}]}});out({type:'agent_settled'})},15)}});`);
  const port = await freePort(); const base = `http://127.0.0.1:${port}`;
  const core = spawn(process.execPath, ['server/cortex-core.mjs'], { cwd: process.cwd(), env: { PATH: process.env.PATH, HOME: home, TMPDIR: tmp, CORTEX_PORT: String(port), CORTEX_WORKSPACE: work, CORTEX_ENGINE_ENTRY: engine, CORTEX_NODE_BIN: process.execPath, CORTEX_KANBAN_AUTOSTART: '0' }, stdio: 'ignore' });
  let ws; let managedBase;
  try {
    const tokenFile = path.join(home, '.cortex/runtime/workbench-ui.token'); await waitFor(() => fs.existsSync(tokenFile)); const secret = fs.readFileSync(tokenFile, 'utf8').trim();
    ws = new WebSocket(base.replace('http:', 'ws:') + '/agent', { headers: { 'X-Cortex-UI-Secret': secret } });
    const events = []; ws.on('message', data => { try { events.push(JSON.parse(String(data))); } catch {} });
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); }); await waitFor(() => events.some(x => x.type === 'session_init'));
    const rows = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : [];
    const prompt = id => ws.send(JSON.stringify({ type: 'prompt', profile: 'default', sessionId: 'f03-session', workspacePath: work, runId: id, prompt: 'synthetic', model: { provider: 'fake', modelId: 'fake' }, approvalMode: 'smart' }));
    prompt('f03-first'); await waitFor(() => rows().some(x => x.kind === 'prompt'));
    const init = rows().find(x => x.kind === 'init'); managedBase = path.dirname(path.dirname(init.module));
    assert.equal(init.config.interactive, true); assert.equal(init.config.initialBoundary, null); assert.equal(init.config.initialReadOnly, true);
    assert.equal(init.config.workspace, fs.realpathSync(work)); assert.equal(init.config.profileId, 'default'); assert.equal(init.config.sessionId, 'f03-session');
    assert.ok(!init.config.scratch.startsWith(home + '/')); assert.equal(init.config.nodePath, fs.realpathSync(process.execPath));
    const ops = createSandboxFileOperations(() => ({ ...init.config, turnId: 'f03-first', readOnly: false }));
    const file = path.join(work, 'sandbox.txt');
    if (process.platform === 'darwin') {
      await ops.writeFile(file, 'synthetic');
      assert.equal(String(await ops.readFile(file)), 'synthetic');
      await assert.rejects(ops.readFile(path.join(home, '.cortex/runtime/workbench-ui.token')));
    } else {
      await assert.rejects(ops.writeFile(file, 'synthetic'), /macOS/);
      assert.equal(fs.existsSync(file), false);
    }
    const first = rows().find(x => x.kind === 'set'); assert.equal(typeof first.readOnly, 'boolean');
    const issue = cwd => fetch(base + '/api/internal/subagent-lease', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Cortex-Tool-Token': first.token }, body: JSON.stringify({ action: 'issue', taskId: 'sub-1', attempt: 1, cwd }) });
    assert.equal((await issue(other)).status, 403);
    const accepted = await issue(work); assert.equal(accepted.status, 200); const child = await accepted.json(); const childConfig = JSON.parse(child.sandboxEnv.CORTEX_SANDBOX_CONFIG);
    assert.equal(childConfig.workspace, fs.realpathSync(work)); assert.equal(childConfig.taskId, 'sub-1'); assert.equal(childConfig.attempt, 1); assert.notEqual(childConfig.generation, init.config.generation);
    const revoke = await fetch(base + '/api/internal/subagent-lease', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Cortex-Tool-Token': first.token }, body: JSON.stringify({ action: 'revoke', token: child.token }) }); assert.equal(revoke.status, 200);
    const worktreeRoot = path.join(home, '.cortex', 'subagents', 'worktrees'); const bindings = path.join(worktreeRoot, '.cortex-bindings'); const worktree = path.join(worktreeRoot, 'synthetic-worktree');
    fs.mkdirSync(bindings, { recursive: true }); fs.mkdirSync(worktree);
    const lineage = 'root-1'; const bindingTask = `sub-${crypto.createHash('sha256').update(`f03-session\0${lineage}`).digest('hex')}`;
    const scopeKey = crypto.createHash('sha256').update(`cortex-worktree-binding\0${1}\0default\0${bindingTask}`).digest('hex');
    fs.writeFileSync(path.join(bindings, `${scopeKey}.json`), JSON.stringify({ schemaVersion: 1, state: 'active', scopeKey, scope: { profileId: 'default', taskId: bindingTask }, repoRoot: work, worktreeRoot, worktreePath: worktree }));
    createSubagentStore(path.join(home, '.cortex')).create({ id: 'sub-worktree', sessionId: 'f03-session', rootId: lineage, status: 'running', isolation: 'worktree' });
    const worktreeLease = rootId => fetch(base + '/api/internal/subagent-lease', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Cortex-Tool-Token': first.token }, body: JSON.stringify({ action: 'issue', taskId: 'sub-worktree', attempt: 1, cwd: worktree, rootId }) });
    assert.equal((await worktreeLease('wrong-root')).status, 403);
    const bound = await worktreeLease(lineage); assert.equal(bound.status, 200); const boundBody = await bound.json();
    assert.equal(JSON.parse(boundBody.sandboxEnv.CORTEX_SANDBOX_CONFIG).managedWorktree, fs.realpathSync(worktree));
    await fetch(base + '/api/internal/subagent-lease', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Cortex-Tool-Token': first.token }, body: JSON.stringify({ action: 'revoke', token: boundBody.token }) });
    fs.writeFileSync(release, '1'); await waitFor(() => events.some(x => x.type === 'done' && x.runId === 'f03-first'));
    prompt('f03-second'); await waitFor(() => rows().filter(x => x.kind === 'prompt').length === 2);
    const entries = rows(); assert.ok(entries.findIndex(x => x.kind === 'clear') < entries.findIndex(x => x.kind === 'set' && x.turn === 'f03-second'));
    fs.writeFileSync(release, '1'); await waitFor(() => events.some(x => x.type === 'done' && x.runId === 'f03-second'));
    const rejected = new WebSocket(base.replace('http:', 'ws:') + '/agent', { headers: { 'X-Cortex-UI-Secret': secret } });
    const rejectedEvents = []; rejected.on('message', data => { try { rejectedEvents.push(JSON.parse(String(data))); } catch {} });
    await new Promise((resolve, reject) => { rejected.once('open', resolve); rejected.once('error', reject); });
    await waitFor(() => rejectedEvents.some(x => x.type === 'session_init'));
    rejected.send(JSON.stringify({ type: 'prompt', profile: 'default', sessionId: 'install-overlap', workspacePath: process.cwd(), runId: 'overlap', prompt: 'synthetic', model: { provider: 'fake', modelId: 'fake' }, approvalMode: 'smart' }));
    await waitFor(() => rejectedEvents.some(x => x.type === 'error' && /安装目录重叠/.test(x.message || '')));
    assert.equal(rows().filter(x => x.kind === 'init').length, 1, 'overlapping source must not start an engine');
    rejected.terminate();
  } finally {
    ws?.terminate();
    if (managedBase) await waitFor(() => !fs.existsSync(managedBase));
    core.kill('SIGTERM'); await Promise.race([new Promise(resolve => core.once('exit', resolve)), sleep(3000)]); if (core.exitCode === null && core.signalCode === null) core.kill('SIGKILL');
  }
});
