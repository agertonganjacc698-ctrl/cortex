import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRunRecord, createRunStore } from '../server/run-store.mjs';
import { registerTestCore, testCoreFetch } from './test-support/core-auth.mjs';

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
async function health(base) {
  for (let i = 0; i < 100; i++) {
    try { if ((await testCoreFetch(`${base}/api/health`)).ok) return; } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Core startup timed out');
}

test('Core restart preserves unknown and authenticated review binds scope and version', { timeout: 30000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-f06-core-'));
  const workspace = path.join(home, 'workspace'); fs.mkdirSync(workspace);
  const store = createRunStore(path.join(home, '.cortex'));
  const record = createRunRecord({ mode: 'goal', prompt: 'fixture', sessionId: 'session-a', workspacePath: workspace });
  record.profileId = 'default'; record.status = 'running';
  record.plan = { version: 1, tasks: [{ id: 'task-1', title: 'synthetic write', description: 'write', status: 'running', attempts: 1,
    action: { id: 'action-1', attempt: 1, status: 'running', effect: 'unknown' } }] };
  store.createRun(record);
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  registerTestCore(base, home);
  const launch = () => spawn(process.execPath, ['server/cortex-core.mjs'], { cwd: process.cwd(),
    env: { ...process.env, HOME: home, USERPROFILE: home, PORT: String(port), CORTEX_PORT: String(port),
      CORTEX_WORKSPACE: workspace, CORTEX_KANBAN_AUTOSTART: '0' }, stdio: ['ignore', 'ignore', 'pipe'] });
  let core = launch();
  const stop = async () => { if (core.exitCode !== null) return; core.kill('SIGTERM'); await once(core, 'exit'); };
  const get = async () => (await (await testCoreFetch(`${base}/api/runs/${record.id}?profile=default`)).json()).run;
  const post = (body, profile = 'default') => testCoreFetch(`${base}/api/runs/${record.id}/effects/review?profile=${profile}`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    await health(base);
    let recovered = await get();
    assert.equal(recovered.status, 'paused');
    assert.equal(recovered.plan.tasks[0].action.effect, 'unknown');
    const body = { sessionId: 'session-a', taskId: 'task-1', actionId: 'action-1', attempt: 1,
      planVersion: 1, goalVersion: 1, resolution: 'not_applied' };
    const unauthorized = await globalThis.fetch(`${base}/api/runs/${record.id}/effects/review?profile=default`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(unauthorized.status, 401);
    assert.equal((await post({ ...body, sessionId: 'wrong' })).status, 409);
    assert.equal((await post({ ...body, attempt: 2 })).status, 409);
    assert.equal((await post({ ...body, planVersion: 2 })).status, 409);
    assert.equal((await post({ ...body, resolution: 'uncertain' })).status, 200);
    await stop(); core = launch(); await health(base);
    recovered = await get();
    assert.equal(recovered.plan.tasks[0].action.effect, 'unknown');
    assert.equal((await post(body)).status, 200);
    const reconciled = await get();
    assert.equal(reconciled.status, 'paused');
    assert.equal(reconciled.plan.tasks[0].status, 'pending');
    assert.equal((await post(body)).status, 409);
  } finally { await stop(); }
});
