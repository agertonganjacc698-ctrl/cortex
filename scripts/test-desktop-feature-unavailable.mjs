#!/usr/bin/env node
/**
 * Regression: the red-team snapshot gate must key off the built-in purge
 * payload, not off desktop-build-manifest.json.
 *
 * Historical bug: packaged builds stage desktop-build-manifest.json, and the
 * route answered 404 FEATURE_UNAVAILABLE whenever that marker existed. Every
 * shipped .app therefore had its war-room panel locked out even though
 * core/purge was packaged inside it.
 *
 * Covered here:
 *   1. payload-less tree   → structured 404 FEATURE_UNAVAILABLE, no optional
 *                            module import, no filesystem path leak;
 *   2. payload present     → 200 with the snapshot shape (the packaged layout).
 *
 * Core is copied into a temp core/ layout (the same shape the desktop stage
 * produces) so the marker can exist without touching the repo's server tree.
 * HOME and CORTEX_WORKSPACE are temp dirs; no user data or network is used.
 *
 * Run: node --test scripts/test-desktop-feature-unavailable.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SERVER_DIR = path.join(ROOT, 'server');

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

/** Stage the desktop layout; `withPayload` mirrors prepare-app-resources.mjs. */
function stageDesktopLikeCore(root, { withPayload }) {
  const coreDir = path.join(root, 'core');
  fs.mkdirSync(coreDir, { recursive: true });
  for (const entry of fs.readdirSync(SERVER_DIR, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.mjs')) {
      fs.copyFileSync(path.join(SERVER_DIR, entry.name), path.join(coreDir, entry.name));
    }
  }
  fs.cpSync(path.join(SERVER_DIR, 'extensions'), path.join(coreDir, 'extensions'), {
    recursive: true,
  });
  if (withPayload) {
    for (const name of ['purge', 'fujiang']) {
      fs.cpSync(path.join(SERVER_DIR, name), path.join(coreDir, name), { recursive: true });
    }
  }
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(coreDir, 'node_modules'), 'dir');
  // Same marker prepare-app-resources.mjs writes into core/. `output` keeps
  // desktop-core-build.mjs able to hash it.
  fs.writeFileSync(
    path.join(coreDir, 'desktop-build-manifest.json'),
    `${JSON.stringify({ schema: 'test', output: {} })}\n`
  );
  return coreDir;
}

async function waitForHealth(base, child, getLog) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/health`);
      if (response.ok) return response;
    } catch {
      // server not listening yet
    }
    if (child.exitCode !== null || child.signalCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`core health timeout; log tail: ${getLog().slice(-2000)}`);
}

async function startCore(t, { withPayload }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-desktop-routes-'));
  const coreDir = stageDesktopLikeCore(root, { withPayload });
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });

  const port = await freePort();
  let serverLog = '';
  const child = spawn(process.execPath, [path.join(coreDir, 'cortex-core.mjs')], {
    cwd: coreDir,
    env: {
      ...process.env,
      HOME: home,
      CORTEX_PORT: String(port),
      CORTEX_WORKSPACE: workspace,
      CORTEX_DASHBOARD: '0',
      CORTEX_ALLOW_MULTI: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => {
    serverLog += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    serverLog += chunk.toString();
  });

  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      try {
        child.kill('SIGTERM');
      } catch {
        // already gone
      }
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 1500))]);
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // already gone
        }
      }
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  const base = `http://127.0.0.1:${port}`;
  const health = await waitForHealth(base, child, () => serverLog);
  return { base, health, root, coreDir, home };
}

test(
  'Payload-less build answers FEATURE_UNAVAILABLE before importing the payload',
  { timeout: 60_000 },
  async (t) => {
    const { base, health, root, coreDir, home } = await startCore(t, { withPayload: false });
    assert.equal(health.status, 200, 'core /health must stay healthy');

    for (const alias of ['/api/redteam/snapshot', '/api/snapshot']) {
      const response = await fetch(`${base}${alias}`);
      const text = await response.text();
      assert.equal(response.status, 404, `${alias}: expected 404, got ${response.status}: ${text}`);
      assert.match(
        response.headers.get('content-type') || '',
        /application\/json/,
        `${alias}: expected JSON`
      );

      const body = JSON.parse(text);
      assert.equal(body.code, 'FEATURE_UNAVAILABLE', `${alias}: ${text}`);
      assert.equal(body.feature, 'redteam-snapshot', `${alias}: ${text}`);
      assert.ok(!text.includes(root), `${alias} leaked a local path: ${text}`);
      assert.ok(!text.includes(coreDir), `${alias} leaked the core path: ${text}`);
      assert.ok(!text.includes(home), `${alias} leaked the HOME path: ${text}`);
      assert.doesNotMatch(
        text,
        /Cannot find module|ERR_MODULE_NOT_FOUND/,
        `${alias} must not attempt the payload import: ${text}`
      );
    }

    const panel = await fetch(`${base}/redteam`);
    const panelText = await panel.text();
    assert.equal(panel.status, 404, `panel: expected 404 without payload: ${panelText}`);
    const panelBody = JSON.parse(panelText);
    assert.equal(panelBody.feature, 'redteam-panel', panelText);
  }
);

test(
  'Packaged layout with core/purge serves the snapshot instead of 404',
  { timeout: 60_000 },
  async (t) => {
    const { base, health } = await startCore(t, { withPayload: true });
    assert.equal(health.status, 200, 'core /health must stay healthy');

    for (const alias of ['/api/redteam/snapshot', '/api/snapshot']) {
      const response = await fetch(`${base}${alias}`);
      const text = await response.text();
      assert.equal(
        response.status,
        200,
        `${alias}: packaged build must not be locked, got ${response.status}: ${text}`
      );
      const body = JSON.parse(text);
      assert.notEqual(body.code, 'FEATURE_UNAVAILABLE', `${alias}: ${text}`);
      assert.ok(Array.isArray(body.engagements), `${alias}: missing engagements list: ${text}`);
      assert.ok('active' in body, `${alias}: missing active field: ${text}`);
      assert.ok('snapshot' in body, `${alias}: missing snapshot field: ${text}`);
    }

    const panel = await fetch(`${base}/redteam`);
    assert.equal(panel.status, 200, 'war-room panel must be served by core');
    assert.match(panel.headers.get('content-type') || '', /text\/html/);
    assert.match(await panel.text(), /<html/i);
  }
);
