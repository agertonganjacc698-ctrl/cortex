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

test('replanning cannot erase an unresolved effect through revise or clarify', { timeout: 20000 }, async () => {
  const fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-f06-replan-')));
  const home = path.join(fixture, 'home'), workspace = path.join(fixture, 'workspace'), tmp = path.join(fixture, 'tmp');
  for (const dir of [home, workspace, tmp]) fs.mkdirSync(dir);
  const engine = path.join(home, 'fake-engine.mjs');
  fs.writeFileSync(engine, 'setTimeout(() => process.exit(0), 500);\n');
  const store = createRunStore(path.join(home, '.cortex'));
  const run = createRunRecord({ mode: 'goal', prompt: 'synthetic write', sessionId: 'replan-chat', workspacePath: workspace });
  run.status = 'blocked';
  run.plan = { version: 1, tasks: [{ id: 'task-a', title: 'write once', status: 'failed', attempts: 1,
    action: { id: 'effect-a', attempt: 1, status: 'failed', effect: 'unknown' } }] };
  store.createRun(run);
  const commandRun = createRunRecord({ mode: 'goal', prompt: 'command', sessionId: 'command-chat', workspacePath: workspace });
  commandRun.status = 'blocked';
  commandRun.plan = { version: 1, tasks: [{ id: 'done', title: 'done', status: 'completed' }] };
  commandRun.verificationActions = [{ id: 'verify-a', criterionId: 'c1', attempt: 1, effect: 'unknown' }];
  store.createRun(commandRun);
  const cleanRun = createRunRecord({ mode: 'goal', prompt: 'safe revise', sessionId: 'safe-chat', workspacePath: workspace });
  cleanRun.status = 'blocked';
  cleanRun.plan = { version: 1, tasks: [{ id: 'safe', title: 'safe', status: 'pending' }] };
  store.createRun(cleanRun);
  const raceRun = createRunRecord({ mode: 'goal', prompt: 'race', sessionId: 'race-chat', workspacePath: workspace });
  raceRun.status = 'blocked';
  raceRun.plan = { version: 1, tasks: [{ id: 'race-task', title: 'race task', status: 'pending' }] };
  store.createRun(raceRun);
  const cleanCases = ['clarify', 'goal', 'plan'].map((kind) => {
    const item = createRunRecord({ mode: 'goal', prompt: `safe ${kind}`, sessionId: `safe-${kind}`, workspacePath: workspace });
    item.status = 'blocked';
    item.plan = { version: 1, tasks: [{ id: `task-${kind}`, title: 'safe', status: 'pending' }] };
    store.createRun(item);
    return { kind, item };
  });
  const listener = net.createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  registerTestCore(base, home);
  const child = spawn(process.execPath, ['server/cortex-core.mjs'], {
    env: { PATH: process.env.PATH, HOME: home, TMPDIR: tmp, CORTEX_PORT: String(port),
      CORTEX_WORKSPACE: workspace, CORTEX_ENGINE_ENTRY: engine, CORTEX_NODE_BIN: process.execPath, CORTEX_KANBAN_AUTOSTART: '0' },
    stdio: 'ignore',
  });
  try {
    let ready = false;
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(`${base}/api/health`)).ok) { ready = true; break; } } catch {}
      await new Promise(resolve => setTimeout(resolve, 60));
    }
    assert.ok(ready, 'Core must start');
    for (const action of ['revise', 'clarify']) {
      const response = await testCoreFetch(`${base}/api/runs/${run.id}/${action}?profile=default`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ feedback: 'change the plan' }),
      });
      assert.equal(response.status, 409, `${action} must require effect reconciliation first: ${await response.text()}`);
      const saved = store.getRun(run.id);
      assert.equal(saved.status, 'blocked');
      assert.equal(saved.plan.tasks[0].action.effect, 'unknown');
      assert.equal(saved.plan.tasks[0].action.id, 'effect-a');
    }
    for (const subject of [run, commandRun]) {
      for (const [method, action, body] of [
        ['POST', 'revise', { feedback: 'change' }],
        ['POST', 'clarify', { feedback: 'answer' }],
        ['PATCH', 'goal', { goalDescription: 'changed goal' }],
        ['PATCH', 'plan', { summary: 'changed plan' }],
      ]) {
        const response = await testCoreFetch(`${base}/api/runs/${subject.id}/${action}?profile=default`, {
          method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        });
        assert.equal(response.status, 409, `${subject.id} ${action}: ${await response.text()}`);
        assert.equal((await (await testCoreFetch(`${base}/api/runs/${subject.id}?profile=default`)).json()).run.plan.version, 1);
      }
    }
    assert.equal(store.getRun(commandRun.id).verificationActions[0].effect, 'unknown');
    const safe = await testCoreFetch(`${base}/api/runs/${cleanRun.id}/revise?profile=default`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ feedback: 'refine' }),
    });
    assert.equal(safe.status, 200, await safe.text());
    for (const { kind, item } of cleanCases) {
      const method = kind === 'clarify' ? 'POST' : 'PATCH';
      const body = kind === 'clarify' ? { feedback: 'clarify' } : kind === 'goal' ? { goalDescription: 'updated' } : { summary: 'updated' };
      const response = await testCoreFetch(`${base}/api/runs/${item.id}/${kind}?profile=default`, {
        method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      assert.equal(response.status, 200, `ordinary ${kind}: ${await response.text()}`);
    }
    const racing = await testCoreFetch(`${base}/api/runs/${raceRun.id}/revise?profile=default`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ feedback: 'refine' }),
    });
    assert.equal(racing.status, 200, await racing.text());
    const inFlight = store.getRun(raceRun.id);
    assert.equal(inFlight.status, 'planning');
    store.updateRun(raceRun.id, { plan: { ...inFlight.plan, tasks: [{ ...inFlight.plan.tasks[0], status: 'failed',
      action: { id: 'late-effect', attempt: 1, effect: 'unknown' } }] } });
    let latest;
    for (let i = 0; i < 50; i++) {
      latest = store.getRun(raceRun.id);
      if (latest.status === 'blocked') break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(latest.status, 'blocked');
    assert.equal(latest.stopReason.code, 'effect_unknown');
    assert.equal(latest.plan.tasks[0].action.id, 'late-effect');
  } finally {
    if (child.exitCode === null) { child.kill('SIGTERM'); await once(child, 'exit'); }
  }
});
