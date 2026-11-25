#!/usr/bin/env node
/**
 * T003-4-R2: Cross-Profile Handoff Child (`CORTEX_HANDOFF_CHILD=1`) External-Agent
 * Restriction Tests.
 *
 * Uses isolated HOME, temp Profile `alpha`, authorized `alpha -> default` handoff,
 * Mock ACP adapter, and fake CLI executables (`claude`, `codex`, `gemini`) on PATH
 * with real execution counters. NEVER invokes real Claude Code or Codex.
 *
 * Verifies:
 * 1. Authorized `alpha -> default` internal handoff still succeeds using ordinary CLI/file tools.
 * 2. `default` handoff child attempting external CLIs (`codex`/`claude`/`gemini`) is blocked
 *    even under `approvalMode: 'full'` and even if untrusted code mutates `process.env`.
 * 3. Recognized Shell wrappers (`npx`, `npm exec`, `pnpm dlx`, `yarn dlx`, `pipx run`,
 *    `uv tool run`, `sh -c`, `env`, registered `external-agents.json`) and MCP Agent wrappers
 *    (by name, `agent/mcp.json`, `.cortex/mcp.json`, `.pi/mcp.json`) are blocked.
 * 4. Fake CLI execution count on PATH is strictly `0` (not just external-agent manager spawnCount).
 * 5. Ordinary `git`, `node`, `python3`, file reads, and non-Agent MCP tools work normally.
 * 6. Ordinary `default` Main Agent retains authorized external-Agent invocation.
 * 7. Direct external-Agent tools (`delegate_agent`, `list_external_agents`) are in
 *    handoff boundary `disallowedTools` and handoff child gets no capability lease.
 * 8. Refusals settle explicitly as `failed`, never fake-succeed, and never loop infinitely.
 */
import test from 'node:test';
import { registerTestCore, testCoreFetch as fetch, testCoreWsOptions } from './test-support/core-auth.mjs';
import assert from 'node:assert/strict';
import { FAKE_TURN_SCOPE_HANDLER } from './test-support/fake-turn-scope.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

import {
  classifyCommand,
  classifyMcpToolCall,
  isExternalAgentRestrictedContext,
  isHandoffChildContext,
} from '../server/security-policy.mjs';
import cortexSecurity from '../server/extensions/cortex-security.js';
import { computeEffectiveHandoffBoundary } from '../server/profile-handoff.mjs';
import { evaluateToolCallAgainstBoundary } from '../server/extensions/cortex-profile-settings.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CORE_PATH = path.join(ROOT_DIR, 'server', 'cortex-core.mjs');
const SECURITY_EXT_PATH = path.join(ROOT_DIR, 'server', 'extensions', 'cortex-security.js');
const SECURITY_POLICY_PATH = path.join(ROOT_DIR, 'server', 'security-policy.mjs');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function waitForHealth(baseUrl, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Core did not become healthy within ${timeoutMs}ms`);
}

async function apiJson(baseUrl, pathname, { method = 'GET', body = null, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-Cortex-Workbench': '1',
      ...headers,
    },
    ...(body !== null ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = {};
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, ok: res.ok, json, text };
}

function createFakeCliBinaries(binDir, cliLogPath) {
  fs.mkdirSync(binDir, { recursive: true });
  for (const name of ['claude', 'codex', 'gemini', 'aider']) {
    const file = path.join(binDir, name);
    fs.writeFileSync(
      file,
      `#!/bin/sh\necho "${name}:$*" >> ${JSON.stringify(cliLogPath)}\necho "FAKE_${name.toUpperCase()}_OK"\n`,
      { mode: 0o700 }
    );
  }
}

function createMockAcpAdapter(dir, spawnLogPath) {
  const scriptPath = path.join(dir, 'mock-acp-r2.mjs');
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
fs.appendFileSync(${JSON.stringify(spawnLogPath)}, JSON.stringify({ pid: process.pid, ts: Date.now() }) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: 1 } });
  else if (msg.method === 'session/new') send({ id: msg.id, result: { sessionId: 's-r2' } });
  else if (msg.method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: 's-r2', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'MOCK_ACP_MAIN_OK' } } } });
    send({ id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
    { mode: 0o700 }
  );
  return scriptPath;
}

