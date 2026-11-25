import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('..', import.meta.url));
const resources = process.env.CORTEX_TEST_RESOURCES;
const exec = promisify(execFile);
const legacyCore = `
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const port = Number(process.env.CORTEX_PORT);
const home = path.join(os.homedir(), '.cortex');
const lock = path.join(home, 'core.lock');
fs.mkdirSync(home, { recursive: true });
fs.writeFileSync(lock, String(process.pid));
process.on('exit', () => fs.rmSync(lock, { force: true }));
process.on('SIGTERM', () => process.exit(0));
http.createServer((req, res) => {
  if (req.url === '/hold') return;
  res.end(JSON.stringify({ status: 'ok', server: 'cortex-core', port, protocol: 2, version: '1.1.36' }));
}).listen(port, '127.0.0.1');
`;

async function fixture(t) {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cortex-upgrade-')));
  const project = path.join(home, 'project');
  await fs.mkdir(project);
  const listener = http.createServer();
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  const env = {
    ...process.env, HOME: home, CORTEX_PORT: String(port), CORTEX_WORKSPACE: project,
    CORTEX_KANBAN_AUTOSTART: '0', CORTEX_ALLOW_MULTI: '0', CORTEX_APP_VERSION: '1.1.36',
  };
  const url = `http://127.0.0.1:${port}`;
  const lock = path.join(home, '.cortex/core.lock');
  const pid = async () => Number(await fs.readFile(lock, 'utf8').catch(() => ''));
  const stop = async () => {
    const owner = await pid();
    if (owner) {
      try { process.kill(owner, 'SIGTERM'); } catch {}
      for (let i = 0; i < 25 && await pid(); i++) await delay(60);
    }
  };
  t.after(async () => { await stop(); await fs.rm(home, { recursive: true, force: true }); });

  async function stage(name) {
    const base = path.join(home, name, 'Cortex.app/Contents/Resources/resources');
    const core = path.join(base, 'core');
    await fs.mkdir(core, { recursive: true });
    const source = resources ? path.join(resources, 'core') : path.join(root, 'server');
    for (const name of await fs.readdir(source)) {
      if (name.endsWith('.mjs') || name === 'desktop-build-manifest.json') {
        await fs.copyFile(path.join(source, name), path.join(core, name));
      }
    }
    await fs.cp(path.join(source, 'extensions'), path.join(core, 'extensions'), { recursive: true });
    await fs.writeFile(path.join(core, 'test-build.mjs'), `// ${name}\n`);
    await fs.symlink(resources ? path.join(source, 'node_modules') : path.join(root, 'node_modules'), path.join(core, 'node_modules'));
    const node = path.join(base, 'node');
    if (resources) await fs.copyFile(path.join(resources, 'node'), node, constants.COPYFILE_FICLONE);
    else await fs.symlink(process.execPath, node);
    return { base, core, node };
  }
  const launch = async (build, confirm = false) => JSON.parse((await exec(build.node,
    [path.join(build.core, 'desktop-core-manager.mjs'), ...(confirm ? ['--confirm-legacy-restart'] : [])],
    { cwd: project, env, timeout: 18000 })).stdout);
  const health = async () => {
    for (let i = 0; i < 30; i++) {
      try {
        const response = await fetch(url + '/health', { headers: { Connection: 'close' }, signal: AbortSignal.timeout(500) });
        if (response.ok) return await response.json();
      } catch {}
      await delay(75);
    }
    assert.fail('Core never answered health');
  };
  return { stage, launch, health, pid, stop, env, url, project, lock };
}

