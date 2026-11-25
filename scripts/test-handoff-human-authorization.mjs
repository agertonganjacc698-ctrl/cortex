import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createProfileHandoffStore } from '../server/profile-handoff.mjs';

test('desktop human handoff writes require host identity, source role and current state', { timeout: 30000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-human-handoff-'));
  const workspace = path.join(home, 'workspace');
  fs.mkdirSync(workspace);
  const store = createProfileHandoffStore({ stateDir: path.join(home, '.cortex') });
  const created = store.createHandoff({ fromProfileId: 'default', toProfileId: 'beta', title: 'Synthetic', briefing: 'Test handoff' });
  store.markRunning(created.id);
  const waiting = store.submitWorkerReport(created.id, { attemptId: created.attemptId, status: 'blocked', humanQuestion: 'Confirm?' });
  const socket = net.createServer();
  await new Promise((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  const core = spawn(process.execPath, ['server/cortex-core.mjs'], { env: { ...process.env, HOME: home, USERPROFILE: home, CORTEX_WORKSPACE: workspace, PORT: String(port), CORTEX_PORT: String(port), CORTEX_KANBAN_AUTOSTART: '0' }, stdio: 'ignore' });
  const base = `http://127.0.0.1:${port}`;
  const post = async (route, body, secret) => {
    const res = await fetch(`${base}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(secret ? { 'X-Cortex-UI-Secret': secret } : {}) }, body: JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  try {
    let ready = false;
    for (let i = 0; i < 100; i++) { try { if ((await fetch(`${base}/health`)).ok) { ready = true; break; } } catch {} await delay(100); }
    assert.ok(ready, 'isolated Core started');
    assert.equal((await post('/api/profiles', { id: 'beta', name: 'Beta' })).status, 200);
    const secret = fs.readFileSync(path.join(home, '.cortex/runtime/workbench-ui.token'), 'utf8').trim();
    const body = { profile: 'default', handoffId: created.id, attemptId: created.attemptId, questionId: waiting.pendingHumanQuestion.id, answer: 'Confirmed' };
    const before = fs.readFileSync(store.mailboxPath, 'utf8');
    assert.equal((await post('/api/handoffs/answer', body)).status, 401);
    assert.equal((await post('/api/handoffs/answer', { ...body, profile: 'beta' }, secret)).status, 403);
    assert.equal((await post('/api/handoffs/answer', { ...body, profile: '' }, secret)).status, 403);
    assert.equal((await post('/api/handoffs/answer', { ...body, attemptId: 'old' }, secret)).status, 409);
    assert.equal(fs.readFileSync(store.mailboxPath, 'utf8'), before);
    assert.equal((await post('/api/handoffs/answer', body, secret)).status, 200);
    assert.equal(store.get(created.id).humanResponses[0].answer, 'Confirmed');
    store.submitWorkerReport(created.id, { attemptId: created.attemptId, status: 'ready', summary: 'Ready' });
    const review = { profile: 'default', handoffId: created.id, attemptId: created.attemptId, verdict: 'PASS' };
    const beforeReview = fs.readFileSync(store.mailboxPath, 'utf8');
    assert.equal((await post('/api/handoffs/review', review)).status, 401);
    assert.equal((await post('/api/handoffs/review', { ...review, profile: 'beta' }, secret)).status, 403);
    assert.equal((await post('/api/handoffs/review', { ...review, attemptId: 'old' }, secret)).status, 409);
    assert.equal(fs.readFileSync(store.mailboxPath, 'utf8'), beforeReview);
    assert.equal((await post('/api/handoffs/review', { ...review, verdict: 'FAIL' }, secret)).status, 200);
    const retry = store.markRunning(created.id, { startNewAttempt: true });
    store.submitWorkerReport(created.id, { attemptId: retry.attemptId, status: 'ready', summary: 'Revised' });
    const beforeStale = fs.readFileSync(store.mailboxPath, 'utf8');
    assert.equal((await post('/api/handoffs/review', review, secret)).status, 409);
    assert.equal(fs.readFileSync(store.mailboxPath, 'utf8'), beforeStale);
    const currentReview = { ...review, attemptId: retry.attemptId };
    assert.equal((await post('/api/handoffs/review', currentReview, secret)).status, 200);
    assert.equal(store.get(created.id).review.verdict, 'PASS');
    const after = fs.readFileSync(store.mailboxPath, 'utf8');
    assert.equal((await post('/api/handoffs/review', currentReview, secret)).status, 409);
    assert.equal(fs.readFileSync(store.mailboxPath, 'utf8'), after);
  } finally {
    core.kill('SIGTERM');
    await new Promise((resolve) => core.once('exit', resolve));
    fs.rmSync(home, { recursive: true, force: true });
  }
});
