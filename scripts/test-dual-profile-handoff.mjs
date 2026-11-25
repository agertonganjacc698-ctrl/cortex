/**
 * T003-1 Isolated Dual-Profile Delegation & Result Return E2E Regression Suite.
 *
 * Uses an isolated Cortex Core instance (`CORTEX_HOME`, `CORTEX_WORKSPACE`,
 * ephemeral port, fake RPC engine) and two temporary Profiles (`alpha`, `beta`)
 * so real `~/.cortex` profiles and running instances are never touched.
 *
 * Verifies:
 * 1. Full serial loop: A initiates -> B executes independently in B's own
 *    workspace/skills/memory -> produces real deliverables -> result returns
 *    to A's exact source session -> A resumes original task.
 * 2. In-session `delegate_profile` tool loop & idempotency deduplication.
 * 3. Authorization & boundary enforcement (missing target, self-handoff,
 *    untrusted target, revoked grant, source handoffTargets, read-only &
 *    no-escalation constraint intersection, secret/symlink input denial).
 * 4. B failure, timeout, duplicate execute, duplicate report, stale-attempt
 *    rejection, and exact-once delivery to A's source session.
 *
 * Run: node --test scripts/test-dual-profile-handoff.mjs
 */

import assert from 'node:assert/strict';
import { FAKE_TURN_SCOPE_HANDLER } from './test-support/fake-turn-scope.mjs';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { registerTestCore, testCoreFetch as fetch, testCoreWsOptions } from './test-support/core-auth.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import {
  computeEffectiveHandoffBoundary,
  createProfileHandoffStore,
  stageHandoffInputs,
} from '../server/profile-handoff.mjs';
import { evaluateToolCallAgainstBoundary } from '../server/profile-boundary.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CORE_PATH = path.join(ROOT_DIR, 'server', 'cortex-core.mjs');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
  });
}

async function waitForHealth(baseUrl, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return true;
    } catch {}
    await delay(120);
  }
  return false;
}

