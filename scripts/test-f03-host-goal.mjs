import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { createRunStore, createRunRecord } from '../server/run-store.mjs';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(fn) { for (let i = 0; i < 400; i++) { const value = await fn(); if (value) return value; await sleep(25); } throw Error('fixture timeout'); }
async function freePort() { const s = net.createServer(); await new Promise(resolve => s.listen(0, '127.0.0.1', resolve)); const n = s.address().port; await new Promise(resolve => s.close(resolve)); return n; }
test('Core Goal verifier applies host task boundaries before command dispatch', { timeout: 30000 }, async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-f03-goal-')));
  const home = path.join(root, 'home'); const tmp = path.join(root, 'tmp'); const work = path.join(root, 'work');
  for (const dir of [home, tmp, work]) fs.mkdirSync(dir);
  const store = createRunStore(path.join(home, '.cortex'));
  for (const [id, mode, command, blockedCommands] of [
    ['allowed', 'full', 'echo permitted > allowed.txt', []],
    ['no-shell', 'no_shell', 'echo prohibited > denied.txt', []],
    ['blocked-command', 'custom', 'echo prohibited > denied2.txt', ['echo']],
  ]) {
    const criteria = [{ id: `criterion-${id}`, type: 'command', description: 'synthetic command', command }];
    const run = createRunRecord({ id, mode: 'goal', prompt: 'synthetic', profileId: 'default', sessionId: `session-${id}`, workspacePath: work, goalExecutionScope: { permissionMode: 'full', workspacePath: fs.realpathSync(work) }, successCriteria: criteria });
    store.createRun({ ...run, status: 'paused', executionPolicy: { boundary: { toolMode: mode, blockedCommands }, revision: 'fixture' }, goal: { ...run.goal, status: 'paused', successCriteria: criteria }, plan: { id: `plan-${id}`, version: 1, acceptance: criteria, tasks: [{ id: 'done', title: 'done', status: 'completed', dependsOn: [], attempts: 1 }] } });
  }
  const port = await freePort(); const base = `http://127.0.0.1:${port}`;
  const core = spawn(process.execPath, ['server/cortex-core.mjs'], { cwd: process.cwd(), env: { PATH: process.env.PATH, HOME: home, TMPDIR: tmp, CORTEX_PORT: String(port), CORTEX_WORKSPACE: work, CORTEX_NODE_BIN: process.execPath, CORTEX_KANBAN_AUTOSTART: '0' }, stdio: 'ignore' });
  try {
    const tokenFile = path.join(home, '.cortex/runtime/workbench-ui.token'); await waitFor(() => fs.existsSync(tokenFile)); const secret = fs.readFileSync(tokenFile, 'utf8').trim();
    const headers = { 'Content-Type': 'application/json', 'X-Cortex-UI-Secret': secret };
    for (const id of ['allowed', 'no-shell', 'blocked-command']) {
      const response = await fetch(`${base}/api/runs/${id}/resume?profile=default`, { method: 'POST', headers, body: '{}' }); assert.equal(response.status, 200, await response.text());
      const result = await waitFor(async () => { const r = await fetch(`${base}/api/runs/${id}?profile=default`, { headers }); const body = await r.json(); return body.run && ['completed', 'blocked', 'failed'].includes(body.run.status) && body.run; });
      if (id === 'allowed' && process.platform === 'darwin') { assert.equal(result.status, 'completed'); assert.equal(fs.readFileSync(path.join(work, 'allowed.txt'), 'utf8').trim(), 'permitted'); }
      else { assert.equal(result.status, 'blocked'); assert.equal((result.verificationActions || []).length, 0); }
    }
    if (process.platform !== 'darwin') assert.equal(fs.existsSync(path.join(work, 'allowed.txt')), false);
    assert.equal(fs.existsSync(path.join(work, 'denied.txt')), false); assert.equal(fs.existsSync(path.join(work, 'denied2.txt')), false);
  } finally { core.kill('SIGTERM'); await Promise.race([new Promise(resolve => core.once('exit', resolve)), sleep(3000)]); if (core.exitCode === null && core.signalCode === null) core.kill('SIGKILL'); }
});