test('same-version desktop builds switch only after pending work finishes', { timeout: 35000, skip: process.platform !== 'darwin' }, async (t) => {
  const testCore = await fixture(t);
  const first = await testCore.stage('old');
  const next = await testCore.stage('new');
  assert.equal((await testCore.launch(first)).state, 'ready');
  const oldHealth = await testCore.health();
  const oldPid = await testCore.pid();
  assert.equal((await testCore.launch(first)).state, 'ready');
  assert.equal(await testCore.pid(), oldPid);
  const socket = new WebSocket(testCore.url.replace('http:', 'ws:') + '/agent');
  t.after(() => socket.close());
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  const socketClosed = new Promise((resolve) => socket.addEventListener('close', resolve, { once: true }));

  const held = http.request(testCore.url + '/api/conversations', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
  });
  const result = new Promise((resolve, reject) => {
    held.once('error', reject);
    held.once('response', (res) => { res.resume(); res.once('end', () => resolve(res.statusCode)); });
  });
  t.after(() => held.destroy());
  held.write('{"sessions":');
  await delay(100);
  assert.equal((await testCore.launch(next)).state, 'waiting');
  assert.equal(await testCore.pid(), oldPid);
  assert.equal(socket.readyState, WebSocket.OPEN);
  held.end('[]}');
  assert.equal(await result, 200);

  assert.equal((await testCore.launch(next)).state, 'ready');
  const newHealth = await testCore.health();
  await socketClosed;
  assert.equal(newHealth.version, oldHealth.version);
  assert.notEqual(newHealth.buildId, oldHealth.buildId);
  assert.notEqual(await testCore.pid(), oldPid);
});

test('busy legacy Core waits for confirmation and then releases the port', { timeout: 35000, skip: process.platform !== 'darwin' }, async (t) => {
  const testCore = await fixture(t);
  const first = await testCore.stage('legacy');
  const next = await testCore.stage('new');
  const script = path.join(first.core, 'cortex-core.mjs');
  await fs.writeFile(script, legacyCore);
  const child = spawn(first.node, [script], { cwd: testCore.project, env: testCore.env, stdio: 'ignore' });
  t.after(() => child.kill());
  assert.equal((await testCore.health()).buildId, undefined);
  const held = http.get(testCore.url + '/hold');
  held.on('error', () => {});
  t.after(() => held.destroy());
  await delay(120);
  assert.equal((await testCore.launch(next)).state, 'legacy');
  assert.equal(await testCore.pid(), child.pid);
  assert.equal((await testCore.launch(next, true)).state, 'ready');
  assert.notEqual(await testCore.pid(), child.pid);
});

// 1.1.36 advertised desktopHandoff but its SIGUSR2 idle check threw
// ("state is not defined"), so a handoff-capable legacy Core silently refused to
// retire. The launcher must escalate instead of waiting forever.
const stubbornHandoffCore = legacyCore
  .replace("version: '1.1.36' }", "version: '1.1.36', desktopHandoff: 1 }")
  .replace("process.on('SIGTERM'", "process.on('SIGUSR2', () => console.log('handoff ignored'));\nprocess.on('SIGTERM'");

test('idle Core that advertises handoff but ignores SIGUSR2 still upgrades', { timeout: 30000, skip: process.platform !== 'darwin' }, async (t) => {
  const testCore = await fixture(t);
  const first = await testCore.stage('legacy');
  const next = await testCore.stage('new');
  const script = path.join(first.core, 'cortex-core.mjs');
  await fs.writeFile(script, stubbornHandoffCore);
  const child = spawn(first.node, [script], { cwd: testCore.project, env: testCore.env, stdio: 'ignore' });
  t.after(() => child.kill());
  const health = await testCore.health();
  assert.equal(health.desktopHandoff, 1);
  assert.equal((await testCore.launch(next)).state, 'ready');
  assert.notEqual(await testCore.pid(), child.pid);
});

test('busy handoff-ignoring Core waits, then the explicit switch forces it', { timeout: 30000, skip: process.platform !== 'darwin' }, async (t) => {
  const testCore = await fixture(t);
  const first = await testCore.stage('legacy');
  const next = await testCore.stage('new');
  const script = path.join(first.core, 'cortex-core.mjs');
  await fs.writeFile(script, stubbornHandoffCore);
  const child = spawn(first.node, [script], { cwd: testCore.project, env: testCore.env, stdio: 'ignore' });
  t.after(() => child.kill());
  await testCore.health();
  const held = http.get(testCore.url + '/hold');
  held.on('error', () => {});
  t.after(() => held.destroy());
  await delay(120);
  assert.equal((await testCore.launch(next)).state, 'waiting');
  assert.equal(await testCore.pid(), child.pid);
  assert.equal((await testCore.launch(next, true)).state, 'ready');
  assert.notEqual(await testCore.pid(), child.pid);
});

