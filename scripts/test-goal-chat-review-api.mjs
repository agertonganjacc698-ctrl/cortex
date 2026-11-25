import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { createRunRecord, createRunStore } from '../server/run-store.mjs';

test('scoped manual review persists approval or rejection in an isolated Core', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-chat-review-'));
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace);
  const store = createRunStore(path.join(dir, '.cortex'));
  for (const id of ['approve', 'reject']) {
    const run = createRunRecord({ id, mode: 'goal', prompt: id, sessionId: `session-${id}`, profileId: 'default', workspacePath: workspace });
    store.createRun({ ...run, status: 'awaiting_review', goal: { ...run.goal, status: 'awaiting_review' },
      verification: { status: 'manual', checks: [{ id: 'manual', description: '确认交付', type: 'manual', status: 'manual' }], passed: 0, failed: 0, manual: 1, blocked: 0 } });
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
  try {
    let ready = false;
    for (let i = 0; i < 100 && !ready; i++) {
      try { ready = (await fetch(`${base}/health`)).ok; } catch {}
      if (!ready) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(ready, 'isolated Core starts');
    for (const [id, approved, expected] of [['approve', true, 'completed'], ['reject', false, 'blocked']]) {
      const response = await fetch(`${base}/api/runs/${id}/review?profile=default`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ approved, note: '检查结果' }),
      });
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.run.status, expected);
      assert.equal(result.run.verification.checks[0].status, approved ? 'passed' : 'failed');
      if (!approved) assert.equal(result.run.stopReason.code, 'manual_rejected');
      const readback = await fetch(`${base}/api/runs?sessionId=session-${id}&profile=default`).then((r) => r.json());
      assert.equal(readback.runs[0].status, expected);
    }
  } finally {
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 1500))]);
    if (child.exitCode === null) child.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