async function apiJson(baseUrl, pathname, { method = 'GET', body = null, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: {
      ...(body !== null ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== null ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { status: res.status, ok: res.ok, data };
}

/**
 * Isolated fake RPC engine that records exact execution environment, verifies
 * staged inputs & memory snapshots, creates real deliverables in B's workspace,
 * supports `delegate_profile` tool calls from A, and simulates fail/timeout/slow modes.
 */
const FAKE_ENGINE_SOURCE = String.raw`
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

const traceLog = process.env.CORTEX_TEST_TRACE_LOG || '';
const send = (obj) => console.log(JSON.stringify(obj));
${FAKE_TURN_SCOPE_HANDLER}

function appendTrace(entry) {
  if (!traceLog) return;
  fs.appendFileSync(traceLog, JSON.stringify({
    ts: Date.now(),
    profile: process.env.CORTEX_PROFILE || '',
    cwd: process.cwd(),
    argv: process.argv.slice(2),
    handoffChild: process.env.CORTEX_HANDOFF_CHILD || '',
    handoffId: process.env.CORTEX_HANDOFF_ID || '',
    attemptId: process.env.CORTEX_HANDOFF_ATTEMPT_ID || '',
    executionId: process.env.CORTEX_HANDOFF_EXECUTION_ID || '',
    constraintJson: process.env.CORTEX_HANDOFF_CONSTRAINT_JSON || '',
    memoryDir: process.env.CORTEX_MEMORY_DIR || '',
    skillsDir: process.env.CORTEX_SKILLS_DIR || '',
    stateDir: process.env.CORTEX_STATE_DIR || '',
    agentDir: process.env['PI_' + 'CODING_AGENT_DIR'] || '',
    memorySnapshotPath: process.env.CORTEX_MEMORY_SNAPSHOT || '',
    ...entry,
  }) + '\n');
}

const stdin = createInterface({ input: process.stdin });
for await (const raw of stdin) {
  let msg;
  try { msg = JSON.parse(raw); } catch { continue; }
  if (msg.type === 'get_state') {
    send({ id: msg.id, type: 'response', success: true, data: { sessionFile: null } });
    continue;
  }
  if (acceptTurnScope(msg, send)) continue;
  if (msg.type !== 'prompt') continue;
  const prompt = String(msg.message || '');
  const snapshotIdx = process.argv.indexOf('--append-system-prompt');
  const snapshotPath = snapshotIdx >= 0 ? process.argv[snapshotIdx + 1] : '';
  const snapshotText = snapshotPath && fs.existsSync(snapshotPath) ? fs.readFileSync(snapshotPath, 'utf8') : '';
  const skillsPresent = process.env.CORTEX_SKILLS_DIR && fs.existsSync(process.env.CORTEX_SKILLS_DIR)
    ? fs.readdirSync(process.env.CORTEX_SKILLS_DIR)
    : [];

  appendTrace({
    event: 'prompt',
    promptPreview: prompt.slice(0, 2000),
    hasHandoffResultsBlock: prompt.includes('<handoff_results>'),
    snapshotText,
    skillsPresent,
  });

  // Mode 1: Simulated target failure
  if (prompt.includes('TRIGGER_B_FAIL')) {
    send({
      type: 'message_end',
      message: { role: 'assistant', stopReason: 'error', errorMessage: 'Simulated target execution failure' },
    });
    send({ type: 'agent_settled' });
    continue;
  }

  // Mode 2: Simulated target hang/timeout
  if (prompt.includes('TRIGGER_B_TIMEOUT')) {
    await new Promise(() => {});
  }

  // Mode 3: Simulated slow target (for concurrent duplicate execute testing)
  if (prompt.includes('TRIGGER_B_SLOW')) {
    await new Promise((r) => setTimeout(r, 450));
  }

  // Mode 4: Source Profile A calls leased delegate_profile tool
  if (prompt.includes('USE_DELEGATE_TOOL') && process.env.CORTEX_CAPABILITY_TOKEN && process.env.CORTEX_CAPABILITY_URL) {
    const first = await fetch(process.env.CORTEX_CAPABILITY_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Cortex-Workbench': process.env.CORTEX_CAPABILITY_TOKEN,
      },
      body: JSON.stringify({
        tool: 'delegate_profile',
        toProfileId: 'beta',
        title: 'Tool-driven delegation',
        briefing: 'Read staged input brief-data.md and produce deliverable.',
        background: 'Bounded background from A',
        deliveryRequirements: 'Write markdown summary into outputs directory',
        artifacts: [{ path: 'brief-data.md', summary: 'Source brief data' }],
        criteria: ['Must reference INPUT_FACT_42'],
        idempotencyKey: 'idem-tool-1',
      }),
    });
    const firstJson = await first.json();
    // Duplicate tool call with same idempotencyKey must deduplicate without re-running B
    const second = await fetch(process.env.CORTEX_CAPABILITY_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Cortex-Workbench': process.env.CORTEX_CAPABILITY_TOKEN,
      },
      body: JSON.stringify({
        tool: 'delegate_profile',
        toProfileId: 'beta',
        title: 'Tool-driven delegation',
        briefing: 'Read staged input brief-data.md and produce deliverable.',
        artifacts: [{ path: 'brief-data.md', summary: 'Source brief data' }],
        idempotencyKey: 'idem-tool-1',
      }),
    });
    const secondJson = await second.json();
    const reply = JSON.stringify({
      continuedBy: process.env.CORTEX_PROFILE,
      first: {
        ok: first.ok,
        handoffId: firstJson.handoffId,
        status: firstJson.status,
        workerStatus: firstJson.workerStatus,
        accepted: firstJson.accepted,
        deliverablesCount: (firstJson.deliverables || []).length,
        returnedPath: firstJson.deliverables?.[0]?.returnedPath || null,
      },
      second: {
        ok: second.ok,
        handoffId: secondJson.handoffId,
        deduplicated: secondJson.deduplicated,
      },
    });
    send({ type: 'agent_start' });
    send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: reply } });
    send({ type: 'agent_settled' });
    continue;
  }

  // Mode 5: Target Profile B executing a delegated handoff
  if (process.env.CORTEX_HANDOFF_CHILD === '1') {
    const hoId = process.env.CORTEX_HANDOFF_ID;
    const constraint = process.env.CORTEX_HANDOFF_CONSTRAINT_JSON
      ? JSON.parse(process.env.CORTEX_HANDOFF_CONSTRAINT_JSON)
      : {};
    const stagedInput = path.join(process.cwd(), '.cortex-handoffs', hoId, 'inputs', 'brief-data.md');
    const inputContent = fs.existsSync(stagedInput) ? fs.readFileSync(stagedInput, 'utf8') : 'NO_STAGED_INPUT';

    let deliverables = [];
    if (constraint.toolMode !== 'read_only') {
      const outDir = path.join(process.cwd(), '.cortex-handoffs', hoId, 'outputs');
      fs.mkdirSync(outDir, { recursive: true });
      const outRel = '.cortex-handoffs/' + hoId + '/outputs/beta-deliverable.md';
      const outAbs = path.join(process.cwd(), outRel);
      fs.writeFileSync(
        outAbs,
        '# Beta Deliverable\n' +
          'profile=' + process.env.CORTEX_PROFILE + '\n' +
          'cwd=' + process.cwd() + '\n' +
          'input=' + inputContent.trim() + '\n' +
          'snapshot_has_beta=' + snapshotText.includes('BETA_PRIVATE_FACT') + '\n' +
          'snapshot_has_alpha=' + snapshotText.includes('ALPHA_PRIVATE_SECRET') + '\n',
        'utf8'
      );
      deliverables = [{ path: outRel, summary: 'Beta produced verified deliverable' }];
    }

    const report = {
      status: 'ready',
      summary: 'Beta executed independently in ' + process.cwd() + ' with input: ' + inputContent.trim(),
      deliverables,
      evidence: ['cwd=' + process.cwd(), 'toolMode=' + (constraint.toolMode || 'full')],
    };
    const fence = String.fromCharCode(96, 96, 96);
    const text = 'Done.\n' + fence + 'handoff_report\n' + JSON.stringify(report) + '\n' + fence;
    send({ type: 'agent_start' });
    send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: text } });
    send({ type: 'agent_settled' });
    continue;
  }

  // Mode 6: Source Profile A resuming original task on WebSocket
  let resumedDeliverableText = '';
  const match = prompt.match(/(\.cortex-handoffs\/ho_[A-Za-z0-9_]+\/deliverables\/[^\s\[]+)/);
  if (match) {
    const abs = path.join(process.cwd(), match[1]);
    if (fs.existsSync(abs)) {
      resumedDeliverableText = fs.readFileSync(abs, 'utf8');
    }
  }
  const reply = JSON.stringify({
    profile: process.env.CORTEX_PROFILE,
    hasHandoffResults: prompt.includes('<handoff_results>'),
    hasDeliverableContent: resumedDeliverableText.includes('INPUT_FACT_42'),
    hasUnacceptedNotice: prompt.includes('执行完成不等于已验收通过'),
    promptMarker: prompt.includes('RESUME_TURN_1')
      ? 'RESUME_TURN_1'
      : prompt.includes('RESUME_TURN_2')
        ? 'RESUME_TURN_2'
        : 'OTHER',
  });
  send({ type: 'agent_start' });
  send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: reply } });
  send({ type: 'agent_settled' });
}
`;

function openWs(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, testCoreWsOptions(wsUrl));
    const events = [];
    const waiters = [];
    ws.on('message', (raw) => {
      let ev;
      try {
        ev = JSON.parse(raw.toString());
      } catch {
        return;
      }
      events.push(ev);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i];
        if (w.predicate(ev)) {
          waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.resolve(ev);
        }
      }
    });
    ws.once('open', () => {
      resolve({
        ws,
        events,
        send(obj) {
          ws.send(JSON.stringify(obj));
        },
        waitFor(predicate, timeoutMs = 8000) {
          const existing = events.find(predicate);
          if (existing) return Promise.resolve(existing);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const idx = waiters.indexOf(entry);
              if (idx >= 0) waiters.splice(idx, 1);
              rej(new Error(`WS waitFor timed out; saw: ${events.map((e) => e.type).join(',')}`));
            }, timeoutMs);
            const entry = { predicate, resolve: res, timer };
            waiters.push(entry);
          });
        },
        close() {
          try {
            ws.close();
          } catch {}
        },
      });
    });
    ws.once('error', reject);
  });
}