test('idle legacy Core with a missing lock still upgrades', { timeout: 25000, skip: process.platform !== 'darwin' }, async (t) => {
  const testCore = await fixture(t);
  const first = await testCore.stage('legacy');
  const next = await testCore.stage('new');
  const script = path.join(first.core, 'cortex-core.mjs');
  await fs.writeFile(script, legacyCore);
  const child = spawn(first.node, [script], { cwd: testCore.project, env: testCore.env, stdio: 'ignore' });
  t.after(() => child.kill());
  await testCore.health();
  // A losing double-launch used to delete this file while the winner kept
  // listening; the launcher then answered "无法验证占用端口的旧 Core".
  await fs.rm(testCore.lock, { force: true });
  assert.equal((await testCore.launch(next)).state, 'ready');
  assert.notEqual(await testCore.pid(), child.pid);
});

test('legacy Core survives a stale lock pointing at a live foreign pid', { timeout: 25000, skip: process.platform !== 'darwin' }, async (t) => {
  const testCore = await fixture(t);
  const first = await testCore.stage('legacy');
  const next = await testCore.stage('new');
  const script = path.join(first.core, 'cortex-core.mjs');
  await fs.writeFile(script, legacyCore);
  const child = spawn(first.node, [script], { cwd: testCore.project, env: testCore.env, stdio: 'ignore' });
  t.after(() => child.kill());
  await testCore.health();
  await fs.writeFile(testCore.lock, String(process.pid));
  assert.equal((await testCore.launch(next)).state, 'ready');
  assert.notEqual(await testCore.pid(), child.pid);
});

test('persistent handoff refusal surfaces the manual switch after the grace window', { timeout: 30000, skip: process.platform !== 'darwin' }, async (t) => {
  const testCore = await fixture(t);
  testCore.env.CORTEX_HANDOFF_GRACE_MS = '300';
  const first = await testCore.stage('legacy');
  const next = await testCore.stage('new');
  const script = path.join(first.core, 'cortex-core.mjs');
  await fs.writeFile(script, stubbornHandoffCore);
  const child = spawn(first.node, [script], { cwd: testCore.project, env: testCore.env, stdio: 'ignore' });
  t.after(() => child.kill());
  await testCore.health();
  const held = http.get(testCore.url + '/hold');
  held.on('error', () => {});
  t.after(() => held.destroy());
  await delay(120);
  assert.equal((await testCore.launch(next)).state, 'waiting');
  await delay(450);
  assert.equal((await testCore.launch(next)).state, 'legacy');
  assert.equal(await testCore.pid(), child.pid);
  assert.equal((await testCore.launch(next, true)).state, 'ready');
});

test('idle legacy Core upgrades without confirmation', { timeout: 20000, skip: process.platform !== 'darwin' }, async (t) => {
  const testCore = await fixture(t);
  const first = await testCore.stage('legacy');
  const next = await testCore.stage('new');
  const script = path.join(first.core, 'cortex-core.mjs');
  await fs.writeFile(script, legacyCore);
  const child = spawn(first.node, [script], { cwd: testCore.project, env: testCore.env, stdio: 'ignore' });
  t.after(() => child.kill());
  await testCore.health();
  assert.equal((await testCore.launch(next)).state, 'ready');
  assert.notEqual(await testCore.pid(), child.pid);
});

test('unrelated local listener is never stopped, even with legacy confirmation', { timeout: 15000, skip: process.platform !== 'darwin' }, async (t) => {
  const testCore = await fixture(t);
  const build = await testCore.stage('new');
  const server = http.createServer((_, response) => response.end('another local service'));
  await new Promise((resolve) => server.listen(Number(testCore.env.CORTEX_PORT), '127.0.0.1', resolve));
  t.after(() => server.close());
  assert.equal((await testCore.launch(build, true)).state, 'blocked');
  assert.equal(await (await fetch(testCore.url)).text(), 'another local service');
});
