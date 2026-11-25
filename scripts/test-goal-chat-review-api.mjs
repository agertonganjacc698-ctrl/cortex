import test from 'node:test';
import { registerTestCore, testCoreFetch as fetch, testCoreHeaders } from './test-support/core-auth.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createRunRecord, createRunStore } from '../server/run-store.mjs';

test('scoped manual review persists approval or rejection in an isolated Core', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-chat-review-'));
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace);
  const store = createRunStore(path.join(dir, '.cortex'));
  for (const id of ['approve', 'reject', 'stale', 'partial', 'race', 'same-time']) {
    const run = createRunRecord({ id, mode: 'goal', prompt: id, sessionId: `session-${id}`, profileId: 'default', workspacePath: workspace });
    store.createRun({ ...run, status: 'awaiting_review', goal: { ...run.goal, version: 2, status: 'awaiting_review' },
      plan: { id: 'plan', version: 2, tasks: [], acceptance: [] },
      verification: { at: '2026-11-26T00:00:00.000Z', status: 'manual', checks: [{ id: 'manual', description: '确认交付', type: 'manual', status: 'manual' }, ...(id === 'partial' ? [{ id: 'second', description: '第二项', type: 'manual', status: 'manual' }] : [])], passed: 0, failed: 0, manual: id === 'partial' ? 2 : 1, blocked: 0 } });
  }
  const port = await new Promise((resolve, reject) => {
    const socket = net.createServer();
    socket.on('error', reject);
    socket.listen(0, '127.0.0.1', () => { const port = socket.address().port; socket.close(() => resolve(port)); });
  });
  const child = spawn(process.execPath, ['server/cortex-core.mjs'], {
    cwd: process.cwd(), env: { ...process.env, HOME: dir, CORTEX_PORT: String(port), CORTEX_WORKSPACE: workspace, CORTEX_DASHBOARD: '0', CORTEX_ALLOW_MULTI: '1' }, stdio: 'ignore',
  });
  const base = `http://127.0.0.1:${port}`;
  registerTestCore(base, dir);
  try {
    let ready = false;
    for (let i = 0; i < 100 && !ready; i++) {
      try { ready = (await fetch(`${base}/health`)).ok; } catch {}
      if (!ready) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(ready, 'isolated Core starts');
    for (const [id, approved, expected] of [['approve', true, 'completed'], ['reject', false, 'blocked']]) {
      const current = (await fetch(`${base}/api/runs/${id}?profile=default`).then((r) => r.json())).run;
      const response = await fetch(`${base}/api/runs/${id}/review?profile=default`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ approved, note: '检查结果', goalVersion: current.goal.version, planVersion: current.plan.version, verification: current.verification }),
      });
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.run.status, expected);
      assert.equal(result.run.verification.checks[0].status, approved ? 'passed' : 'failed');
      if (!approved) assert.equal(result.run.stopReason.code, 'manual_rejected');
      const readback = await fetch(`${base}/api/runs?sessionId=session-${id}&profile=default`).then((r) => r.json());
      assert.equal(readback.runs[0].status, expected);
    }
    const read = async (id) => (await fetch(`${base}/api/runs/${id}?profile=default`).then((r) => r.json())).run;
    const binding = (run) => ({ approved: true, note: '确认', goalVersion: run.goal.version, planVersion: run.plan.version, verification: run.verification });
    const post = (id, body) => fetch(`${base}/api/runs/${id}/review?profile=default`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const stale = await read('stale');
    assert.equal((await post('stale', { approved: true, note: '旧客户端' })).status, 409);
    assert.equal((await post('stale', { ...binding(stale), goalVersion: 1, planVersion: 1 })).status, 409);
    assert.equal((await read('stale')).status, 'awaiting_review');

    // Keep one partial review body open while another review commits.
    const partial = await read('partial');
    const partialPayload = JSON.stringify({ ...binding(partial), criterionIds: ['second'] });
    const partialPending = http.request(`${base}/api/runs/partial/review?profile=default`, {
      method: 'POST', headers: testCoreHeaders(base, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(partialPayload) }),
    });
    const partialResult = new Promise((resolve, reject) => {
      partialPending.on('response', (response) => { response.resume(); response.on('end', () => resolve(response.statusCode)); });
      partialPending.on('error', reject);
    });
    partialPending.write(partialPayload.slice(0, 1));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal((await post('partial', { ...binding(partial), criterionIds: ['manual'] })).status, 200);
    partialPending.end(partialPayload.slice(1));
    assert.equal(await partialResult, 409);
    assert.equal((await post('partial', { ...binding(partial), criterionIds: ['second'] })).status, 409);
    const afterPartial = await read('partial');
    assert.deepEqual(afterPartial.verification.checks.map((c) => c.status), ['passed', 'manual']);
    assert.equal((await post('partial', { ...binding(afterPartial), criterionIds: ['second'] })).status, 200);
    assert.equal((await read('partial')).status, 'completed');

    // Change check evidence without changing the versions or timestamp.
    const sameTime = await read('same-time');
    store.updateRun('same-time', { verification: { ...sameTime.verification, checks: [{ ...sameTime.verification.checks[0], actual: '更新的证据' }] } });
    const sameTimeCurrent = await read('same-time');
    assert.equal(sameTimeCurrent.verification.at, sameTime.verification.at);
    assert.equal(sameTimeCurrent.goal.version, sameTime.goal.version);
    assert.equal(sameTimeCurrent.plan.version, sameTime.plan.version);
    assert.equal((await post('same-time', binding(sameTime))).status, 409);
    assert.equal((await read('same-time')).verification.checks[0].actual, '更新的证据');

    // Hold the review request body open while a goal edit changes the state
    // and versions; the pending request must not commit its earlier snapshot.
    const before = await read('race');
    const payload = JSON.stringify(binding(before));
    const pending = http.request(`${base}/api/runs/race/review?profile=default`, {
      method: 'POST', headers: testCoreHeaders(base, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
    });
    const result = new Promise((resolve, reject) => {
      pending.on('response', (response) => { response.resume(); response.on('end', () => resolve(response.statusCode)); });
      pending.on('error', reject);
    });
    pending.write(payload.slice(0, 1));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const edited = await fetch(`${base}/api/runs/race/goal?profile=default`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ goalDescription: '新版目标' }) });
    assert.equal(edited.status, 200);
    pending.end(payload.slice(1));
    assert.equal(await result, 409);
    const afterRace = await read('race');
    assert.equal(afterRace.status, 'paused');
    assert.equal(afterRace.goal.version, 3);
    assert.equal(afterRace.verification, null);
  } finally {
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 1500))]);
    if (child.exitCode === null) child.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