async function runWsTurn(client, payload) {
  const startIdx = client.events.length;
  const runId = payload.runId || `run-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
  client.send({ type: 'prompt', ...payload, runId });
  let text = '';
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const slice = client.events.slice(startIdx);
    const err = slice.find((e) => e.type === 'error' && (!e.runId || e.runId === runId));
    if (err) throw new Error(`WS turn error: ${err.message}`);
    const done = slice.find((e) => (e.type === 'done' || e.type === 'agent_settled') && (!e.runId || e.runId === runId));
    if (done) {
      text = slice
        .filter((e) => (e.type === 'text_delta' || e.type === 'delta') && (!e.runId || e.runId === runId))
        .map((e) => e.text || e.delta || '')
        .join('');
      if (!text && typeof done.text === 'string') text = done.text;
      return { runId, text, events: slice };
    }
    await delay(40);
  }
  throw new Error(`WS turn timed out; events: ${client.events.slice(startIdx).map((e) => e.type).join(',')}`);
}

test('Unit: constraint intersection never widens B and preserves source read-only/no-shell/disallowed restrictions', () => {
  // B is full, A is read_only -> effective MUST be read_only + recursive delegation tools blocked
  const roFromA = computeEffectiveHandoffBoundary({
    targetBoundary: { toolMode: 'full' },
    sourceBoundary: { toolMode: 'read_only' },
  });
  assert.equal(roFromA.toolMode, 'read_only');
  assert.equal(evaluateToolCallAgainstBoundary(roFromA, { toolName: 'write' }).allowed, false);
  assert.equal(evaluateToolCallAgainstBoundary(roFromA, { toolName: 'bash', args: { command: 'ls' } }).allowed, false);
  assert.equal(evaluateToolCallAgainstBoundary(roFromA, { toolName: 'delegate_profile' }).allowed, false);
  assert.equal(evaluateToolCallAgainstBoundary(roFromA, { toolName: 'read' }).allowed, true);

  // A is full, B is read_only -> effective MUST remain read_only (never widens B)
  const roFromB = computeEffectiveHandoffBoundary({
    targetBoundary: { toolMode: 'read_only' },
    sourceBoundary: { toolMode: 'full' },
  });
  assert.equal(roFromB.toolMode, 'read_only');
  assert.equal(evaluateToolCallAgainstBoundary(roFromB, { toolName: 'edit' }).allowed, false);

  // Source no_shell + B blockedCommands=['rm'] + handoff constraint maxTurns=5
  const intersected = computeEffectiveHandoffBoundary({
    targetBoundary: { toolMode: 'full', blockedCommands: ['rm'], maxTurnsPerRun: 12 },
    sourceBoundary: { toolMode: 'no_shell', disallowedTools: ['web_fetch'] },
    constraints: { maxTurns: 5 },
  });
  assert.equal(intersected.toolMode, 'no_shell');
  assert.equal(intersected.maxTurnsPerRun, 5);
  assert.equal(evaluateToolCallAgainstBoundary(intersected, { toolName: 'bash', args: { command: 'echo hi' } }).allowed, false);
  assert.equal(evaluateToolCallAgainstBoundary(intersected, { toolName: 'web_fetch' }).allowed, false);
  assert.equal(evaluateToolCallAgainstBoundary(intersected, { toolName: 'delegate_profile' }).allowed, false);
  assert.equal(evaluateToolCallAgainstBoundary(intersected, { toolName: 'subagent' }).allowed, false);
  assert.equal(evaluateToolCallAgainstBoundary(intersected, { toolName: 'read' }).allowed, true);
});

test('Unit: controlled input staging rejects symlinks, path traversal, directories, and secret files', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-t0031-stage-'));
  try {
    const wsA = path.join(tmp, 'ws-a');
    const wsB = path.join(tmp, 'ws-b');
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });
    fs.writeFileSync(path.join(wsA, 'ok.md'), 'hello input');
    fs.writeFileSync(path.join(wsA, '.env'), 'SECRET=1');
    fs.mkdirSync(path.join(wsA, 'subdir'));
    fs.writeFileSync(path.join(tmp, 'outside.txt'), 'secret outside');
    fs.symlinkSync(path.join(tmp, 'outside.txt'), path.join(wsA, 'link.txt'));

    // Valid file succeeds
    const staged = stageHandoffInputs({
      handoffId: 'ho_test1',
      artifacts: [{ path: 'ok.md', summary: 'valid' }],
      sourceWorkspaceDir: wsA,
      targetWorkspaceDir: wsB,
    });
    assert.equal(staged.stagedInputs.length, 1);
    assert.equal(fs.readFileSync(staged.stagedInputs[0].stagedPath, 'utf8'), 'hello input');

    // Secret file rejected
    assert.throws(
      () => stageHandoffInputs({ handoffId: 'ho_test2', artifacts: [{ path: '.env' }], sourceWorkspaceDir: wsA, targetWorkspaceDir: wsB }),
      /敏感或内部目录/
    );
    // Symlink rejected
    assert.throws(
      () => stageHandoffInputs({ handoffId: 'ho_test3', artifacts: [{ path: 'link.txt' }], sourceWorkspaceDir: wsA, targetWorkspaceDir: wsB }),
      /符号链接/
    );
    // Traversal rejected
    assert.throws(
      () => stageHandoffInputs({ handoffId: 'ho_test4', artifacts: [{ path: '../outside.txt' }], sourceWorkspaceDir: wsA, targetWorkspaceDir: wsB }),
      /超出/
    );
    // Whole directory rejected
    assert.throws(
      () => stageHandoffInputs({ handoffId: 'ho_test5', artifacts: [{ path: 'subdir' }], sourceWorkspaceDir: wsA, targetWorkspaceDir: wsB }),
      /仅支持普通文件/
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Unit: mailbox idempotency, duplicate execute, duplicate report, stale attempt, and exact-once delivery', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-t0031-store-'));
  try {
    const store = createProfileHandoffStore({ stateDir: tmp, ownerProfileId: 'shared' });

    // Missing target rejected (never guessed)
    assert.throws(
      () => store.createHandoff({ fromProfileId: 'alpha', toProfileId: '', title: 't', briefing: 'b' }),
      /缺少明确的目标/
    );

    // Idempotency key deduplicates create
    const h1 = store.createHandoff({
      fromProfileId: 'alpha',
      toProfileId: 'beta',
      sourceSessionId: 'sess-a1',
      title: 'Subtask 1',
      briefing: 'Do work',
      idempotencyKey: 'req-123',
    });
    const h1Dup = store.createHandoff({
      fromProfileId: 'alpha',
      toProfileId: 'beta',
      sourceSessionId: 'sess-a1',
      title: 'Subtask 1',
      briefing: 'Do work',
      idempotencyKey: 'req-123',
    });
    assert.equal(h1Dup.id, h1.id);

    // Claim execution once -> second claim while running is refused
    const c1 = store.claimExecution(h1.id, { workspacePath: '/tmp/b' });
    assert.equal(c1.claimed, true);
    const c2 = store.claimExecution(h1.id, { workspacePath: '/tmp/b' });
    assert.equal(c2.claimed, false);
    assert.equal(c2.reason, 'ALREADY_RUNNING');

    // Submit report once -> duplicate report for same attempt is ignored (not overwritten)
    const r1 = store.recordWorkerReport(h1.id, {
      attemptId: c1.handoff.attemptId,
      executionId: c1.handoff.execution.executionId,
      status: 'ready',
      summary: 'First real summary',
    });
    assert.equal(r1.duplicate, false);
    assert.equal(r1.handoff.status, 'in_review');

    const r1Dup = store.recordWorkerReport(h1.id, {
      attemptId: c1.handoff.attemptId,
      executionId: c1.handoff.execution.executionId,
      status: 'ready',
      summary: 'Duplicate overwrite attempt',
    });
    assert.equal(r1Dup.duplicate, true);
    assert.equal(r1Dup.handoff.report.summary, 'First real summary');

    // Undelivered list matches exact (profileId, sessionId), never another session
    assert.equal(store.listUndeliveredResultsForSession({ profileId: 'alpha', sessionId: 'sess-a1' }).length, 1);
    assert.equal(store.listUndeliveredResultsForSession({ profileId: 'alpha', sessionId: 'sess-other' }).length, 0);
    assert.equal(store.listUndeliveredResultsForSession({ profileId: 'beta', sessionId: 'sess-a1' }).length, 0);

    // Mark delivered once -> second mark is duplicate no-op
    const d1 = store.markResultDelivered(h1.id, { attemptId: c1.handoff.attemptId, sessionId: 'sess-a1' });
    assert.equal(d1.delivered, true);
    assert.equal(d1.duplicate, false);
    const d2 = store.markResultDelivered(h1.id, { attemptId: c1.handoff.attemptId, sessionId: 'sess-a1' });
    assert.equal(d2.delivered, false);
    assert.equal(d2.duplicate, true);
    assert.equal(store.listUndeliveredResultsForSession({ profileId: 'alpha', sessionId: 'sess-a1' }).length, 0);

    // Start attempt #2 -> late attempt #1 report rejected with STALE_ATTEMPT
    const cRetry = store.claimExecution(h1.id, { startNewAttempt: true, workspacePath: '/tmp/b' });
    assert.equal(cRetry.claimed, true);
    assert.equal(cRetry.handoff.attemptCount, 2);
    assert.throws(
      () => store.recordWorkerReport(h1.id, { attemptId: c1.handoff.attemptId, status: 'ready', summary: 'stale' }),
      /attemptId 已过期/
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('E2E isolated Core: dual-profile serial loop, isolation, auth, delegate_profile tool, failures, timeout, and anti-dup', { timeout: 45000 }, async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-t0031-e2e-')));
  const cortexHome = path.join(tmp, '.cortex');
  const defaultWs = path.join(tmp, 'default-ws');
  const enginePath = path.join(tmp, 'fake-engine.mjs');
  const traceLog = path.join(tmp, 'engine-trace.jsonl');
  fs.mkdirSync(cortexHome, { recursive: true });
  fs.mkdirSync(defaultWs, { recursive: true });
  fs.writeFileSync(enginePath, FAKE_ENGINE_SOURCE, 'utf8');

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  registerTestCore(baseUrl, tmp);
  const wsUrl = `ws://127.0.0.1:${port}/agent`;

  let logs = '';
  const coreProc = spawn(process.execPath, [CORE_PATH], {
    cwd: ROOT_DIR,
    env: {
      ...process.env,
      HOME: tmp,
      USERPROFILE: tmp,
      CORTEX_PORT: String(port),
      CORTEX_WORKSPACE: defaultWs,
      CORTEX_ENGINE_ENTRY: enginePath,
      CORTEX_TEST_TRACE_LOG: traceLog,
      // Provide dummy provider key so WS prompt pre-flight passes against fake engine
      OPENAI_API_KEY: 'sk-test-isolated-dummy',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  coreProc.stdout.on('data', (c) => { logs += c.toString(); });
  coreProc.stderr.on('data', (c) => { logs += c.toString(); });

  const readTrace = () => {
    if (!fs.existsSync(traceLog)) return [];
    return fs.readFileSync(traceLog, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  };

  try {
    const healthy = await waitForHealth(baseUrl, 15000);
    assert.equal(healthy, true, `Isolated Core failed to become healthy:\n${logs}`);

    // 1. Create two temporary Profiles: alpha & beta
    const createA = await apiJson(baseUrl, '/api/profiles', {
      method: 'POST',
      body: { id: 'alpha', description: 'Temp Profile A' },
    });
    assert.equal(createA.status, 200);
    const createB = await apiJson(baseUrl, '/api/profiles', {
      method: 'POST',
      body: { id: 'beta', description: 'Temp Profile B' },
    });
    assert.equal(createB.status, 200);

    // Seed distinct private memories, skills, and workspace files for alpha & beta
    const alphaHome = path.join(cortexHome, 'profiles', 'alpha');
    const betaHome = path.join(cortexHome, 'profiles', 'beta');
    const alphaWs = path.join(alphaHome, 'workspace');
    const betaWs = path.join(betaHome, 'workspace');
    fs.mkdirSync(alphaWs, { recursive: true });
    fs.mkdirSync(betaWs, { recursive: true });
    fs.mkdirSync(path.join(alphaHome, 'memories'), { recursive: true });
    fs.mkdirSync(path.join(betaHome, 'memories'), { recursive: true });
    fs.mkdirSync(path.join(betaHome, 'agent', 'skills', 'beta-only-skill'), { recursive: true });

    fs.writeFileSync(path.join(alphaHome, 'memories', 'MEMORY.md'), '# Alpha Private Memory\nALPHA_PRIVATE_SECRET=do-not-leak\n');
    fs.writeFileSync(path.join(betaHome, 'memories', 'MEMORY.md'), '# Beta Private Memory\nBETA_PRIVATE_FACT=beta-own-context\n');
    fs.writeFileSync(path.join(betaHome, 'agent', 'skills', 'beta-only-skill', 'SKILL.md'), '---\nname: beta-only-skill\n---\nBeta skill\n');
    fs.writeFileSync(path.join(alphaWs, 'brief-data.md'), 'INPUT_FACT_42: quarterly numbers\n');
    fs.writeFileSync(path.join(alphaWs, 'alpha-unshared.txt'), 'ALPHA_UNSHARED_FILE_CONTENT\n');

    // 2. Authorization checks BEFORE grant
    // 2a. Missing target -> 400 (never guesses)
    const missingTarget = await apiJson(baseUrl, '/api/handoffs?profile=alpha', {
      method: 'POST',
      body: { title: 'No target', briefing: 'Must reject missing target' },
    });
    assert.equal(missingTarget.status, 400);
    assert.equal(missingTarget.data.code, 'MISSING_TARGET_PROFILE');

    // 2b. Self-handoff -> 400
    const selfHandoff = await apiJson(baseUrl, '/api/handoffs?profile=alpha', {
      method: 'POST',
      body: { toProfileId: 'alpha', title: 'Self', briefing: 'No self handoff' },
    });
    assert.equal(selfHandoff.status, 400);
    assert.equal(selfHandoff.data.code, 'SELF_HANDOFF');

    // 2c. Non-existent target -> 403
    const ghostTarget = await apiJson(baseUrl, '/api/handoffs?profile=alpha', {
      method: 'POST',
      body: { toProfileId: 'ghost-profile', title: 'Ghost', briefing: 'Missing profile' },
    });
    assert.equal(ghostTarget.status, 403);

    // 2d. Existing target beta WITHOUT inbound grant -> 403 HANDOFF_UNAUTHORIZED
    const unauthTarget = await apiJson(baseUrl, '/api/handoffs?profile=alpha', {
      method: 'POST',
      body: { toProfileId: 'beta', title: 'Unauthorized', briefing: 'Should be rejected' },
    });
    assert.equal(unauthTarget.status, 403);
    assert.equal(unauthTarget.data.code, 'HANDOFF_UNAUTHORIZED');

    // 3. Grant inbound access on beta for alpha using existing workflow-access API
    const grantRes = await apiJson(baseUrl, '/api/workbench/capabilities/workflow-access?profile=beta', {
      method: 'PATCH',
      headers: { 'x-cortex-workbench': '1' },
      body: { inboundProfileIds: ['alpha'] },
    });
    assert.equal(grantRes.status, 200);
    assert.deepEqual(grantRes.data.inboundProfileIds, ['alpha']);

    // 4. Open live WebSocket session S_A for alpha
    const wsAlpha = await openWs(wsUrl);
    await wsAlpha.waitFor((e) => e.type === 'session_init');
    const sessionA = 'sess-alpha-e2e-1';
    // Establish alpha session context with an initial turn
    const initTurn = await runWsTurn(wsAlpha, {
      profile: 'alpha',
      sessionId: sessionA,
      windowId: 'win-1',
      workspacePath: alphaWs,
      prompt: 'Initial user task for alpha',
    });
    assert.equal(JSON.parse(initTurn.text).profile, 'alpha');

    // 5. Full Serial Loop: Create (queued != done) -> Execute (B runs in own workspace) -> Return to S_A -> A resumes
    const createdRes = await apiJson(baseUrl, '/api/handoffs?profile=alpha', {
      method: 'POST',
      body: {
        toProfileId: 'beta',
        sourceSessionId: sessionA,
        sourceWorkspacePath: alphaWs,
        title: 'Analyze brief-data.md',
        briefing: 'Inspect staged brief-data.md and produce beta deliverable.',
        background: 'User asked alpha to synthesize after beta processes raw data.',
        deliveryRequirements: 'Write markdown deliverable in outputs folder.',
        artifacts: [{ path: 'brief-data.md', summary: 'Primary input file' }],
        criteria: ['Cite INPUT_FACT_42'],
        requireReview: true,
        idempotencyKey: 'e2e-loop-1',
      },
    });
    assert.equal(createdRes.status, 200);
    const handoffId = createdRes.data.handoff.id;
    const attempt1Id = createdRes.data.handoff.attemptId;
    // "Sent handoff" != "B finished"
    assert.equal(createdRes.data.handoff.status, 'queued');
    assert.equal(createdRes.data.handoff.report, null);

    // Execute handoff on B
    const traceCountBeforeB = readTrace().filter((t) => t.profile === 'beta').length;
    const execRes = await apiJson(baseUrl, '/api/handoffs/execute?profile=alpha', {
      method: 'POST',
      body: { handoffId, sourceWorkspacePath: alphaWs },
    });
    assert.equal(execRes.status, 200);
    assert.equal(execRes.data.deduplicated, false);
    // "B finished" != "Accepted" (requireReview: true -> status is in_review, accepted is false)
    assert.equal(execRes.data.handoff.status, 'in_review');
    assert.equal(execRes.data.result.workerStatus, 'ready');
    assert.equal(execRes.data.result.accepted, false);
    assert.equal(execRes.data.result.handoffId, handoffId);
    assert.equal(execRes.data.result.attemptId, attempt1Id);
    assert.ok(execRes.data.result.executionId);
    assert.equal(execRes.data.result.deliverables.length, 1);

    const deliverable = execRes.data.result.deliverables[0];
    assert.match(deliverable.path, /beta-deliverable\.md$/);
    assert.ok(deliverable.returnedPath, 'Deliverable must be staged back into A workspace');
    assert.ok(fs.existsSync(path.join(alphaWs, deliverable.returnedPath)));

    // Verify B actually ran in B's own workspace, skills, memory snapshot, and did NOT receive A's private memory or unshared files
    const betaTraces = readTrace().filter((t) => t.profile === 'beta');
    assert.equal(betaTraces.length, traceCountBeforeB + 1);
    const bTrace = betaTraces[betaTraces.length - 1];
    assert.equal(bTrace.cwd, fs.realpathSync(betaWs));
    assert.equal(bTrace.handoffChild, '1');
    assert.equal(bTrace.handoffId, handoffId);
    assert.equal(bTrace.attemptId, attempt1Id);
    assert.ok(bTrace.skillsPresent.includes('beta-only-skill'));
    assert.ok(bTrace.snapshotText.includes('BETA_PRIVATE_FACT'));
    assert.equal(bTrace.snapshotText.includes('ALPHA_PRIVATE_SECRET'), false);
    assert.equal(bTrace.promptPreview.includes('ALPHA_PRIVATE_SECRET'), false);
    assert.equal(fs.existsSync(path.join(betaWs, 'alpha-unshared.txt')), false);
    assert.equal(fs.existsSync(path.join(betaWs, '.cortex-handoffs', handoffId, 'inputs', 'brief-data.md')), true);

    // Verify controlled deliverable read API works for participant alpha
    const delivApi = await apiJson(
      baseUrl,
      `/api/handoffs/deliverable?profile=alpha&handoffId=${encodeURIComponent(handoffId)}&path=${encodeURIComponent(deliverable.path)}`
    );
    assert.equal(delivApi.status, 200);
    assert.match(delivApi.data.deliverable.content, /INPUT_FACT_42/);
    assert.match(delivApi.data.deliverable.content, /snapshot_has_beta=true/);
    assert.match(delivApi.data.deliverable.content, /snapshot_has_alpha=false/);

    // Verify A's live WS socket received exact handoff_result event
    const pushEvent = await wsAlpha.waitFor((e) => e.type === 'handoff_result' && e.handoffId === handoffId);
    assert.equal(pushEvent.attemptId, attempt1Id);
    assert.equal(pushEvent.sourceSessionId, sessionA);
    assert.equal(pushEvent.accepted, false);

    // 6. Duplicate execute & duplicate report MUST NOT re-run B or push a second WS notification
    const dupExec = await apiJson(baseUrl, '/api/handoffs/execute?profile=alpha', {
      method: 'POST',
      body: { handoffId, sourceWorkspacePath: alphaWs },
    });
    assert.equal(dupExec.status, 200);
    assert.equal(dupExec.data.deduplicated, true);
    assert.equal(readTrace().filter((t) => t.profile === 'beta').length, traceCountBeforeB + 1);

    const pushCountBeforeDupReport = wsAlpha.events.filter((e) => e.type === 'handoff_result' && e.handoffId === handoffId).length;
    const dupReport = await apiJson(baseUrl, '/api/handoffs/report?profile=beta', {
      method: 'POST',
      body: {
        handoffId,
        attemptId: attempt1Id,
        status: 'ready',
        summary: 'Duplicate late report should be ignored',
      },
    });
    assert.equal(dupReport.status, 200);
    assert.equal(dupReport.data.duplicate, true);
    await delay(100);
    const pushCountAfterDupReport = wsAlpha.events.filter((e) => e.type === 'handoff_result' && e.handoffId === handoffId).length;
    assert.equal(pushCountAfterDupReport, pushCountBeforeDupReport);

    // 7. A continues original task in S_A -> receives <handoff_results> ONCE and reads B's deliverable
    const resumeTurn1 = await runWsTurn(wsAlpha, {
      profile: 'alpha',
      sessionId: sessionA,
      windowId: 'win-1',
      workspacePath: alphaWs,
      prompt: 'RESUME_TURN_1: continue original task with beta result',
    });
    const r1Parsed = JSON.parse(resumeTurn1.text);
    assert.equal(r1Parsed.hasHandoffResults, true);
    assert.equal(r1Parsed.hasDeliverableContent, true);
    assert.equal(r1Parsed.hasUnacceptedNotice, true);

    // Second turn in S_A must NOT re-inject the already-delivered handoff result
    const resumeTurn2 = await runWsTurn(wsAlpha, {
      profile: 'alpha',
      sessionId: sessionA,
      windowId: 'win-1',
      workspacePath: alphaWs,
      prompt: 'RESUME_TURN_2: follow up',
    });
    const r2Parsed = JSON.parse(resumeTurn2.text);
    assert.equal(r2Parsed.hasHandoffResults, false);

    // Verify neither Profile's private memories were merged into the other
    assert.equal(fs.readFileSync(path.join(alphaHome, 'memories', 'MEMORY.md'), 'utf8').includes('BETA_PRIVATE_FACT'), false);
    assert.equal(fs.readFileSync(path.join(betaHome, 'memories', 'MEMORY.md'), 'utf8').includes('ALPHA_PRIVATE_SECRET'), false);

    // Unrelated session on alpha must NOT receive S_A's handoff results
    const otherSessionHandoff = await apiJson(baseUrl, '/api/handoffs?profile=alpha', {
      method: 'POST',
      body: {
        toProfileId: 'beta',
        sourceSessionId: 'sess-alpha-isolated-target',
        sourceWorkspacePath: alphaWs,
        title: 'Session correlation check',
        briefing: 'Produce report for sess-alpha-isolated-target only.',
        execute: true,
      },
    });
    assert.equal(otherSessionHandoff.status, 200);
    const wrongSessionTurn = await runWsTurn(wsAlpha, {
      profile: 'alpha',
      sessionId: sessionA,
      windowId: 'win-1',
      workspacePath: alphaWs,
      prompt: 'Wrong session check',
    });
    assert.equal(JSON.parse(wrongSessionTurn.text).hasHandoffResults, false);

    // Concurrent duplicate execute while B is actively running -> B spawns ONLY ONCE
    const slowCreate = await apiJson(baseUrl, '/api/handoffs?profile=alpha', {
      method: 'POST',
      body: {
        toProfileId: 'beta',
        sourceSessionId: 'sess-concurrent-check',
        sourceWorkspacePath: alphaWs,
        title: 'Concurrent dedupe check',
        briefing: 'TRIGGER_B_SLOW',
      },
    });
    assert.equal(slowCreate.status, 200);
    const betaBeforeSlow = readTrace().filter((t) => t.profile === 'beta').length;
    const [conc1, conc2] = await Promise.all([
      apiJson(baseUrl, '/api/handoffs/execute?profile=alpha', {
        method: 'POST',
        body: { handoffId: slowCreate.data.handoff.id, sourceWorkspacePath: alphaWs },
      }),
      delay(80).then(() =>
        apiJson(baseUrl, '/api/handoffs/execute?profile=alpha', {
          method: 'POST',
          body: { handoffId: slowCreate.data.handoff.id, sourceWorkspacePath: alphaWs },
        })
      ),
    ]);
    assert.equal(conc1.status, 200);
    assert.equal(conc2.status, 200);
    assert.equal(conc1.data.deduplicated || conc2.data.deduplicated, true);
    assert.equal(readTrace().filter((t) => t.profile === 'beta').length, betaBeforeSlow + 1);

    // Cancel an in-flight handoff -> late report rejected with 409 HANDOFF_CANCELLED
    const cancelCreate = await apiJson(baseUrl, '/api/handoffs?profile=alpha', {
      method: 'POST',
      body: {
        toProfileId: 'beta',
        sourceSessionId: 'sess-cancel-check',
        sourceWorkspacePath: alphaWs,
        title: 'Cancel check',
        briefing: 'TRIGGER_B_TIMEOUT',
        execute: true,
        async: true,
      },
    });
    assert.equal(cancelCreate.status, 202);
    const cancelId = cancelCreate.data.handoff.id;
    const cancelAttempt = cancelCreate.data.handoff.attemptId;
    await delay(120);
    const cancelRes = await apiJson(baseUrl, '/api/handoffs/cancel?profile=alpha', {
      method: 'POST',
      body: { handoffId: cancelId, reason: 'User aborted subtask' },
    });
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.data.handoff.status, 'cancelled');
    const lateAfterCancel = await apiJson(baseUrl, '/api/handoffs/report?profile=beta', {
      method: 'POST',
      body: { handoffId: cancelId, attemptId: cancelAttempt, status: 'ready', summary: 'Too late' },
    });
    assert.equal(lateAfterCancel.status, 409);
    assert.equal(lateAfterCancel.data.code, 'HANDOFF_CANCELLED');

    // 8. In-session `delegate_profile` tool loop + idempotencyKey deduplication
    const betaBeforeTool = readTrace().filter((t) => t.profile === 'beta').length;
    const toolTurn = await runWsTurn(wsAlpha, {
      profile: 'alpha',
      sessionId: sessionA,
      windowId: 'win-1',
      workspacePath: alphaWs,
      prompt: 'USE_DELEGATE_TOOL',
    });
    const toolOut = JSON.parse(toolTurn.text);
    assert.equal(toolOut.continuedBy, 'alpha');
    assert.equal(toolOut.first.ok, true);
    assert.equal(toolOut.first.status, 'in_review');
    assert.equal(toolOut.first.workerStatus, 'ready');
    assert.equal(toolOut.first.accepted, false);
    assert.equal(toolOut.first.deliverablesCount, 1);
    assert.ok(toolOut.first.returnedPath);
    assert.equal(toolOut.second.ok, true);
    assert.equal(toolOut.second.handoffId, toolOut.first.handoffId);
    assert.equal(toolOut.second.deduplicated, true);
    // B ran exactly ONCE despite two delegate_profile calls with same idempotencyKey
    assert.equal(readTrace().filter((t) => t.profile === 'beta').length, betaBeforeTool + 1);

    // Because delegate_profile delivered synchronously, next turn in S_A gets no duplicate injection
    const postToolTurn = await runWsTurn(wsAlpha, {
      profile: 'alpha',
      sessionId: sessionA,
      windowId: 'win-1',
      workspacePath: alphaWs,
      prompt: 'Post tool turn check',
    });
    assert.equal(JSON.parse(postToolTurn.text).hasHandoffResults, false);

    // 9. Read-only restriction inheritance: sourceReadOnly=true enforces read-only on full-mode beta
    const roRes = await apiJson(baseUrl, '/api/handoffs?profile=alpha', {
      method: 'POST',
      body: {
        toProfileId: 'beta',
        sourceSessionId: 'sess-ro-check',
        sourceWorkspacePath: alphaWs,
        title: 'Read-only inspection',
        briefing: 'Inspect brief-data.md without modifying anything.',
        artifacts: [{ path: 'brief-data.md' }],
        constraints: { readOnly: true },
        execute: true,
      },
    });
    assert.equal(roRes.status, 200);
    assert.equal(roRes.data.handoff.execution.effectiveToolMode, 'read_only');
    const roTrace = readTrace().filter((t) => t.handoffId === roRes.data.handoff.id).at(-1);
    assert.ok(roTrace.argv.includes('--no-mcp'));
    assert.ok(roTrace.argv.includes('--exclude-tools'));
    assert.equal(JSON.parse(roTrace.constraintJson).toolMode, 'read_only');
    assert.equal(roRes.data.result.deliverables.length, 0);

    // 10. Failure reporting + retry attempt #2 + stale attempt #1 rejection
    const failCreate = await apiJson(baseUrl, '/api/handoffs?profile=alpha', {
      method: 'POST',
      body: {
        toProfileId: 'beta',
        sourceSessionId: sessionA,
        sourceWorkspacePath: alphaWs,
        title: 'Fail then retry',
        briefing: 'TRIGGER_B_FAIL on first attempt',
        execute: true,
      },
    });
    assert.equal(failCreate.status, 200);
    const failId = failCreate.data.handoff.id;
    const failAttempt1 = failCreate.data.handoff.attemptId;
    assert.equal(failCreate.data.handoff.status, 'failed');
    assert.match(failCreate.data.result.failureReason, /Simulated target execution failure/);

    // Verify A receives explicit failure status in source session S_A (never hangs or pretends success)
    const failPush = await wsAlpha.waitFor((e) => e.type === 'handoff_result' && e.handoffId === failId);
    assert.equal(failPush.status, 'failed');
    assert.match(failPush.failureReason, /Simulated target execution failure/);
    const failResumeTurn = await runWsTurn(wsAlpha, {
      profile: 'alpha',
      sessionId: sessionA,
      windowId: 'win-1',
      workspacePath: alphaWs,
      prompt: 'Check failed handoff in S_A',
    });
    const lastAlphaTrace = readTrace().filter((t) => t.profile === 'alpha').at(-1);
    assert.equal(lastAlphaTrace.hasHandoffResultsBlock, true);
    assert.match(lastAlphaTrace.promptPreview, /Simulated target execution failure/);
    assert.match(lastAlphaTrace.promptPreview, /status\): failed/);

    // Duplicate execute without startNewAttempt must NOT re-run failed attempt
    const failDup = await apiJson(baseUrl, '/api/handoffs/execute?profile=alpha', {
      method: 'POST',
      body: { handoffId: failId },
    });
    assert.equal(failDup.status, 200);
    assert.equal(failDup.data.deduplicated, true);
    assert.equal(failDup.data.reason, 'RETRY_REQUIRED');

    // Explicit retry (startNewAttempt: true) -> attempt #2, then reject late report from attempt #1
    const retryRes = await apiJson(baseUrl, '/api/handoffs/execute?profile=alpha', {
      method: 'POST',
      body: { handoffId: failId, startNewAttempt: true },
    });
    assert.equal(retryRes.status, 200);
    assert.equal(retryRes.data.handoff.attemptCount, 2);
    assert.notEqual(retryRes.data.handoff.attemptId, failAttempt1);

    const staleReport = await apiJson(baseUrl, '/api/handoffs/report?profile=beta', {
      method: 'POST',
      body: {
        handoffId: failId,
        attemptId: failAttempt1,
        status: 'ready',
        summary: 'Late result from attempt 1 must be rejected',
      },
    });
    assert.equal(staleReport.status, 409);
    assert.equal(staleReport.data.code, 'STALE_ATTEMPT');

    // 11. Timeout reporting (explicit failed + timedOut: true, never hangs)
    const timeoutRes = await apiJson(baseUrl, '/api/handoffs?profile=alpha', {
      method: 'POST',
      body: {
        toProfileId: 'beta',
        sourceSessionId: 'sess-timeout-check',
        sourceWorkspacePath: alphaWs,
        title: 'Timeout check',
        briefing: 'TRIGGER_B_TIMEOUT',
        constraints: { timeoutMs: 5000 },
        execute: true,
      },
    });
    assert.equal(timeoutRes.status, 200);
    assert.equal(timeoutRes.data.handoff.status, 'failed');
    assert.equal(timeoutRes.data.result.timedOut, true);
    assert.match(timeoutRes.data.result.failureReason, /超时/);

    // 12. Source Profile boundary handoffTargets allowlist enforcement
    const alphaCfg = await apiJson(baseUrl, '/api/profiles/config?profile=alpha');
    assert.equal(alphaCfg.status, 200);
    const restrictAlpha = await apiJson(baseUrl, '/api/profiles/config?profile=alpha', {
      method: 'PATCH',
      body: {
        instructions: alphaCfg.data.instructions || '',
        revision: alphaCfg.data.revision,
        boundary: { ...alphaCfg.data.boundary, handoffTargets: ['gamma'] },
      },
    });
    assert.equal(restrictAlpha.status, 200);
    const blockedBySourceBoundary = await apiJson(baseUrl, '/api/handoffs?profile=alpha', {
      method: 'POST',
      body: { toProfileId: 'beta', title: 'Blocked by A boundary', briefing: 'Must be denied' },
    });
    assert.equal(blockedBySourceBoundary.status, 403);
    assert.equal(blockedBySourceBoundary.data.code, 'HANDOFF_TARGET_NOT_ALLOWED');

    // Restore alpha handoffTargets, then verify revoking beta's inbound grant blocks alpha
    await apiJson(baseUrl, '/api/profiles/config?profile=alpha', {
      method: 'PATCH',
      body: {
        instructions: restrictAlpha.data.instructions || '',
        revision: restrictAlpha.data.revision,
        boundary: { ...restrictAlpha.data.boundary, handoffTargets: [] },
      },
    });
    const revokeRes = await apiJson(baseUrl, '/api/workbench/capabilities/workflow-access?profile=beta', {
      method: 'PATCH',
      headers: { 'x-cortex-workbench': '1' },
      body: { inboundProfileIds: [] },
    });
    assert.equal(revokeRes.status, 200);
    const afterRevoke = await apiJson(baseUrl, '/api/handoffs?profile=alpha', {
      method: 'POST',
      body: { toProfileId: 'beta', title: 'After revoke', briefing: 'Should fail' },
    });
    assert.equal(afterRevoke.status, 403);
    assert.equal(afterRevoke.data.code, 'HANDOFF_UNAUTHORIZED');

    wsAlpha.close();
  } finally {
    try { coreProc.kill('SIGTERM'); } catch {}
    await delay(200);
    try { coreProc.kill('SIGKILL'); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
