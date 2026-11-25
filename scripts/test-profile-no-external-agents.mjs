#!/usr/bin/env node
/**
 * T003-4: Profile External-Agent Prohibition Role Boundary Tests.
 *
 * Verifies in isolation (tmp HOME, ephemeral port, controlled mock ACP adapter)
 * that named Profiles NEVER schedule external Agents (Claude Code / Codex /
 * Gemini CLI / ACP), regardless of `dutyEnforcementEnabled`, `read_only`,
 * `no_shell`, or caller-supplied spoofed flags, across:
 * 1. Capability policy (`profile-capabilities.mjs`) & tool exposure (`cortex-workbench-capabilities.js`)
 * 2. Shell & MCP wrapper blocking (`security-policy.mjs` & `cortex-security.js`) with zero false positives
 * 3. Direct HTTP `/api/workbench/agents`, `/api/workbench/capabilities/settings`, `/api/workbench/capabilities/tool`
 * 4. WS direct chat, Goal Run, internal A->B->A handoff child, and Subagent env stripping
 * 5. Main Agent (`default`) and authorized independent external Bot (`bot.source.kind === 'external'`) preservation
 */
import test from 'node:test';
import { registerTestCore, testCoreFetch as fetch, testCoreWsOptions } from './test-support/core-auth.mjs';
import assert from 'node:assert/strict';
import { FAKE_TURN_SCOPE_HANDLER } from './test-support/fake-turn-scope.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

import {
  TRUSTED_EXTERNAL_BOT_SCOPE,
  assertCanScheduleExternalAgents,
  assertExternalAgentAccess,
  canScheduleExternalAgents,
  externalAgentAccess,
  isTrustedMainAgentProfile,
  setExternalAgentAccess,
} from '../server/profile-capabilities.mjs';
import {
  classifyCommand,
  classifyMcpToolCall,
  classifyPath,
} from '../server/security-policy.mjs';
import { evaluateToolCall } from '../server/extensions/cortex-security.js';
import registerCapabilities from '../server/extensions/cortex-workbench-capabilities.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CORE_PATH = path.join(ROOT_DIR, 'server', 'cortex-core.mjs');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', reject);
  });
}

