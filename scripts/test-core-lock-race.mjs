#!/usr/bin/env node
/**
 * Regression: two Core processes starting at the same time must not destroy the
 * single-instance lock.
 *
 * The old flow read the lock, then overwrote it before binding the port. When
 * two launches raced (desktop shell startup thread + window JS), the process
 * that lost the port bind still owned the lock file and deleted it on exit —
 * leaving the live Core unidentifiable, so every update failed with
 * "无法验证占用端口的旧 Core".
 *
 * Covered here:
 *   1. concurrent launch → one listener, lock names the listener, loser exits;
 *   2. exiting the listener removes the lock;
 *   3. a stale lock (dead pid) is taken over;
 *   4. a live foreign holder is respected (this Core exits, lock untouched).
 *
 * Run: node --test scripts/test-core-lock-race.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CORE = path.join(ROOT, 'server', 'cortex-core.mjs');
const ENGINE = path.join(ROOT, 'runtime', 'packages', 'coding-agent', 'dist', 'bundle', 'rpc-entry.js');

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function health(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(500),
    });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

async function waitFor(fn, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return null;
}

function startCore(env, logFile) {
  const out = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, [CORE], {
    env,
    stdio: ['ignore', out, out],
  });
  fs.closeSync(out);
  return child;
}

async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3000))]);
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
}

async function fixture(t) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'cortex-lock-race-'));
  const workspace = path.join(home, 'ws');
  const port = await freePort();
  const env = {
    ...process.env,
    HOME: home,
    CORTEX_PORT: String(port),
    CORTEX_WORKSPACE: workspace,
    CORTEX_ENGINE_ENTRY: ENGINE,
    CORTEX_APP_VERSION: 'test',
    CORTEX_KANBAN_AUTOSTART: '0',
    CORTEX_DASHBOARD: '0',
  };
  delete env.CORTEX_ALLOW_MULTI;
  await fsp.mkdir(workspace, { recursive: true });
  const lock = path.join(home, '.cortex', 'core.lock');
  const log = path.join(home, 'core.log');
  const children = [];
  t.after(async () => {
    for (const child of children) await stop(child);
    await fsp.rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  return {
    home,
    port,
    env,
    lock,
    log,
    children,
    start() {
      const child = startCore(env, log);
      children.push(child);
      return child;
    },
  };
}

const readLock = async (file) => (await fsp.readFile(file, 'utf8').catch(() => '')).trim();
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

test('concurrent launches keep exactly one listener and a valid lock', { timeout: 60_000 }, async (t) => {
  const fx = await fixture(t);
  const first = fx.start();
  const second = fx.start();
  const running = await waitFor(() => health(fx.port));
  assert.ok(running, `no core came up; log:\n${fs.readFileSync(fx.log, 'utf8').slice(-4000)}`);
  assert.equal(running.server, 'cortex-core');
  const holder = await waitFor(async () => {
    const value = Number(await readLock(fx.lock));
    return Number.isSafeInteger(value) && value > 1 ? value : null;
  });
  assert.ok(holder, 'lock must be written by the winning core');
  assert.ok(alive(holder), 'lock must point at a live process');
  const winner = first.pid === holder ? first : second.pid === holder ? second : null;
  assert.ok(winner, `lock pid ${holder} is not one of the launched cores`);
  const loser = winner === first ? second : first;
  const loserGone = await waitFor(async () => loser.exitCode !== null || loser.signalCode !== null);
  assert.ok(loserGone, 'the losing core must exit');
  assert.equal((await health(fx.port)).pid, holder, 'health pid must match the lock');

  await stop(winner);
  const cleared = await waitFor(async () => (await readLock(fx.lock)) === '');
  assert.ok(cleared, 'exiting core must remove its lock');
});

test('a stale lock is taken over', { timeout: 45_000 }, async (t) => {
  const fx = await fixture(t);
  await fsp.mkdir(path.dirname(fx.lock), { recursive: true });
  await fsp.writeFile(fx.lock, '999999');
  fx.start();
  const running = await waitFor(() => health(fx.port));
  assert.ok(running, 'stale lock must not block startup');
  assert.equal(Number(await readLock(fx.lock)), running.pid);
});

test('a live foreign lock holder is respected', { timeout: 45_000 }, async (t) => {
  const fx = await fixture(t);
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  t.after(() => other.kill('SIGKILL'));
  await fsp.mkdir(path.dirname(fx.lock), { recursive: true });
  await fsp.writeFile(fx.lock, String(other.pid));
  const child = fx.start();
  const exited = await waitFor(async () => child.exitCode !== null || child.signalCode !== null);
  assert.ok(exited, 'core must exit when another live process owns the lock');
  assert.equal(await health(fx.port), null, 'core must not listen');
  assert.equal(Number(await readLock(fx.lock)), other.pid, 'foreign lock must be untouched');
});
