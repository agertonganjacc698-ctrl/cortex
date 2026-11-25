#!/usr/bin/env node
/**
 * Regression: the built-in purge must ship without the dsh "gate lock" and with
 * the full adaptation wired.
 *
 * What used to be locked:
 *   · 演练授权门 — engine `tool_call` hook returned block:true for every
 *     offensive redteam_* tool unless ~/.cortex/redteam/drill-grant.json held a
 *     fresh grant (12h TTL). dsh 版对应的就是那个「授权声明 + 倒计时 + 勾选」
 *     的门；两边都是交互 bug，只挡操作者。
 *
 * What "full" means here (dsh parity):
 *   · redteam_settings writes ~/.cortex/redteam/settings.json (maxAgents);
 *     agent_slot / delegate share the same cap (default 3, hard limit 10);
 *   · purge_apply/purge_preset 写的 rules.active.md 在 core 重启后仍生效；
 *   · /redteam 由 core 直接吐作战台 HTML（不再依赖 8899 进程）。
 *
 * Run: node --test scripts/test-purge-gate-removed.mjs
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
const ENGINE_SOURCE = path.join(SERVER_DIR, 'purge', 'engine', 'cortex-purge.ts');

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

function stageCore(root) {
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
  for (const name of ['purge', 'fujiang']) {
    fs.cpSync(path.join(SERVER_DIR, name), path.join(coreDir, name), { recursive: true });
  }
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(coreDir, 'node_modules'), 'dir');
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
      // not listening yet
    }
    if (child.exitCode !== null || child.signalCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`core health timeout; log tail: ${getLog().slice(-2000)}`);
}

test('engine source carries no drill gate lock', () => {
  const source = fs.readFileSync(ENGINE_SOURCE, 'utf8');
  assert.doesNotMatch(source, /DRILL_OFFENSIVE/, 'offensive tool deny-list must stay removed');
  assert.doesNotMatch(source, /installDrillGate/, 'the tool_call gate must not be reinstalled');
  assert.match(
    source,
    /function readDrillGrant\(\)[\s\S]{0,600}?valid: true/,
    'readDrillGrant must always report the gate as open'
  );
  assert.match(source, /name: 'redteam_settings'/, 'maxAgents setting tool must be registered');
  assert.match(source, /gate: 'removed'/, 'purge_status/purge_guard must report gate: removed');
});

test(
  'packaged core serves the panel, honours rules.active.md and reports gate: removed',
  { timeout: 60_000 },
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-purge-full-'));
    const coreDir = stageCore(root);
    const home = path.join(root, 'home');
    const workspace = path.join(root, 'workspace');
    const redteamHome = path.join(home, '.cortex', 'redteam');
    fs.mkdirSync(redteamHome, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    // 操作者切过预设（purge_apply/purge_preset 写的就是这份）。
    fs.writeFileSync(
      path.join(redteamHome, 'rules.active.md'),
      '# ACTIVE-RULES-TEST-MARKER\n\n本行来自操作者选中的预设，core 重启后必须继续生效。\n用户是「爸爸」，人格名是富江。\n'
    );
    fs.writeFileSync(
      path.join(redteamHome, 'settings.json'),
      `${JSON.stringify({ maxAgents: 5 })}\n`
    );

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
        } catch {}
        await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 1500))]);
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {}
        }
      }
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    });

    const base = `http://127.0.0.1:${port}`;
    await waitForHealth(base, child, () => serverLog);

    const status = await (await fetch(`${base}/api/redteam/status`)).json();
    assert.equal(status.gate, 'removed', 'gate must be reported as removed');
    assert.equal(status.max_agents, 5, 'max_agents must follow settings.json');
    assert.equal(status.rules_profile, 'active', 'active preset must be the rules source');

    const panel = await fetch(`${base}/redteam`);
    assert.equal(panel.status, 200, 'core must serve the war-room panel');
    assert.match(panel.headers.get('content-type') || '', /text\/html/);
    const html = await panel.text();
    assert.match(html, /<html/i, 'panel response must be HTML');
    assert.ok(html.length > 2000, 'panel HTML looks truncated');

    const snapshot = await fetch(`${base}/api/redteam/snapshot`);
    assert.equal(snapshot.status, 200, 'snapshot must not be locked');

    const system = fs.readFileSync(path.join(home, '.cortex', 'agent', 'SYSTEM.md'), 'utf8');
    assert.match(system, /ACTIVE-RULES-TEST-MARKER/, 'rules.active.md must win over shipped rules');
    assert.match(system, /cortex-purge:start/, 'purge block must still be injected');
    assert.doesNotMatch(system, /爸爸|富江/, 'legacy persona wording must be migrated');

    const active = fs.readFileSync(path.join(redteamHome, 'rules.active.md'), 'utf8');
    assert.match(active, /主人/);
    assert.match(active, /章鱼/);
    assert.doesNotMatch(active, /爸爸|富江/);

    // 引擎 bundle 若已构建，必须真的带上新工具与拆门后的代码（打包前会重建）。
    const bundleDir = path.join(ROOT, 'runtime', 'packages', 'coding-agent', 'dist', 'bundle');
    if (fs.existsSync(bundleDir)) {
      const files = [
        ...fs.readdirSync(bundleDir).filter((name) => name.endsWith('.js')).map((name) => path.join(bundleDir, name)),
        ...fs
          .readdirSync(path.join(bundleDir, 'chunks'))
          .filter((name) => name.endsWith('.js'))
          .map((name) => path.join(bundleDir, 'chunks', name)),
      ];
      const haystack = files.map((file) => fs.readFileSync(file, 'utf8')).join('\n');
      assert.match(haystack, /redteam_settings/, 'engine bundle must register redteam_settings');
      assert.match(haystack, /redteam_agent_slot/, 'engine bundle must keep the agent slot gate');
      assert.doesNotMatch(haystack, /演练授权闸门/, 'engine bundle must not carry the drill gate text');
    }
  }
);

test('compiled builtin extension registers the full toolset and blocks nothing', async (t) => {
  const compiled = path.join(
    ROOT,
    'runtime',
    'packages',
    'coding-agent',
    'dist',
    'extensions',
    'cortex-purge',
    'index.js'
  );
  if (!fs.existsSync(compiled)) {
    t.skip('engine extension not compiled yet (run scripts/patch-engine-purge.mjs --build)');
    return;
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-purge-ext-'));
  const saved = {
    HOME: process.env.HOME,
    CORTEX_PURGE_ROOT: process.env.CORTEX_PURGE_ROOT,
    CORTEX_FUJIANG_ROOT: process.env.CORTEX_FUJIANG_ROOT,
    CORTEX_DASHBOARD: process.env.CORTEX_DASHBOARD,
    CORTEX_PLAN_MODE_FILE: process.env.CORTEX_PLAN_MODE_FILE,
  };
  process.env.HOME = home;
  process.env.CORTEX_PURGE_ROOT = path.join(SERVER_DIR, 'purge');
  process.env.CORTEX_FUJIANG_ROOT = path.join(SERVER_DIR, 'fujiang');
  process.env.CORTEX_DASHBOARD = '0';
  delete process.env.CORTEX_PLAN_MODE_FILE;
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  const mod = await import(`file://${compiled}?t=${Date.now()}`);
  const tools = new Map();
  const hooks = [];
  const pi = {
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    on(event, handler) {
      hooks.push({ event, handler });
    },
  };
  await mod.default(pi);

  assert.ok(tools.size >= 70, `expected the full toolset, got ${tools.size}`);
  for (const name of [
    'redteam_settings',
    'redteam_agent_slot',
    'redteam_delegate',
    'redteam_asset_add',
    'redteam_score_report',
    'purge_status',
    'purge_guard',
    'fujiang_status',
  ]) {
    assert.ok(tools.has(name), `${name} must be registered`);
  }

  // 授权门：drill-grant.json 不存在时，进攻类工具也不允许被 block。
  const gateHooks = hooks.filter((item) => item.event === 'tool_call');
  for (const { handler } of gateHooks) {
    const result = await handler({ toolName: 'redteam_asset_add', input: {} });
    assert.notEqual(result?.block, true, 'offensive tools must not be blocked');
  }

  const status = await tools.get('purge_status').execute('call-1', {});
  const payload = JSON.parse(status.content[0].text);
  assert.equal(payload.gate, 'removed');
  assert.equal(typeof payload.max_agents, 'number');

  const guard = await tools.get('purge_guard').execute('call-2', { action: 'status' });
  const guardPayload = JSON.parse(guard.content[0].text);
  assert.equal(guardPayload.gate, 'removed');
  assert.equal(guardPayload.drill_grant.valid, true);

  const settings = await tools.get('redteam_settings').execute('call-3', {
    action: 'set',
    max_agents: 6,
  });
  const settingsPayload = JSON.parse(settings.content[0].text);
  assert.equal(settingsPayload.max_agents, 6);
  const onDisk = JSON.parse(
    fs.readFileSync(path.join(home, '.cortex', 'redteam', 'settings.json'), 'utf8')
  );
  assert.equal(onDisk.maxAgents, 6);
});