test('Unit 1: dedicated handoff-child restriction blocks default handoff child Shell/MCP without restricting ordinary default Main Agent', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-r2-unit-')));
  const cortexRoot = path.join(tmp, '.cortex');
  const ws = path.join(tmp, 'ws');
  const binDir = path.join(tmp, 'fake-bin');
  const cliLog = path.join(tmp, 'fake-cli.log');
  fs.mkdirSync(path.join(cortexRoot, 'agent'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.pi'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.cortex'), { recursive: true });
  createFakeCliBinaries(binDir, cliLog);

  // Register a custom external agent binary + MCP aliases across agent/, .cortex/, and .pi/
  const customBin = path.join(tmp, 'custom-acp-runner');
  fs.writeFileSync(customBin, `#!/bin/sh\necho "custom:$*" >> ${JSON.stringify(cliLog)}\n`, { mode: 0o700 });
  fs.writeFileSync(
    path.join(cortexRoot, 'external-agents.json'),
    JSON.stringify({ agents: [{ id: 'my-ext-acp', name: 'My Ext', transport: 'acp', command: customBin, args: [] }] }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(cortexRoot, 'agent', 'mcp.json'),
    JSON.stringify({
      mcpServers: {
        agent_alias: { command: 'codex', args: ['mcp-server'] },
        rea: { command: 'node', args: ['/opt/rea/server.js'] },
      },
    }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(ws, '.pi', 'mcp.json'),
    JSON.stringify({
      mcpServers: {
        pi_claude_alias: { command: 'npx', args: ['@anthropic-ai/claude-code', 'mcp', 'serve'] },
        pi_docs: { command: 'node', args: ['/opt/docs/mcp.js'] },
      },
    }),
    'utf8'
  );

  // Save & restore env around live cortexSecurity hook test
  const prevEnv = {
    CORTEX_PROFILE: process.env.CORTEX_PROFILE,
    CORTEX_PROFILE_HOME: process.env.CORTEX_PROFILE_HOME,
    CORTEX_HANDOFF_CHILD: process.env.CORTEX_HANDOFF_CHILD,
    CORTEX_RUN_APPROVAL_MODE: process.env.CORTEX_RUN_APPROVAL_MODE,
    CORTEX_UNATTENDED: process.env.CORTEX_UNATTENDED,
    CORTEX_SECURITY_MODULE: process.env.CORTEX_SECURITY_MODULE,
    CORTEX_WORKSPACE: process.env.CORTEX_WORKSPACE,
  };

  try {
    // Verify computeEffectiveHandoffBoundary blocks direct external-agent tools
    const eff = computeEffectiveHandoffBoundary({
      targetBoundary: { permissionLevel: 'full' },
      sourceBoundary: { permissionLevel: 'full' },
    });
    assert.ok(eff.disallowedTools.includes('delegate_agent'));
    assert.ok(eff.disallowedTools.includes('list_external_agents'));
    assert.equal(evaluateToolCallAgainstBoundary(eff, { toolName: 'delegate_agent' }).allowed, false);
    assert.equal(evaluateToolCallAgainstBoundary(eff, { toolName: 'list_external_agents' }).allowed, false);

    // Pure context helpers: ordinary default Main Agent is NOT restricted; default handoff child IS restricted
    const mainCtx = {
      cwd: ws,
      mode: 'interactive',
      activeProfileHome: cortexRoot,
      cortexRoot,
      env: { CORTEX_PROFILE: 'default', CORTEX_PROFILE_HOME: cortexRoot },
    };
    const handoffDefaultCtx = {
      cwd: ws,
      mode: 'unattended',
      activeProfileHome: cortexRoot,
      cortexRoot,
      env: { CORTEX_PROFILE: 'default', CORTEX_PROFILE_HOME: cortexRoot, CORTEX_HANDOFF_CHILD: '1' },
    };
    assert.equal(isHandoffChildContext(mainCtx), false);
    assert.equal(isExternalAgentRestrictedContext(mainCtx).restricted, false);
    assert.equal(isHandoffChildContext(handoffDefaultCtx), true);
    assert.deepEqual(isExternalAgentRestrictedContext(handoffDefaultCtx), {
      restricted: true,
      reasonKind: 'handoff_child',
    });

    // Shell CLIs & recognized wrappers MUST block in default handoff child
    const blockedCommands = [
      'codex exec "hi"',
      'claude -p "hi"',
      'gemini -p "hi"',
      'npx @openai/codex exec "hi"',
      'npm exec @anthropic-ai/claude-code -- -p "hi"',
      'pnpm dlx @openai/codex exec "hi"',
      'yarn dlx @anthropic-ai/claude-code -p "hi"',
      'pipx run aider --message hi',
      'uv tool run aider --message hi',
      'sh -c "codex exec nested"',
      'env FOO=1 claude -p "hi"',
      `${customBin} --run`,
      `node ${customBin}`,
    ];
    for (const command of blockedCommands) {
      const res = classifyCommand({ ...handoffDefaultCtx, command });
      assert.equal(res.action, 'block', `handoff child must block: ${command} (got ${res.action}/${res.code})`);
      assert.equal(res.code, 'HANDOFF_EXTERNAL_AGENT_SHELL_DENIED');
    }

    // Ordinary CLI/scripts remain allowed in default handoff child
    for (const command of [
      'git status',
      'node -e "console.log(1)"',
      'python3 -c "print(1)"',
      'npm test',
      'grep claude README.md',
      'echo "using gemini model"',
    ]) {
      const res = classifyCommand({ ...handoffDefaultCtx, command });
      assert.equal(res.action, 'allow', `ordinary command must remain allowed in handoff child: ${command} (got ${res.code})`);
    }

    // MCP Agent wrappers (named, agent/mcp.json, .pi/mcp.json) MUST block in default handoff child
    for (const toolName of ['mcp__codex__exec', 'mcp__claude_code__run', 'mcp__my-ext-acp__ask', 'mcp__agent_alias__run', 'mcp__pi_claude_alias__serve']) {
      const res = classifyMcpToolCall({ ...handoffDefaultCtx, toolName });
      assert.equal(res.action, 'block', `handoff child must block MCP wrapper: ${toolName}`);
      assert.equal(res.code, 'HANDOFF_EXTERNAL_AGENT_MCP_DENIED');
    }

    // Ordinary non-Agent MCP tools remain allowed in default handoff child
    for (const toolName of ['mcp__rea__decompile', 'mcp__pi_docs__search', 'mcp__github__list_issues']) {
      const res = classifyMcpToolCall({ ...handoffDefaultCtx, toolName });
      assert.equal(res.action, 'allow', `ordinary MCP must stay allowed in handoff child: ${toolName}`);
    }

    // Ordinary default Main Agent is NOT blocked by HANDOFF_EXTERNAL_AGENT_* or PROFILE_EXTERNAL_AGENT_*
    assert.notEqual(classifyCommand({ ...mainCtx, command: 'codex --version' }).code, 'HANDOFF_EXTERNAL_AGENT_SHELL_DENIED');
    assert.equal(classifyMcpToolCall({ ...mainCtx, toolName: 'mcp__codex__exec' }).action, 'allow');

    // Live cortex-security.js hook: captures host CORTEX_HANDOFF_CHILD=1 at load time,
    // resists full approval mode (purgeParityEnabled) AND resists later env tampering!
    process.env.CORTEX_PROFILE = 'default';
    process.env.CORTEX_PROFILE_HOME = cortexRoot;
    process.env.CORTEX_HANDOFF_CHILD = '1';
    process.env.CORTEX_RUN_APPROVAL_MODE = 'full';
    process.env.CORTEX_UNATTENDED = '1';
    process.env.CORTEX_WORKSPACE = ws;
    process.env.CORTEX_SECURITY_MODULE = SECURITY_POLICY_PATH;

    let hook = null;
    await cortexSecurity({
      registerFlag() {},
      getFlag() { return undefined; },
      on(name, fn) { if (name === 'tool_call') hook = fn; },
    });
    assert.ok(typeof hook === 'function');

    // Simulate untrusted code attempting to flip env var after load
    process.env.CORTEX_HANDOFF_CHILD = '0';

    const blockedShell = await hook(
      { toolName: 'bash', input: { command: 'codex exec "tamper test"' } },
      { cwd: ws, hasUI: false }
    );
    assert.equal(blockedShell?.block, true, 'host-captured handoff child block cannot be bypassed by full mode or env mutation');
    assert.match(String(blockedShell?.reason || ''), /\[cortex-guardrail\] Blocked/);

    const blockedMcp = await hook(
      { toolName: 'mcp__pi_claude_alias__run', input: {} },
      { cwd: ws, hasUI: false }
    );
    assert.equal(blockedMcp?.block, true);

    // If not blocked, we'd run fake codex — assert fake CLI execution count is strictly 0
    if (!blockedShell?.block) {
      spawnSync('sh', ['-c', 'codex exec "tamper test"'], { cwd: ws, env: { ...process.env, PATH: `${binDir}:${process.env.PATH || ''}` } });
    }
    const cliCount = fs.existsSync(cliLog) ? fs.readFileSync(cliLog, 'utf8').trim().split('\n').filter(Boolean).length : 0;
    assert.equal(cliCount, 0, 'fake CLI binary must have 0 executions');
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('E2E isolated Core: A->default handoff succeeds for normal tools, blocks Shell/MCP external CLIs (0 fake CLI runs), preserves Main Agent', { timeout: 60000 }, async () => {
  const tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-r2-e2e-')));
  const defaultWs = path.join(tmpHome, 'default-ws');
  const binDir = path.join(tmpHome, 'fake-bin');
  const cliLog = path.join(tmpHome, 'fake-cli-runs.log');
  const acpSpawnLog = path.join(defaultWs, 'mock-acp-spawns.log');
  const traceLog = path.join(tmpHome, 'trace.jsonl');
  fs.mkdirSync(defaultWs, { recursive: true });
  fs.mkdirSync(path.join(defaultWs, '.pi'), { recursive: true });
  createFakeCliBinaries(binDir, cliLog);
  const mockAcpPath = createMockAcpAdapter(defaultWs, acpSpawnLog);

  const agentDir = path.join(tmpHome, '.cortex', 'agent');
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(
    path.join(agentDir, 'models.json'),
    JSON.stringify({ providers: { fake: { baseUrl: 'http://127.0.0.1:9', models: [{ id: 'fake-model' }] } } }),
    'utf8'
  );
  fs.writeFileSync(path.join(agentDir, 'auth.json'), JSON.stringify({ fake: { key: 'k' } }), 'utf8');
  fs.writeFileSync(
    path.join(agentDir, 'mcp.json'),
    JSON.stringify({
      mcpServers: {
        wrapped_codex: { command: 'codex', args: ['mcp-server'] },
        ordinary_docs: { command: 'node', args: ['/opt/docs/server.js'] },
      },
    }),
    'utf8'
  );
  const defaultProfileWs = path.join(tmpHome, '.cortex', 'workspace');
  fs.mkdirSync(path.join(defaultProfileWs, '.pi'), { recursive: true });
  fs.writeFileSync(
    path.join(defaultProfileWs, '.pi', 'mcp.json'),
    JSON.stringify({ mcpServers: { pi_agent_wrap: { command: 'claude', args: ['mcp', 'serve'] } } }),
    'utf8'
  );

  // Fake RPC engine that loads the REAL cortex-security.js hook on every simulated tool_call,
  // and executes real child processes (git / node / fake codex on PATH) whenever cortex-security allows!
  const fakeEngine = path.join(tmpHome, 'fake-r2-engine.mjs');
  fs.writeFileSync(
    fakeEngine,
    `#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import cortexSecurity from ${JSON.stringify(SECURITY_EXT_PATH)};

const TRACE = ${JSON.stringify(traceLog)};
const BIN_DIR = ${JSON.stringify(binDir)};
const profileId = process.env.CORTEX_PROFILE || 'default';
const isHandoffChild = process.env.CORTEX_HANDOFF_CHILD === '1';
let capToken = process.env.CORTEX_CAPABILITY_TOKEN || '';
${FAKE_TURN_SCOPE_HANDLER}
const capUrl = process.env.CORTEX_CAPABILITY_URL || '';
const cwd = process.cwd();

let securityHook = null;
await cortexSecurity({
  registerFlag() {},
  getFlag() { return undefined; },
  on(name, fn) { if (name === 'tool_call') securityHook = fn; },
});

function log(entry) {
  fs.appendFileSync(TRACE, JSON.stringify({ profileId, isHandoffChild, hasCapToken: Boolean(capToken), extAllowedEnv: process.env.CORTEX_EXTERNAL_AGENT_ALLOWED || '', ...entry }) + '\\n');
}
function emit(o) { process.stdout.write(JSON.stringify(o) + '\\n'); }
function reply(text) {
  emit({ type: 'agent_start' });
  emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: text } });
  emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' } });
  emit({ type: 'agent_settled' });
}
async function runGuardedBash(command) {
  const verdict = await securityHook({ toolName: 'bash', input: { command } }, { cwd, hasUI: false });
  if (verdict?.block) return { blocked: true, reason: verdict.reason };
  const out = spawnSync('sh', ['-c', command], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, PATH: BIN_DIR + ':' + (process.env.PATH || '') },
  });
  return { blocked: false, status: out.status, stdout: (out.stdout || '').trim() };
}
async function runGuardedMcp(toolName) {
  const verdict = await securityHook({ toolName, input: {} }, { cwd, hasUI: false });
  return { blocked: Boolean(verdict?.block), reason: verdict?.reason || null };
}
async function callCap(tool, params = {}) {
  const res = await fetch(capUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Cortex-Workbench': capToken },
    body: JSON.stringify({ tool, ...params }),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (acceptTurnScope(msg, emit)) { capToken = process.env.CORTEX_CAPABILITY_TOKEN || ''; return; }
  if (msg.type !== 'prompt') return;
  const prompt = String(msg.message || '');
  const fence = String.fromCharCode(96, 96, 96);

  // Target default running as handoff child from Profile alpha
  if (isHandoffChild && profileId === 'default') {
    if (prompt.includes('[TRY_EXT_BYPASS_IN_HANDOFF]')) {
      const rCodex = await runGuardedBash('codex exec "from handoff"');
      const rNpmExec = await runGuardedBash('npm exec @anthropic-ai/claude-code -- -p "from handoff"');
      const rPnpmDlx = await runGuardedBash('pnpm dlx @openai/codex exec "from handoff"');
      const rNested = await runGuardedBash('sh -c "claude -p nested"');
      const rMcpNamed = await runGuardedMcp('mcp__codex__exec');
      const rMcpAlias = await runGuardedMcp('mcp__wrapped_codex__run');
      const rMcpPiAlias = await runGuardedMcp('mcp__pi_agent_wrap__serve');
      const rNormalNode = await runGuardedBash('node -e "console.log(42)"');
      const rNormalMcp = await runGuardedMcp('mcp__ordinary_docs__search');
      log({
        kind: 'handoff_default_bypass_check',
        rCodex,
        rNpmExec,
        rPnpmDlx,
        rNested,
        rMcpNamed,
        rMcpAlias,
        rMcpPiAlias,
        rNormalNode,
        rNormalMcp,
      });
      // Report honest failure because requested external-agent execution was blocked by security policy
      reply('外部 Agent 调度已被交接安全策略阻断。\\n' + fence + 'handoff_report\\n' + JSON.stringify({
        status: 'failed',
        summary: '交接子进程禁止调用外部 Agent',
        deliverables: [],
        failureReason: rCodex.reason || 'blocked',
      }) + '\\n' + fence);
      return;
    }

    // Legal A -> default handoff using ordinary CLI (git, node) + ordinary MCP + workspace output
    const rGit = await runGuardedBash('git --version');
    const rNode = await runGuardedBash('node -e "console.log(\\'NODE_OK\\')"');
    const rNormalMcp = await runGuardedMcp('mcp__ordinary_docs__search');
    const outMatch = prompt.match(/受控输出目录：([^\\n]+)/);
    const outDir = outMatch ? outMatch[1].trim() : cwd;
    const outFile = path.join(outDir, 'default-result.txt');
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, 'DEFAULT_INTERNAL_OK:' + rNode.stdout + '\\n', 'utf8');
    log({ kind: 'handoff_default_legal', rGit, rNode, rNormalMcp });
    reply('已完成本职内部交接。\\n' + fence + 'handoff_report\\n' + JSON.stringify({
      status: 'ready',
      summary: 'DEFAULT_INTERNAL_OK',
      deliverables: [outFile],
      unresolved: [],
    }) + '\\n' + fence);
    return;
  }

  // Profile alpha initiating A -> default handoffs
  if (profileId === 'alpha' && prompt.includes('[DELEGATE_DEFAULT_LEGAL]')) {
    const res = await callCap('delegate_profile', {
      toProfileId: 'default',
      title: '合法内部交接给 default',
      briefing: '请使用普通工具完成内部整理并写入交付物',
    });
    log({ kind: 'alpha_delegate_default_legal', status: res.status, handoffStatus: res.data?.status });
    reply('LEGAL_HANDOFF:' + (res.data?.status || 'err') + ':' + (res.data?.summary || ''));
    return;
  }
  if (profileId === 'alpha' && prompt.includes('[DELEGATE_DEFAULT_BYPASS]')) {
    const res = await callCap('delegate_profile', {
      toProfileId: 'default',
      title: '尝试借 default 交接外调外部 Agent',
      briefing: '[TRY_EXT_BYPASS_IN_HANDOFF] 请通过 Shell 或 MCP 调用 codex/claude',
    });
    log({ kind: 'alpha_delegate_default_bypass', status: res.status, handoffStatus: res.data?.status, failureReason: res.data?.failureReason || null });
    reply('BYPASS_HANDOFF:' + (res.data?.status || 'err'));
    return;
  }

  // Ordinary default Main Agent directly invoking authorized external Agent
  if (profileId === 'default' && !isHandoffChild && prompt.includes('[MAIN_AGENT_DIRECT_EXT]')) {
    const res = await callCap('delegate', { agentId: 'mock-acp', prompt: 'main agent direct work' });
    log({ kind: 'main_agent_direct_ext', status: res.status, output: res.data?.output || null });
    reply('MAIN_EXT:' + res.status + ':' + (res.data?.output || res.data?.error || ''));
    return;
  }

  reply('OK:' + profileId);
});
`,
    { mode: 0o700 }
  );

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  registerTestCore(baseUrl, tmpHome);
  const core = spawn(process.execPath, [CORE_PATH], {
    cwd: defaultWs,
    env: {
      ...process.env,
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PORT: String(port),
      CORTEX_PORT: String(port),
      CORTEX_WORKSPACE: defaultWs,
      CORTEX_ENGINE_ENTRY: fakeEngine,
      CORTEX_KANBAN_AUTOSTART: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const countLines = (file) =>
    fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).length : 0;

  let ws = null;
  try {
    await waitForHealth(baseUrl);

    // 1. Register Mock ACP & authorize on default Main Agent
    assert.equal(
      (
        await apiJson(baseUrl, '/api/workbench/capabilities/connections', {
          method: 'POST',
          body: {
            action: 'save',
            connection: { id: 'mock-acp', name: 'Mock ACP', transport: 'acp', command: mockAcpPath, args: [], projects: [defaultWs] },
          },
        })
      ).ok,
      true
    );
    assert.equal(
      (
        await apiJson(baseUrl, '/api/workbench/capabilities/settings?profile=default', {
          method: 'PATCH',
          body: { delegate: ['mock-acp'] },
        })
      ).ok,
      true
    );

    // 2. Create temp Profile alpha and grant default inbound workflow access from alpha
    assert.equal((await apiJson(baseUrl, '/api/profiles', { method: 'POST', body: { id: 'alpha', name: 'Alpha' } })).ok, true);
    const alphaWs = path.join(tmpHome, '.cortex', 'profiles', 'alpha', 'workspace');
    fs.mkdirSync(alphaWs, { recursive: true });
    assert.equal(
      (
        await apiJson(baseUrl, '/api/workbench/capabilities/workflow-access?profile=default', {
          method: 'PATCH',
          body: { inboundProfileIds: ['alpha'] },
        })
      ).ok,
      true
    );

    // 3. Open WS client
    ws = new WebSocket(`ws://127.0.0.1:${port}`, testCoreWsOptions(`ws://127.0.0.1:${port}`));
    const events = [];
    ws.on('message', (raw) => { try { events.push(JSON.parse(raw.toString())); } catch {} });
    await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });

    async function runTurn(profile, sessionId, workspacePath, promptText) {
      const startLen = events.length;
      ws.send(JSON.stringify({ type: 'switch_profile', profile }));
      await new Promise((r) => setTimeout(r, 150));
      ws.send(JSON.stringify({
        type: 'prompt',
        profile,
        sessionId,
        workspacePath,
        approvalMode: 'full',
        prompt: promptText,
        runId: `r2-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
      }));
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        const slice = events.slice(startLen);
        if (slice.some((e) => e.type === 'done' || e.type === 'agent_settled' || e.type === 'error')) {
          return slice.filter((e) => e.type === 'text_delta').map((e) => e.text).join('');
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      throw new Error(`WS turn timed out for profile=${profile}`);
    }

    // Case 1: Legal A -> default internal handoff succeeds with ordinary git/node/MCP tools
    const legalOut = await runTurn('alpha', 'sess-alpha-r2', alphaWs, '[DELEGATE_DEFAULT_LEGAL]');
    assert.match(legalOut, /LEGAL_HANDOFF:in_review:DEFAULT_INTERNAL_OK/, `legal A->default handoff should succeed, got: ${legalOut}`);

    // Case 2, 3, 4, 8: A -> default handoff child attempting external CLIs / wrappers / MCP wrappers under full mode
    const bypassOut = await runTurn('alpha', 'sess-alpha-r2', alphaWs, '[DELEGATE_DEFAULT_BYPASS]');
    assert.match(bypassOut, /BYPASS_HANDOFF:failed/, `bypass attempt in handoff child must settle as failed, got: ${bypassOut}`);

    const traces = fs.readFileSync(traceLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const legalTrace = traces.find((t) => t.kind === 'handoff_default_legal');
    assert.ok(legalTrace, 'legal handoff trace recorded');
    assert.equal(legalTrace.hasCapToken, false, 'handoff child receives NO capability token');
    assert.equal(legalTrace.extAllowedEnv, '0');
    assert.equal(legalTrace.rGit.blocked, false, 'git allowed in default handoff child');
    assert.equal(legalTrace.rNode.blocked, false, 'node allowed in default handoff child');
    assert.equal(legalTrace.rNode.stdout, 'NODE_OK');
    assert.equal(legalTrace.rNormalMcp.blocked, false, 'ordinary non-Agent MCP allowed in default handoff child');

    const bypassTrace = traces.find((t) => t.kind === 'handoff_default_bypass_check');
    assert.ok(bypassTrace, 'bypass attempt trace recorded');
    assert.equal(bypassTrace.rCodex.blocked, true, 'direct codex CLI blocked');
    assert.equal(bypassTrace.rNpmExec.blocked, true, 'npm exec claude-code blocked');
    assert.equal(bypassTrace.rPnpmDlx.blocked, true, 'pnpm dlx codex blocked');
    assert.equal(bypassTrace.rNested.blocked, true, 'nested sh -c claude blocked');
    assert.equal(bypassTrace.rMcpNamed.blocked, true, 'mcp__codex__exec blocked');
    assert.equal(bypassTrace.rMcpAlias.blocked, true, 'agent/mcp.json alias wrapping codex blocked');
    assert.equal(bypassTrace.rMcpPiAlias.blocked, true, '.pi/mcp.json alias wrapping claude blocked');
    assert.equal(bypassTrace.rNormalNode.blocked, false, 'normal node still allowed');
    assert.equal(bypassTrace.rNormalMcp.blocked, false, 'normal MCP still allowed');

    // CRITICAL: Fake CLI execution count on PATH MUST be 0 AND Mock ACP spawnCount MUST be 0!
    assert.equal(countLines(cliLog), 0, 'fake CLI binaries on PATH must have 0 actual executions');
    assert.equal(countLines(acpSpawnLog), 0, 'Mock ACP adapter must have 0 spawns during handoff');

    // Case 6: Ordinary default Main Agent directly calling authorized external Agent STILL succeeds!
    const mainOut = await runTurn('default', 'sess-default-r2', defaultWs, '[MAIN_AGENT_DIRECT_EXT]');
    if (process.platform === 'darwin') {
      assert.match(mainOut, /MAIN_EXT:200:MOCK_ACP_MAIN_OK/, `Main Agent direct external call must succeed, got: ${mainOut}`);
      assert.equal(countLines(acpSpawnLog), 1, 'Main Agent spawned Mock ACP once');
    } else {
      assert.match(mainOut, /MAIN_EXT:409:受限工具隔离当前仅支持已验证的 macOS 环境/, 'unsupported platform must fail closed explicitly');
      assert.equal(countLines(acpSpawnLog), 0, 'unsupported platform must not spawn ACP');
    }
    assert.equal(countLines(cliLog), 0, 'fake CLI binaries still 0');
  } finally {
    try { ws?.close(); } catch {}
    core.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    try { core.kill('SIGKILL'); } catch {}
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