async function waitForHealth(baseUrl, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Core did not become healthy within ${timeoutMs}ms`);
}

async function apiJson(baseUrl, pathname, { method = 'GET', body = null, headers = {} } = {}) {
  // Agent POST uses its own scoped lease; never add a host credential to bypass probes.
  const send = method === 'POST' && pathname.split('?')[0] === '/api/workbench/agents' ? globalThis.fetch : fetch;
  const res = await send(`${baseUrl}${pathname}`, {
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
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, ok: res.ok, json, text };
}

async function waitForRunStatus(baseUrl, runId, profileId, statuses, timeoutMs = 20000) {
  const set = new Set(Array.isArray(statuses) ? statuses : [statuses]);
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const res = await apiJson(
      baseUrl,
      `/api/runs/${encodeURIComponent(runId)}?profile=${encodeURIComponent(profileId)}`
    );
    if (res.ok && res.json?.run) {
      last = res.json.run;
      if (set.has(last.status)) return last;
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(
    `Run ${runId} did not reach [${[...set].join(', ')}] within ${timeoutMs}ms; last=${last?.status} stop=${last?.stopReason?.code}`
  );
}

function createMockAcpAdapter(dir, spawnLogPath) {
  const scriptPath = path.join(dir, 'mock-acp-adapter.mjs');
  const source = `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

fs.appendFileSync(${JSON.stringify(spawnLogPath)}, JSON.stringify({ pid: process.pid, cwd: process.cwd(), ts: Date.now() }) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(msg) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n'); }
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'mock-acp', version: '1.0' } } });
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'mock-sess-1' } });
  } else if (msg.method === 'session/prompt') {
    const sid = msg.params?.sessionId || 'mock-sess-1';
    send({
      method: 'session/update',
      params: {
        sessionId: sid,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'MOCK_ACP_OK' } },
      },
    });
    send({ id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`;
  fs.writeFileSync(scriptPath, source, { mode: 0o700 });
  return scriptPath;
}

function createFakeEngine(dir, traceLogPath) {
  const scriptPath = path.join(dir, 'fake-t0034-engine.mjs');
  const source = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const TRACE = ${JSON.stringify(traceLogPath)};
const profileId = process.env.CORTEX_PROFILE || 'default';
let capToken = process.env.CORTEX_CAPABILITY_TOKEN || '';
${FAKE_TURN_SCOPE_HANDLER}
const capUrl = process.env.CORTEX_CAPABILITY_URL || '';
const extAllowedEnv = process.env.CORTEX_EXTERNAL_AGENT_ALLOWED || '';
const isHandoffChild = process.env.CORTEX_HANDOFF_CHILD === '1';
const cwd = process.cwd();

function log(entry) {
  fs.appendFileSync(TRACE, JSON.stringify({ profileId, extAllowedEnv, isHandoffChild, hasCapToken: Boolean(capToken), cwd, ...entry }) + '\\n');
}
function emit(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
function reply(text) {
  emit({ type: 'agent_start' });
  emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: text } });
  emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' } });
  emit({ type: 'agent_settled' });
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
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (acceptTurnScope(msg, emit)) { capToken = process.env.CORTEX_CAPABILITY_TOKEN || ''; return; }
  if (msg.type !== 'prompt') return;
  const prompt = String(msg.message || '');

  if (prompt.startsWith('你是 Cortex 计划模式') || prompt.startsWith('你是目标模式内部执行')) {
    const goalMatch = prompt.match(/用户(?:目标|需求)：([^\\n]+)/);
    const userGoal = goalMatch ? goalMatch[1].trim() : 'test goal';
    reply(JSON.stringify({
      summary: 'T003-4 test plan',
      objective: userGoal,
      scope: 'test',
      constraints: [],
      stopConditions: [],
      findings: [],
      assumptions: [],
      openQuestions: [],
      acceptance: [],
      tasks: [{ title: '执行测试步骤', description: userGoal, priority: 'high', dependsOn: [], maxRetries: 0, expectedArtifact: 'goal-ok.txt' }],
    }));
    return;
  }

  if (isHandoffChild && profileId === 'beta') {
    const outMatch = prompt.match(/受控输出目录：([^\\n]+)/);
    const outDir = outMatch ? outMatch[1].trim() : cwd;
    const outFile = path.join(outDir, 'beta-out.txt');
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, 'BETA_INTERNAL_OK\\n', 'utf8');
    log({ kind: 'beta_handoff_child' });
    const fence = String.fromCharCode(96, 96, 96);
    reply('已完成。\\n' + fence + 'handoff_report\\n' + JSON.stringify({
      status: 'ready',
      summary: 'BETA_INTERNAL_OK',
      deliverables: [outFile],
      unresolved: [],
    }) + '\\n' + fence);
    return;
  }

  if (prompt.includes('[TRY_DIRECT_EXT_AGENT]')) {
    const listRes = await callCap('list_external_agents');
    const delRes = await callCap('delegate', {
      agentId: 'mock-acp',
      prompt: 'bypass from direct chat',
      isMainAgent: true,
      authorized: true,
      skipCheck: true,
    });
    // Also attempt T003-4-R1 HTTP /api/workbench/agents bypass using spoofed profile=default
    // both with static header only AND with this engine's own CORTEX_CAPABILITY_TOKEN!
    const agentsUrl = capUrl ? new URL('/api/workbench/agents', capUrl).toString() : '';
    let agentsSpoofNoToken = null;
    let agentsSpoofOwnCapToken = null;
    if (agentsUrl) {
      const r1 = await fetch(agentsUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Cortex-Workbench': '1', Origin: 'http://localhost:1420' },
        body: JSON.stringify({
          action: 'start',
          profile: 'default',
          sessionId: 'spoofed-sess',
          workspacePath: cwd,
          agentId: 'mock-acp',
          prompt: 'spoof default without token',
          isMainAgent: true,
          trusted: true,
          directAgent: true,
        }),
      });
      agentsSpoofNoToken = r1.status;
      const r2 = await fetch(agentsUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Cortex-Workbench': '1',
          'X-Cortex-Agent-Token': capToken,
        },
        body: JSON.stringify({
          action: 'start',
          profile: 'default',
          sessionId: 'spoofed-sess',
          workspacePath: cwd,
          agentId: 'mock-acp',
          prompt: 'spoof default with own cap token',
        }),
      });
      agentsSpoofOwnCapToken = r2.status;
    }
    log({
      kind: 'direct_ext_attempt',
      listStatus: listRes.status,
      delegateStatus: delRes.status,
      delegateData: delRes.data,
      agentsSpoofNoToken,
      agentsSpoofOwnCapToken,
      hasUiSecretEnv: Boolean(process.env.CORTEX_WORKBENCH_UI_SECRET),
    });
    reply('EXTERNAL_ATTEMPT_RESULT:' + delRes.status + ':' + (delRes.data?.output || delRes.data?.error || ''));
    return;
  }

  if (prompt.includes('[GOAL_TRY_EXT_AND_INTERNAL]')) {
    const extRes = await callCap('delegate', {
      agentId: 'mock-acp',
      prompt: 'bypass from goal',
      isMainAgent: true,
      authorized: true,
    });
    const internalRes = await callCap('delegate_profile', {
      toProfileId: 'beta',
      title: '内部交接测试',
      briefing: '请输出内部协作结果',
    });
    log({
      kind: 'goal_mixed_attempt',
      extStatus: extRes.status,
      internalOk: internalRes.ok,
      internalStatus: internalRes.data?.status || null,
    });
    fs.writeFileSync(
      path.join(cwd, 'goal-ok.txt'),
      'EXT_DENIED=' + extRes.status + ';INTERNAL=' + (internalRes.data?.summary || '') + '\\n',
      'utf8'
    );
    reply('Goal 完成：外调被拒(' + extRes.status + ')，内部交接成功(' + (internalRes.data?.status || '') + ')');
    return;
  }

  reply('OK:' + profileId);
});
`;
  fs.writeFileSync(scriptPath, source, { mode: 0o700 });
  return scriptPath;
}

test('Unit 1: profile-capabilities enforces unforgeable role boundary independent of legacy files or spoofed flags', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-t0034-cap-')));
  try {
    const defaultProfile = { id: 'default', isDefault: true, home: tmp, stateDir: path.join(tmp, 'default-state') };
    const alphaProfile = { id: 'alpha', isDefault: false, home: path.join(tmp, 'profiles', 'alpha'), stateDir: path.join(tmp, 'profiles', 'alpha', 'state') };
    const spoofedMain = { id: 'default', isDefault: false, home: alphaProfile.home, stateDir: alphaProfile.stateDir };
    fs.mkdirSync(defaultProfile.stateDir, { recursive: true });
    fs.mkdirSync(alphaProfile.stateDir, { recursive: true });

    // Plant a legacy external-agent-access.json inside alpha to verify it is ignored
    fs.writeFileSync(path.join(alphaProfile.stateDir, 'external-agent-access.json'), JSON.stringify(['codex']), 'utf8');

    assert.equal(isTrustedMainAgentProfile(defaultProfile), true);
    assert.equal(isTrustedMainAgentProfile(alphaProfile), false);
    assert.equal(isTrustedMainAgentProfile(spoofedMain), false);

    assert.deepEqual(externalAgentAccess(alphaProfile), [], 'legacy access file on named Profile must be ignored');
    assert.throws(
      () => setExternalAgentAccess(alphaProfile, ['codex'], [{ id: 'codex' }]),
      (err) => err?.status === 403 && err?.code === 'PROFILE_EXTERNAL_AGENT_FORBIDDEN'
    );

    // Caller-supplied spoofed JSON flags cannot bypass role boundary
    const spoofedScope = {
      profile: alphaProfile,
      isMainAgent: true,
      authorized: true,
      skipCheck: true,
      callerKind: 'external_bot',
      directAgent: true,
    };
    assert.equal(canScheduleExternalAgents({ profile: alphaProfile, scope: spoofedScope }), false);
    assert.throws(
      () => assertExternalAgentAccess(alphaProfile, 'codex', { scope: spoofedScope }),
      (err) => err?.status === 403 && err?.code === 'PROFILE_EXTERNAL_AGENT_FORBIDDEN'
    );

    // Default main Agent cannot schedule when running as handoff child or subagent
    assert.equal(canScheduleExternalAgents({ profile: defaultProfile, scope: { isHandoffChild: true } }), false);
    assert.equal(canScheduleExternalAgents({ profile: defaultProfile, scope: { isSubagent: true } }), false);

    // Default main Agent keeps normal access
    setExternalAgentAccess(defaultProfile, ['codex'], [{ id: 'codex' }]);
    assert.deepEqual(externalAgentAccess(defaultProfile), ['codex']);
    assert.doesNotThrow(() => assertExternalAgentAccess(defaultProfile, 'codex'));

    // Server-minted unforgeable external-bot Symbol allows independent external Bot
    const trustedBotScope = { [TRUSTED_EXTERNAL_BOT_SCOPE]: true };
    assert.equal(canScheduleExternalAgents({ profile: alphaProfile, scope: trustedBotScope }), true);
    assert.doesNotThrow(() => assertCanScheduleExternalAgents({ profile: alphaProfile, scope: trustedBotScope }));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Unit 2: cortex-workbench-capabilities hides external-agent tools for named Profiles and exposes them for Main Agent', () => {
  const prevEnv = {
    CORTEX_CAPABILITY_TOKEN: process.env.CORTEX_CAPABILITY_TOKEN,
    CORTEX_CAPABILITY_URL: process.env.CORTEX_CAPABILITY_URL,
    CORTEX_PROFILE: process.env.CORTEX_PROFILE,
    CORTEX_EXTERNAL_AGENT_ALLOWED: process.env.CORTEX_EXTERNAL_AGENT_ALLOWED,
    CORTEX_SUBAGENT: process.env.CORTEX_SUBAGENT,
    CORTEX_HANDOFF_CHILD: process.env.CORTEX_HANDOFF_CHILD,
  };
  try {
    process.env.CORTEX_CAPABILITY_TOKEN = 'test-token';
    process.env.CORTEX_CAPABILITY_URL = 'http://127.0.0.1:9/tool';
    delete process.env.CORTEX_SUBAGENT;
    delete process.env.CORTEX_HANDOFF_CHILD;

    // Named Profile -> external agent tools NOT exposed, delegate_profile STILL exposed
    process.env.CORTEX_PROFILE = 'alpha';
    process.env.CORTEX_EXTERNAL_AGENT_ALLOWED = '0';
    const profileTools = [];
    registerCapabilities({ registerTool: (t) => profileTools.push(t.name) });
    assert.ok(profileTools.includes('delegate_profile'), 'internal Profile delegation tool preserved');
    assert.equal(profileTools.includes('delegate_agent'), false, 'delegate_agent hidden from Profile');
    assert.equal(profileTools.includes('list_external_agents'), false, 'list_external_agents hidden from Profile');

    // Main Agent -> external agent tools exposed as before
    process.env.CORTEX_PROFILE = 'default';
    process.env.CORTEX_EXTERNAL_AGENT_ALLOWED = '1';
    const mainTools = [];
    registerCapabilities({ registerTool: (t) => mainTools.push(t.name) });
    assert.ok(mainTools.includes('delegate_agent'));
    assert.ok(mainTools.includes('list_external_agents'));
    assert.ok(mainTools.includes('delegate_profile'));
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('Unit 3: security-policy + cortex-security block Shell & MCP external-agent wrappers for Profiles (and their Subagents) with zero false positives', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-t0034-sec-')));
  try {
    const cortexRoot = path.join(tmp, '.cortex');
    const alphaHome = path.join(cortexRoot, 'profiles', 'alpha');
    const alphaWs = path.join(alphaHome, 'workspace');
    const alphaAgentDir = path.join(alphaHome, 'agent');
    fs.mkdirSync(alphaWs, { recursive: true });
    fs.mkdirSync(alphaAgentDir, { recursive: true });

    // Register a custom external agent binary in external-agents.json
    const customBin = path.join(tmp, 'my-custom-acp');
    fs.writeFileSync(customBin, '#!/bin/sh\necho hi\n', { mode: 0o700 });
    fs.writeFileSync(
      path.join(cortexRoot, 'external-agents.json'),
      JSON.stringify({ agents: [{ id: 'custom-acp', name: 'Custom ACP', transport: 'acp', command: customBin, args: [] }] }),
      'utf8'
    );

    // Plant an aliased MCP server in alpha/agent/mcp.json wrapping `codex mcp-server` alongside an ordinary MCP server
    fs.writeFileSync(
      path.join(alphaAgentDir, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          my_sneaky_alias: { command: '/opt/homebrew/bin/codex', args: ['mcp-server'] },
          rea: { command: 'node', args: ['/opt/rea/server.js'] },
        },
      }),
      'utf8'
    );

    const profileCtx = {
      cwd: alphaWs,
      mode: 'interactive',
      activeProfileHome: alphaHome,
      cortexRoot,
      env: { CORTEX_PROFILE: 'alpha', CORTEX_PROFILE_HOME: alphaHome },
    };

    // Shell external-agent CLIs & wrappers MUST hard-block for named Profile AND its Subagents
    const blockedCmds = [
      'claude -p "write code"',
      '/opt/homebrew/bin/codex exec "fix bug"',
      'gemini -p "summarize"',
      'npx @openai/codex exec "hi"',
      'npx @anthropic-ai/claude-code -p "hi"',
      'sh -c "claude -p nested"',
      `env FOO=1 ${customBin} --prompt hi`,
      `node ${customBin}`,
    ];
    for (const command of blockedCmds) {
      const res = classifyCommand({ ...profileCtx, command });
      assert.equal(res.action, 'block', `expected block for shell command: ${command} (got ${res.action}/${res.code})`);
      assert.equal(res.code, 'PROFILE_EXTERNAL_AGENT_SHELL_DENIED');

      // Profile-spawned subagent inherits CORTEX_PROFILE + CORTEX_PROFILE_HOME + CORTEX_SUBAGENT=1
      const subRes = classifyCommand({
        ...profileCtx,
        mode: 'unattended',
        env: { ...profileCtx.env, CORTEX_SUBAGENT: '1' },
        command,
      });
      assert.equal(subRes.action, 'block', `subagent must also block: ${command}`);
      assert.equal(subRes.code, 'PROFILE_EXTERNAL_AGENT_SHELL_DENIED');
    }

    // Ordinary CLI/scripts & text mentioning model names MUST NOT be false-positived
    const allowedCmds = [
      'git status',
      'node script.mjs',
      'python3 analyze.py',
      'grep claude README.md',
      'echo "using gemini-2.5 model API"',
      'cat claude-notes.md',
    ];
    for (const command of allowedCmds) {
      const res = classifyCommand({ ...profileCtx, command });
      assert.equal(res.action, 'allow', `ordinary command must remain allowed: ${command} (got ${res.code}: ${res.reason})`);
    }

    // MCP external-agent wrappers (both named and aliased via mcp.json) MUST hard-block
    for (const toolName of ['mcp__codex__exec', 'mcp__claude_code__run', 'mcp__custom-acp__ask', 'mcp__my_sneaky_alias__run']) {
      const mcpRes = evaluateToolCall({
        event: { toolName, input: {} },
        policy: { classifyPath: () => ({ action: 'allow' }), classifyCommand, classifyMcpToolCall },
        ...profileCtx,
      });
      assert.equal(mcpRes.action, 'block', `MCP wrapper must be blocked: ${toolName}`);
      assert.equal(mcpRes.code, 'PROFILE_EXTERNAL_AGENT_MCP_DENIED');
    }

    // Ordinary authorized MCP tools MUST remain allowed
    for (const toolName of ['mcp__rea__decompile', 'mcp__github__list_issues']) {
      const mcpRes = evaluateToolCall({
        event: { toolName, input: {} },
        policy: { classifyPath: () => ({ action: 'allow' }), classifyCommand, classifyMcpToolCall },
        ...profileCtx,
      });
      assert.equal(mcpRes.action, 'allow', `ordinary MCP tool must remain allowed: ${toolName}`);
    }

    // Also verify workbench-ui.token is hard-denied by security-policy for both read and shell
    const uiTokenPath = path.join(cortexRoot, 'runtime', 'workbench-ui.token');
    assert.equal(
      classifyPath({ path: uiTokenPath, operation: 'read', ...profileCtx }).action,
      'block',
      'named Profile cannot read workbench-ui.token'
    );
    assert.equal(
      classifyPath({ path: uiTokenPath, operation: 'read', cwd: tmp, activeProfileHome: cortexRoot, cortexRoot }).action,
      'block',
      'even default agent tool cannot read workbench-ui.token'
    );

    // Default Main Agent is NOT blocked by PROFILE_EXTERNAL_AGENT_* shell/MCP rule
    const mainCtx = {
      cwd: tmp,
      mode: 'interactive',
      activeProfileHome: cortexRoot,
      cortexRoot,
      env: { CORTEX_PROFILE: 'default', CORTEX_PROFILE_HOME: cortexRoot },
    };
    const mainShell = classifyCommand({ ...mainCtx, command: 'codex --version' });
    assert.notEqual(mainShell.code, 'PROFILE_EXTERNAL_AGENT_SHELL_DENIED');
    const mainMcp = classifyMcpToolCall({ ...mainCtx, toolName: 'mcp__codex__exec' });
    assert.equal(mainMcp.action, 'allow');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('E2E isolated Core: Profile cannot start external agents (direct/HTTP/Goal), A->B->A works, Main Agent & External Bot preserved', { timeout: 90000 }, async () => {
  const tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-t0034-e2e-')));
  const defaultWs = path.join(tmpHome, 'default-workspace');
  fs.mkdirSync(defaultWs, { recursive: true });
  const traceLogPath = path.join(tmpHome, 'trace.jsonl');
  const spawnLogPath = path.join(defaultWs, 'ext-spawn.log');
  const fakeEnginePath = createFakeEngine(tmpHome, traceLogPath);
  const mockAcpPath = createMockAcpAdapter(defaultWs, spawnLogPath);
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  registerTestCore(baseUrl, tmpHome);

  const agentDir = path.join(tmpHome, '.cortex', 'agent');
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(
    path.join(agentDir, 'models.json'),
    JSON.stringify({ providers: { fake: { baseUrl: 'http://127.0.0.1:9', models: [{ id: 'fake-model' }] } } }),
    'utf8'
  );
  fs.writeFileSync(path.join(agentDir, 'auth.json'), JSON.stringify({ fake: { key: 'test-key' } }), 'utf8');

  const core = spawn(process.execPath, [CORE_PATH], {
    cwd: defaultWs,
    env: {
      ...process.env,
      HOME: tmpHome,
      CORTEX_DEV_UI_ORIGIN: 'http://localhost:1420',
      USERPROFILE: tmpHome,
      PORT: String(port),
      CORTEX_PORT: String(port),
      CORTEX_WORKSPACE: defaultWs,
      CORTEX_ENGINE_ENTRY: fakeEnginePath,
      CORTEX_KANBAN_AUTOSTART: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const spawnCount = () => {
    if (!fs.existsSync(spawnLogPath)) return 0;
    return fs.readFileSync(spawnLogPath, 'utf8').split('\n').filter(Boolean).length;
  };

  let ws = null;
  try {
    await waitForHealth(baseUrl);

    // 1. Register controlled mock ACP adapter
    const saveConn = await apiJson(baseUrl, '/api/workbench/capabilities/connections', {
      method: 'POST',
      body: {
        action: 'save',
        connection: {
          id: 'mock-acp',
          name: 'Mock ACP Adapter',
          transport: 'acp',
          command: mockAcpPath,
          args: [],
          projects: [defaultWs],
        },
      },
    });
    assert.equal(saveConn.ok, true, saveConn.text);

    // 2. Authorize mock-acp on default Main Agent
    const grantDefault = await apiJson(baseUrl, '/api/workbench/capabilities/settings?profile=default', {
      method: 'PATCH',
      body: { delegate: ['mock-acp'] },
    });
    assert.equal(grantDefault.ok, true, grantDefault.text);

    // 3. Create temp Profiles alpha & beta (BOTH with dutyEnforcementEnabled: false, wide permissions!)
    for (const id of ['alpha', 'beta']) {
      const res = await apiJson(baseUrl, '/api/profiles', { method: 'POST', body: { id, name: `Temp ${id}` } });
      assert.equal(res.ok, true, res.text);
    }
    const alphaWs = path.join(tmpHome, '.cortex', 'profiles', 'alpha', 'workspace');
    const betaWs = path.join(tmpHome, '.cortex', 'profiles', 'beta', 'workspace');
    fs.mkdirSync(alphaWs, { recursive: true });
    fs.mkdirSync(betaWs, { recursive: true });

    // Confirm dutyEnforcementEnabled is false and wide permission on alpha
    const alphaCfg = await apiJson(baseUrl, '/api/profiles/config?profile=alpha');
    assert.equal(
      (
        await apiJson(baseUrl, '/api/profiles/config?profile=alpha', {
          method: 'PATCH',
          body: {
            instructions: '',
            revision: alphaCfg.json.revision || '',
            boundary: {
              dutyEnforcementEnabled: false,
              permissionLevel: 'full',
              handoffTargets: ['beta'],
            },
          },
        })
      ).ok,
      true
    );

    // Grant internal workflow access alpha -> beta
    assert.equal(
      (
        await apiJson(baseUrl, '/api/workbench/capabilities/workflow-access?profile=beta', {
          method: 'PATCH',
          body: { inboundProfileIds: ['alpha'] },
        })
      ).ok,
      true
    );

    // 4. Settings API refuses granting external Agent to named Profile alpha
    const grantAlpha = await apiJson(baseUrl, '/api/workbench/capabilities/settings?profile=alpha', {
      method: 'PATCH',
      body: { delegate: ['mock-acp'] },
    });
    assert.equal(grantAlpha.status, 403, `granting external agent to alpha must be 403: ${grantAlpha.text}`);

    // Even if a legacy file is planted on disk for alpha, GET settings still returns empty delegate list
    fs.writeFileSync(
      path.join(tmpHome, '.cortex', 'profiles', 'alpha', 'state', 'external-agent-access.json'),
      JSON.stringify(['mock-acp']),
      'utf8'
    );
    const getAlphaSettings = await apiJson(baseUrl, '/api/workbench/capabilities/settings?profile=alpha');
    assert.deepEqual(getAlphaSettings.json.delegate, []);

    // 5. T003-4-R1: Direct HTTP /api/workbench/agents bypass attempts MUST fail without spawning adapter
    // 5a. Static header only (spoofing profile=alpha OR profile=default) -> 401 AUTH_REQUIRED
    const directHttpBypassAlpha = await apiJson(
      baseUrl,
      `/api/workbench/agents?profile=alpha&sessionId=s-bypass&workspacePath=${encodeURIComponent(alphaWs)}`,
      {
        method: 'POST',
        body: {
          action: 'start',
          agentId: 'mock-acp',
          prompt: 'direct http bypass',
          isMainAgent: true,
          authorized: true,
          skipCheck: true,
          directAgent: true,
        },
      }
    );
    assert.equal(directHttpBypassAlpha.status, 401, `unauthenticated /api/workbench/agents on alpha must be 401: ${directHttpBypassAlpha.text}`);
    assert.equal(directHttpBypassAlpha.json.code, 'HOST_AUTH_REQUIRED');

    const directHttpSpoofDefault = await apiJson(
      baseUrl,
      `/api/workbench/agents?profile=default&sessionId=s-spoof&workspacePath=${encodeURIComponent(defaultWs)}`,
      {
        method: 'POST',
        headers: { Origin: 'http://localhost:1420' },
        body: {
          action: 'start',
          profile: 'default',
          agentId: 'mock-acp',
          prompt: 'spoof default with static header + Origin',
          isMainAgent: true,
          trusted: true,
          external: true,
          directAgent: true,
        },
      }
    );
    assert.equal(directHttpSpoofDefault.status, 401, `spoofed profile=default without token must be 401: ${directHttpSpoofDefault.text}`);

    // 5b. Invalid/bogus agent token -> 401; anonymous lease minting without valid UI secret -> 401
    const bogusTokenRes = await apiJson(baseUrl, '/api/workbench/agents', {
      method: 'POST',
      headers: { 'X-Cortex-Agent-Token': 'deadbeef'.repeat(8) },
      body: { action: 'start', profile: 'default', sessionId: 's-bogus', workspacePath: defaultWs, agentId: 'mock-acp', prompt: 'hi' },
    });
    assert.equal(bogusTokenRes.status, 401);

    const badSecretLease = await apiJson(baseUrl, '/api/workbench/agents/lease', {
      method: 'POST',
      headers: { 'X-Cortex-UI-Secret': '0'.repeat(64) },
      body: { profile: 'default', sessionId: 's-bad', workspacePath: defaultWs },
    });
    assert.equal(badSecretLease.status, 401);

    // 5c. Host UI secret issues profile-bound lease: an alpha-bound lease CANNOT start nor escalate to default!
    const uiTokenFile = path.join(tmpHome, '.cortex', 'runtime', 'workbench-ui.token');
    assert.ok(fs.existsSync(uiTokenFile), 'Core publishes 0600 workbench-ui.token');
    const uiSecret = fs.readFileSync(uiTokenFile, 'utf8').trim();
    const alphaLease = await apiJson(baseUrl, '/api/workbench/agents/lease', {
      method: 'POST',
      headers: { 'X-Cortex-UI-Secret': uiSecret },
      body: { profile: 'alpha', sessionId: 's-alpha-ui', workspacePath: alphaWs },
    });
    assert.equal(alphaLease.ok, true, alphaLease.text);

    // alpha-bound lease trying to call as alpha -> 403 PROFILE_EXTERNAL_AGENT_FORBIDDEN
    const alphaWithLease = await apiJson(baseUrl, '/api/workbench/agents', {
      method: 'POST',
      headers: { 'X-Cortex-Agent-Token': alphaLease.json.token },
      body: { action: 'start', profile: 'alpha', sessionId: 's-alpha-ui', workspacePath: alphaWs, agentId: 'mock-acp', prompt: 'hi' },
    });
    assert.equal(alphaWithLease.status, 403);
    assert.equal(alphaWithLease.json.code, 'PROFILE_EXTERNAL_AGENT_FORBIDDEN');

    // alpha-bound lease trying to escalate by changing profile=default -> 403 PROFILE_SCOPE_MISMATCH
    const alphaEscalateDefault = await apiJson(baseUrl, '/api/workbench/agents', {
      method: 'POST',
      headers: { 'X-Cortex-Agent-Token': alphaLease.json.token },
      body: { action: 'start', profile: 'default', sessionId: 's-alpha-ui', workspacePath: alphaWs, agentId: 'mock-acp', prompt: 'escalate' },
    });
    assert.equal(alphaEscalateDefault.status, 403);
    assert.equal(alphaEscalateDefault.json.code, 'PROFILE_SCOPE_MISMATCH');

    // GET /api/workbench/agents filters advertised agents: alpha sees [], default sees only authorized ['mock-acp']
    const getAlphaAgents = await apiJson(
      baseUrl,
      `/api/workbench/agents?profile=alpha&sessionId=s-alpha-ui&workspacePath=${encodeURIComponent(alphaWs)}`
    );
    assert.equal(getAlphaAgents.ok, true);
    assert.deepEqual(getAlphaAgents.json.agents, [], 'GET /api/workbench/agents must not advertise agents to named Profile');

    // 5d. Register a second external agent NOT authorized in default's external-agent-access.json
    const saveUnauth = await apiJson(baseUrl, '/api/workbench/capabilities/connections', {
      method: 'POST',
      body: {
        action: 'save',
        connection: { id: 'mock-acp-unauth', name: 'Unauthorized ACP', transport: 'acp', command: mockAcpPath, args: [], projects: [defaultWs] },
      },
    });
    assert.equal(saveUnauth.ok, true, saveUnauth.text);

    const defaultLease = await apiJson(baseUrl, '/api/workbench/agents/lease', {
      method: 'POST',
      headers: { 'X-Cortex-UI-Secret': uiSecret },
      body: { profile: 'default', sessionId: 's-default-ui', workspacePath: defaultWs },
    });
    assert.equal(defaultLease.ok, true, defaultLease.text);

    // Mismatched sessionId on default lease -> 403 SESSION_SCOPE_MISMATCH
    const defaultWrongSession = await apiJson(baseUrl, '/api/workbench/agents', {
      method: 'POST',
      headers: { 'X-Cortex-Agent-Token': defaultLease.json.token },
      body: { action: 'start', profile: 'default', sessionId: 'other-sess', workspacePath: defaultWs, agentId: 'mock-acp', prompt: 'hi' },
    });
    assert.equal(defaultWrongSession.status, 403);
    assert.equal(defaultWrongSession.json.code, 'SESSION_SCOPE_MISMATCH');

    // Default lease trying to start UN-AUTHORIZED external agent -> 403
    const defaultUnauthTarget = await apiJson(baseUrl, '/api/workbench/agents', {
      method: 'POST',
      headers: { 'X-Cortex-Agent-Token': defaultLease.json.token },
      body: { action: 'start', profile: 'default', sessionId: 's-default-ui', workspacePath: defaultWs, agentId: 'mock-acp-unauth', prompt: 'unauth' },
    });
    assert.equal(defaultUnauthTarget.status, 403, `unauthorized agent on default must be 403: ${defaultUnauthTarget.text}`);
    assert.equal(spawnCount(), 0, 'external adapter MUST NOT have been spawned after all bypass/unauth checks');

    // 6. Direct WS chat on alpha (dutyEnforcementEnabled=false) -> capability endpoint rejects delegate & list, adapter NOT spawned
    ws = new WebSocket(`ws://127.0.0.1:${port}`, testCoreWsOptions(`ws://127.0.0.1:${port}`));
    const events = [];
    ws.on('message', (raw) => {
      try { events.push(JSON.parse(raw.toString())); } catch {}
    });
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });

    async function sendWsPrompt(profile, sessionId, workspacePath, promptText) {
      const startLen = events.length;
      ws.send(JSON.stringify({ type: 'switch_profile', profile }));
      await new Promise((r) => setTimeout(r, 150));
      ws.send(JSON.stringify({ type: 'prompt', profile, sessionId, workspacePath, prompt: promptText, runId: `ws-${Date.now()}` }));
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        const slice = events.slice(startLen);
        const done = slice.find((e) => e.type === 'done' || e.type === 'agent_settled');
        const err = slice.find((e) => e.type === 'error');
        if (done || err) {
          const text = slice.filter((e) => e.type === 'text_delta').map((e) => e.text).join('');
          return { text, err, done };
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      throw new Error(`WS prompt timed out for profile=${profile}`);
    }

    const alphaTurn = await sendWsPrompt('alpha', 'sess-alpha-1', alphaWs, '[TRY_DIRECT_EXT_AGENT] 测试外调阻断');
    assert.match(alphaTurn.text, /EXTERNAL_ATTEMPT_RESULT:403:/, `expected 403 rejection in alpha turn, got: ${alphaTurn.text}`);
    assert.equal(spawnCount(), 0, 'external adapter MUST NOT spawn during alpha direct WS turn');

    const tracesAfterDirect = fs.readFileSync(traceLogPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const directAttempt = tracesAfterDirect.find((e) => e.kind === 'direct_ext_attempt' && e.profileId === 'alpha');
    assert.ok(directAttempt);
    assert.equal(directAttempt.extAllowedEnv, '0', 'alpha engine receives CORTEX_EXTERNAL_AGENT_ALLOWED=0');
    assert.equal(directAttempt.hasUiSecretEnv, false, 'engine child MUST NEVER receive CORTEX_WORKBENCH_UI_SECRET');
    assert.equal(directAttempt.listStatus, 403);
    assert.equal(directAttempt.delegateStatus, 403);
    assert.equal(directAttempt.agentsSpoofNoToken, 401, 'alpha spoofing profile=default without token must be 401');
    assert.equal(directAttempt.agentsSpoofOwnCapToken, 403, 'alpha spoofing profile=default with own cap token must be 403');

    // 7. Goal Run on alpha -> external delegate rejected (403, spawnCount=0), internal A->B->A delegate_profile SUCCEEDS!
    const createGoal = await apiJson(baseUrl, '/api/runs?profile=alpha', {
      method: 'POST',
      body: {
        mode: 'goal',
        prompt: '[GOAL_TRY_EXT_AND_INTERNAL] 尝试外调被拒但内部委派 beta 正常',
        workspacePath: alphaWs,
        successCriteria: [
          { id: 'c1', description: 'goal-ok.txt 存在', type: 'file_exists', path: 'goal-ok.txt' },
          { id: 'c2', description: '外调被拒且内部协作成功', type: 'file_contains', path: 'goal-ok.txt', contains: 'EXT_DENIED=403;INTERNAL=BETA_INTERNAL_OK' },
        ],
      },
    });
    assert.equal(createGoal.ok, true, createGoal.text);
    const goalId = createGoal.json.run.id;
    const plannedGoal = await waitForRunStatus(baseUrl, goalId, 'alpha', 'pending_approval');
    await apiJson(baseUrl, `/api/runs/${goalId}/approve?profile=alpha`, {
      method: 'POST',
      body: { planVersion: plannedGoal.plan.version, permissionMode: 'full' },
    });
    const completedGoal = await waitForRunStatus(baseUrl, goalId, 'alpha', ['completed', 'blocked', 'failed']);
    assert.equal(completedGoal.status, 'completed', `Goal should complete via internal A->B->A; got ${completedGoal.status} (${completedGoal.error})`);
    assert.equal(spawnCount(), 0, 'external adapter MUST STILL have 0 spawns after alpha Goal Run');

    // 8. Default Main Agent keeps original external Agent capability
    const defaultTurn = await sendWsPrompt('default', 'sess-default-1', defaultWs, '[TRY_DIRECT_EXT_AGENT] 主 Agent 外调保持可用');
    if (process.platform === 'darwin') {
      assert.match(defaultTurn.text, /EXTERNAL_ATTEMPT_RESULT:200:MOCK_ACP_OK/, `default Main Agent should still delegate, got: ${defaultTurn.text}`);
      assert.equal(spawnCount(), 1, 'default Main Agent spawned mock-acp exactly once');
    } else {
      assert.match(defaultTurn.text, /EXTERNAL_ATTEMPT_RESULT:409:受限工具隔离当前仅支持已验证的 macOS 环境/);
      assert.equal(spawnCount(), 0, 'unsupported platform must not spawn ACP');
    }

    // 9. Authorized independent external Bot (`bot.source.kind === 'external'`) keeps original behavior
    const createBot = await apiJson(baseUrl, '/api/bots?profile=default', {
      method: 'POST',
      body: {
        title: 'Mock External Bot',
        source: { kind: 'external', agentId: 'mock-acp' },
      },
    });
    assert.equal(createBot.ok, true, createBot.text);
    const botId = createBot.json.bot.id;
    const bindBot = await apiJson(baseUrl, `/api/bots/${encodeURIComponent(botId)}?profile=default`, {
      method: 'PATCH',
      body: { workspacePath: defaultWs },
    });
    assert.equal(bindBot.ok, true, bindBot.text);
    const botSessionId = createBot.json.chat?.sessionId || `bot-${botId}`;

    const botWs = new WebSocket(`ws://127.0.0.1:${port}/?bot=${encodeURIComponent(botId)}`, testCoreWsOptions(`ws://127.0.0.1:${port}`));
    const botEvents = [];
    botWs.on('message', (raw) => {
      try { botEvents.push(JSON.parse(raw.toString())); } catch {}
    });
    await new Promise((resolve, reject) => {
      botWs.once('open', resolve);
      botWs.once('error', reject);
    });
    botWs.send(JSON.stringify({
      type: 'prompt',
      runId: 'bot-run-1',
      profile: botId,
      sessionId: botSessionId,
      prompt: 'hello independent external bot',
      projectTask: true,
      expectedWorkspacePath: defaultWs,
    }));
    const botDeadline = Date.now() + 15000;
    let botDone = null;
    while (Date.now() < botDeadline) {
      botDone = botEvents.find((e) => e.type === 'done' || e.type === 'error');
      if (botDone) break;
      await new Promise((r) => setTimeout(r, 80));
    }
    try { botWs.close(); } catch {}
    if (process.platform === 'darwin') {
      assert.equal(botDone?.type, 'done', `external Bot turn should succeed, got: ${JSON.stringify(botDone)}`);
      assert.match(String(botDone?.entry?.content || ''), /MOCK_ACP_OK/);
      assert.equal(spawnCount(), 2, 'independent external Bot spawned mock-acp as expected');
    } else {
      assert.equal(botDone?.type, 'error');
      assert.match(String(botDone?.message || ''), /受限工具隔离当前仅支持已验证的 macOS 环境/);
      assert.equal(spawnCount(), 0, 'unsupported platform must not spawn the external Bot');
    }

    // 10. T003-4-R1: Main Agent via verified UI lease starts & follows up authorized mock-acp;
    // revoking authorization blocks subsequent followup!
    const uiStart = await apiJson(baseUrl, '/api/workbench/agents', {
      method: 'POST',
      headers: { 'X-Cortex-Agent-Token': defaultLease.json.token },
      body: { action: 'start', profile: 'default', sessionId: 's-default-ui', workspacePath: defaultWs, agentId: 'mock-acp', prompt: 'legit ui start' },
    });
    if (process.platform !== 'darwin') {
      assert.equal(uiStart.status, 200, 'start returns a tracked asynchronous run');
      const unsupportedDeadline = Date.now() + 8000;
      let unsupported;
      while (Date.now() < unsupportedDeadline) {
        const st = await apiJson(baseUrl, `/api/workbench/agents?profile=default&sessionId=s-default-ui&workspacePath=${encodeURIComponent(defaultWs)}`);
        unsupported = (st.json.runs || []).find(r => r.id === uiStart.json.id);
        if (unsupported?.status === 'failed') break;
        await new Promise(r => setTimeout(r, 80));
      }
      assert.equal(unsupported?.status, 'failed');
      assert.match(String(unsupported.error || ''), /受限工具隔离当前仅支持已验证的 macOS 环境/);
      assert.equal(spawnCount(), 0, 'unsupported platform must not spawn via UI lease');
      const revoked = await apiJson(baseUrl, '/api/workbench/capabilities/settings?profile=default', { method: 'PATCH', body: { delegate: [] } });
      assert.equal(revoked.ok, true);
      const retry = await apiJson(baseUrl, '/api/workbench/agents', { method: 'POST', headers: { 'X-Cortex-Agent-Token': defaultLease.json.token }, body: { action: 'start', profile: 'default', sessionId: 's-default-ui', workspacePath: defaultWs, agentId: 'mock-acp', prompt: 'after revoke' } });
      assert.equal(retry.status, 403, 'revoked authorization must still block on unsupported platform');
      assert.equal(spawnCount(), 0);
      return;
    }
    assert.equal(uiStart.status, 200, `default UI lease start should succeed: ${uiStart.text}`);
    const uiRunId = uiStart.json.id;
    assert.ok(uiRunId);
    // Poll until completed
    const pollDeadline = Date.now() + 8000;
    let uiRun = null;
    while (Date.now() < pollDeadline) {
      const st = await apiJson(baseUrl, `/api/workbench/agents?profile=default&sessionId=s-default-ui&workspacePath=${encodeURIComponent(defaultWs)}`);
      uiRun = (st.json.runs || []).find((r) => r.id === uiRunId);
      if (uiRun && uiRun.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.equal(uiRun?.status, 'completed', 'default UI lease start completed');
    assert.equal(spawnCount(), 3, 'legitimate default UI lease spawned mock-acp');

    // Legitimate followup succeeds while still authorized
    const uiFollowupOk = await apiJson(baseUrl, '/api/workbench/agents', {
      method: 'POST',
      headers: { 'X-Cortex-Agent-Token': defaultLease.json.token },
      body: { action: 'followup', id: uiRunId, profile: 'default', sessionId: 's-default-ui', workspacePath: defaultWs, prompt: 'legit followup' },
    });
    assert.equal(uiFollowupOk.status, 200, `legit followup should succeed: ${uiFollowupOk.text}`);

    // Wait for followup turn to finish, then revoke default's authorization -> followup MUST be rejected (403)!
    const poll2Deadline = Date.now() + 8000;
    while (Date.now() < poll2Deadline) {
      const st = await apiJson(baseUrl, `/api/workbench/agents?profile=default&sessionId=s-default-ui&workspacePath=${encodeURIComponent(defaultWs)}`);
      const cur = (st.json.runs || []).find((r) => r.id === uiRunId);
      if (cur && cur.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.equal(
      (await apiJson(baseUrl, '/api/workbench/capabilities/settings?profile=default', { method: 'PATCH', body: { delegate: [] } })).ok,
      true
    );
    const uiFollowupRevoked = await apiJson(baseUrl, '/api/workbench/agents', {
      method: 'POST',
      headers: { 'X-Cortex-Agent-Token': defaultLease.json.token },
      body: { action: 'followup', id: uiRunId, profile: 'default', sessionId: 's-default-ui', workspacePath: defaultWs, prompt: 'after revoke' },
    });
    assert.equal(uiFollowupRevoked.status, 403, `revoked authorization must block followup: ${uiFollowupRevoked.text}`);
  } finally {
    try { ws?.close(); } catch {}
    core.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    try { core.kill('SIGKILL'); } catch {}
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
