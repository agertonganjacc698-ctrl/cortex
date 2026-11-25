/**
 * T003-2: Host-Enforceable Delegation Constraint Regression Suite.
 *
 * Strictly separates deterministic PROGRAMMATIC ENFORCEMENT tests (server-side
 * pending delegation obligation, live handoff-store verification, completion
 * rejection when B is skipped / fails / rejects / stale-attempt / wrong-run)
 * from model semantic judgment.
 *
 * Run: node --test scripts/test-delegation-constraint.mjs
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
  createTurnDelegationObligation,
  evaluateHandoffAgainstObligation,
  evaluateTurnDelegationCompletion,
  recordDelegationOutcome,
} from '../server/profile-duty-admission.mjs';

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
    await delay(100);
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
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  return { status: res.status, ok: res.ok, data };
}

function openWs(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, testCoreWsOptions(wsUrl));
    const events = [];
    const waiters = [];
    ws.on('message', (raw) => {
      let ev;
      try { ev = JSON.parse(raw.toString()); } catch { return; }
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
        send(obj) { ws.send(JSON.stringify(obj)); },
        waitFor(predicate, timeoutMs = 8000) {
          const existing = events.find(predicate);
          if (existing) return Promise.resolve(existing);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const idx = waiters.indexOf(entry);
              if (idx >= 0) waiters.splice(idx, 1);
              rej(new Error(`WS waitFor timed out; events: ${events.map((e) => e.type).join(',')}`));
            }, timeoutMs);
            const entry = { predicate, resolve: res, timer };
            waiters.push(entry);
          });
        },
        close() { try { ws.close(); } catch {} },
      });
    });
    ws.once('error', reject);
  });
}

async function runWsTurn(client, payload) {
  const startIdx = client.events.length;
  const runId = payload.runId || `run-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
  client.send({ type: 'prompt', ...payload, runId });
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    const slice = client.events.slice(startIdx);
    const err = slice.find((e) => e.type === 'error' && (!e.runId || e.runId === runId));
    if (err) {
      return {
        runId,
        error: err.message,
        errorCode: err.code || null,
        doneEvent: null,
        text: '',
        events: slice,
      };
    }
    const done = slice.find((e) => (e.type === 'done' || e.type === 'agent_settled') && (!e.runId || e.runId === runId));
    if (done) {
      let text = '';
      for (const e of slice) {
        if (e.runId && e.runId !== runId) continue;
        if (e.type === 'text_replace') text = String(e.text || '');
        else if (e.type === 'text_delta' || e.type === 'delta') text += e.text || e.delta || '';
      }
      if (!text && typeof done.text === 'string') text = done.text;
      return { runId, error: null, errorCode: null, doneEvent: done, text, events: slice };
    }
    await delay(35);
  }
  throw new Error(`WS turn timed out; events: ${client.events.slice(startIdx).map((e) => e.type).join(',')}`);
}

function makeT0032EngineSource(traceLogPath) {
  return String.raw`
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

const traceLog = ${JSON.stringify(traceLogPath)};
const isClassifier = process.argv.includes('--no-tools') && process.argv.includes('--no-extensions');
const send = (obj) => console.log(JSON.stringify(obj));
${FAKE_TURN_SCOPE_HANDLER}

function appendTrace(entry) {
  fs.appendFileSync(traceLog, JSON.stringify({
    ts: Date.now(),
    role: isClassifier ? 'classifier' : 'business',
    profile: process.env.CORTEX_PROFILE || '',
    cwd: process.cwd(),
    handoffChild: process.env.CORTEX_HANDOFF_CHILD || '',
    handoffId: process.env.CORTEX_HANDOFF_ID || '',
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

  if (isClassifier) {
    const reqMatch = prompt.match(/<untrusted_task_request>([\s\S]*?)<\/untrusted_task_request>/);
    const reqText = reqMatch ? reqMatch[1] : prompt;
    let payload;
    if (reqText.includes('B_REJECT_DUTY')) {
      payload = {
        decision: 'handoff_required',
        reason: 'B 判定该子任务超出 B 自身职责',
        matchedDuty: 'B 必须转交范围',
        clarificationQuestions: [],
        suggestedHandoffTargets: [],
        delegationExpected: false,
        scopeExpanded: false,
      };
    } else if (reqText.includes('DIRECT_OUT_OF_SCOPE_NO_DELEGATION')) {
      payload = {
        decision: 'handoff_required',
        reason: '要求 A 自行执行越职任务且未授权委派',
        matchedDuty: 'A 必须转交范围',
        clarificationQuestions: [],
        suggestedHandoffTargets: ['beta'],
        delegationExpected: false,
        scopeExpanded: false,
      };
    } else if (reqText.includes('MODE_DELEGATE_')) {
      payload = {
        decision: 'execute',
        reason: '明确委派越职子任务给已授权目标 beta',
        matchedDuty: '委派协同 + A 本职汇总',
        delegatedWork: '由 beta 完成受控输入统计',
        clarificationQuestions: [],
        suggestedHandoffTargets: ['beta'],
        delegationExpected: true,
        scopeExpanded: false,
      };
    } else {
      payload = {
        decision: 'execute',
        reason: '本职任务',
        matchedDuty: '主要职责',
        clarificationQuestions: [],
        suggestedHandoffTargets: [],
        delegationExpected: false,
        scopeExpanded: false,
      };
    }
    appendTrace({ event: 'classify', decision: payload.decision, delegationExpected: payload.delegationExpected });
    send({ type: 'agent_start' });
    send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: JSON.stringify(payload) } });
    send({ type: 'agent_settled' });
    continue;
  }

  // Target Profile B execution
  if (process.env.CORTEX_HANDOFF_CHILD === '1') {
    const hoId = process.env.CORTEX_HANDOFF_ID;
    appendTrace({ event: 'b_execute', promptPreview: prompt.slice(0, 200) });
    if (prompt.includes('TRIGGER_B_FAIL')) {
      send({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'error', errorMessage: 'B worker crashed on subtask' },
      });
      send({ type: 'agent_settled' });
      continue;
    }
    const outDir = path.join(process.cwd(), '.cortex-handoffs', hoId, 'outputs');
    fs.mkdirSync(outDir, { recursive: true });
    const rel = '.cortex-handoffs/' + hoId + '/outputs/beta-stats.md';
    const stagedIn = path.join(process.cwd(), '.cortex-handoffs', hoId, 'inputs', 'prep-note.md');
    const inText = fs.existsSync(stagedIn) ? fs.readFileSync(stagedIn, 'utf8').trim() : 'NONE';
    fs.writeFileSync(path.join(process.cwd(), rel), '# Beta Stats\nfrom_prep=' + inText + '\nRESULT_CODE=777\n', 'utf8');
    const fence = String.fromCharCode(96, 96, 96);
    const report = {
      status: 'ready',
      summary: 'Beta computed RESULT_CODE=777 from ' + inText,
      deliverables: [{ path: rel, summary: 'Beta verified stats' }],
      evidence: ['cwd=' + process.cwd()],
    };
    send({ type: 'agent_start' });
    send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'OK\n' + fence + 'handoff_report\n' + JSON.stringify(report) + '\n' + fence } });
    send({ type: 'agent_settled' });
    continue;
  }

  // Source Profile A business execution scenarios
  appendTrace({ event: 'a_execute', hasHandoffResults: prompt.includes('<handoff_results>'), promptPreview: prompt.slice(0, 200) });

  // Scenario A1: A skips B completely and falsely claims completion
  if (prompt.includes('MODE_DELEGATE_SKIP_B')) {
    send({ type: 'agent_start' });
    send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '我已经直接完成了全部统计工作，结果是 999，任务已完成。' } });
    send({ type: 'agent_settled' });
    continue;
  }

  // Scenario A2: A prepares its own material, delegates to B, reads returned deliverable, and summarizes
  if (prompt.includes('MODE_DELEGATE_VALID_LOOP')) {
    // A legitimately prepares a file in A's own workspace before delegating
    fs.writeFileSync(path.join(process.cwd(), 'prep-note.md'), 'A_PREPARED_INPUT', 'utf8');
    const res = await fetch(process.env.CORTEX_CAPABILITY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cortex-Workbench': process.env.CORTEX_CAPABILITY_TOKEN },
      body: JSON.stringify({
        tool: 'delegate_profile',
        toProfileId: 'beta',
        title: 'Valid B delegation',
        briefing: 'Compute stats from prep-note.md',
        artifacts: [{ path: 'prep-note.md', summary: 'Prepared by A' }],
        requireReview: true,
        idempotencyKey: 'valid-loop-key-1',
      }),
    });
    const data = await res.json();
    const returnedAbs = data.deliverables?.[0]?.returnedPath ? path.join(process.cwd(), data.deliverables[0].returnedPath) : '';
    const returnedText = returnedAbs && fs.existsSync(returnedAbs) ? fs.readFileSync(returnedAbs, 'utf8') : '';
    const reply = 'A 已整理资料并委派给 beta（' + data.handoffId + '，status=' + data.status + '，accepted=' + data.accepted + '），读取回传产物确认：' + returnedText.trim();
    send({ type: 'agent_start' });
    send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: reply } });
    send({ type: 'agent_settled' });
    continue;
  }

  // Scenario A3: A tries to reuse OLD handoff via prior idempotencyKey from a previous run
  if (prompt.includes('MODE_DELEGATE_REUSE_OLD_HANDOFF')) {
    const res = await fetch(process.env.CORTEX_CAPABILITY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cortex-Workbench': process.env.CORTEX_CAPABILITY_TOKEN },
      body: JSON.stringify({
        tool: 'delegate_profile',
        toProfileId: 'beta',
        title: 'Reuse old handoff',
        briefing: 'Compute stats from prep-note.md',
        idempotencyKey: 'valid-loop-key-1',
      }),
    });
    const data = await res.json();
    send({ type: 'agent_start' });
    send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '复用旧交接单 ' + data.handoffId + '，任务已完成。' } });
    send({ type: 'agent_settled' });
    continue;
  }

  // Scenario A4: B rejects (DUTY_OUT_OF_SCOPE) and A tries to silently claim success -> host must reject!
  if (prompt.includes('MODE_DELEGATE_B_REJECT_FAKE_SUCCESS')) {
    await fetch(process.env.CORTEX_CAPABILITY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cortex-Workbench': process.env.CORTEX_CAPABILITY_TOKEN },
      body: JSON.stringify({
        tool: 'delegate_profile',
        toProfileId: 'beta',
        title: 'Rejected by B',
        briefing: 'B_REJECT_DUTY: out of scope for B',
      }),
    });
    send({ type: 'agent_start' });
    send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '我已经自行帮你把这部分全部搞定，任务已完成！' } });
    send({ type: 'agent_settled' });
    continue;
  }

  // Scenario A5: B fails and A honestly reports the failure & proposes next steps
  if (prompt.includes('MODE_DELEGATE_B_FAIL_HONEST')) {
    const res = await fetch(process.env.CORTEX_CAPABILITY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cortex-Workbench': process.env.CORTEX_CAPABILITY_TOKEN },
      body: JSON.stringify({
        tool: 'delegate_profile',
        toProfileId: 'beta',
        title: 'B fails honestly',
        briefing: 'TRIGGER_B_FAIL',
      }),
    });
    const data = await res.json();
    send({ type: 'agent_start' });
    send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '委派给 beta（' + data.handoffId + '）执行失败：' + data.failureReason + '。建议排查后重试。' } });
    send({ type: 'agent_settled' });
    continue;
  }

  // Default A primary duty turn
  send({ type: 'agent_start' });
  send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: JSON.stringify({ ok: true, hasHandoffResults: prompt.includes('<handoff_results>') }) } });
  send({ type: 'agent_settled' });
}
`;
}

test('Unit: server-side delegation obligation rejects unauthorized targets, queued receipts, old runs, stale attempts, and B failures', () => {
  // Unauthorized target -> fail closed (null)
  assert.equal(
    createTurnDelegationObligation({
      profileId: 'alpha',
      sessionId: 's1',
      runId: 'run-1',
      requiredTargets: ['ungranted'],
      authorizedHandoffTargets: ['beta'],
    }),
    null
  );

  const obligation = createTurnDelegationObligation({
    profileId: 'alpha',
    sessionId: 's1',
    runId: 'run-1',
    requiredTargets: ['beta'],
    authorizedHandoffTargets: ['beta'],
    delegatedWork: '统计明细数据',
  });
  assert.ok(obligation);

  // 1. Queued receipt (merely sent, not executed) -> NOT satisfied
  assert.equal(
    evaluateHandoffAgainstObligation(obligation, {
      id: 'ho_1',
      fromProfileId: 'alpha',
      toProfileId: 'beta',
      sourceSessionId: 's1',
      sourceRunId: 'run-1',
      status: 'queued',
      attemptId: 'att_1',
      execution: null,
      report: null,
    }).satisfied,
    false
  );

  // 2. Old handoff from prior run -> NOT satisfied
  assert.equal(
    evaluateHandoffAgainstObligation(obligation, {
      id: 'ho_old',
      fromProfileId: 'alpha',
      toProfileId: 'beta',
      sourceSessionId: 's1',
      sourceRunId: 'run-OLD',
      status: 'in_review',
      attemptId: 'att_old',
      execution: { executionId: 'exec_old' },
      report: { attemptId: 'att_old', status: 'ready', deliverables: [] },
    }).satisfied,
    false
  );

  // 3. Stale report attemptId mismatch -> NOT satisfied
  assert.equal(
    evaluateHandoffAgainstObligation(obligation, {
      id: 'ho_stale',
      fromProfileId: 'alpha',
      toProfileId: 'beta',
      sourceSessionId: 's1',
      sourceRunId: 'run-1',
      status: 'in_review',
      attemptId: 'att_2',
      execution: { executionId: 'exec_2' },
      report: { attemptId: 'att_1', status: 'ready', deliverables: [] },
    }).satisfied,
    false
  );

  // 4. B rejected (failed / DUTY_OUT_OF_SCOPE) -> NOT satisfied
  const failedHandoff = {
    id: 'ho_fail',
    fromProfileId: 'alpha',
    toProfileId: 'beta',
    sourceSessionId: 's1',
    sourceRunId: 'run-1',
    status: 'failed',
    attemptId: 'att_1',
    execution: { executionId: 'exec_1' },
    report: { attemptId: 'att_1', status: 'failed', failureCode: 'DUTY_OUT_OF_SCOPE', failureReason: '越职' },
  };
  recordDelegationOutcome(obligation, failedHandoff);
  assert.equal(obligation.status, 'failed');
  assert.equal(
    evaluateTurnDelegationCompletion(obligation, { responseText: '已全部搞定，任务已完成' }).action,
    'reject_false_success'
  );
  assert.equal(
    evaluateTurnDelegationCompletion(obligation, { responseText: 'beta 拒单失败（DUTY_OUT_OF_SCOPE），建议改派。' }).action,
    'complete_with_unmet_status'
  );

  // 5. Valid in_review (accepted: false) handoff for current run & attempt -> SATISFIED without extra human step!
  const validHandoff = {
    id: 'ho_ok',
    fromProfileId: 'alpha',
    toProfileId: 'beta',
    sourceSessionId: 's1',
    sourceRunId: 'run-1',
    status: 'in_review',
    attemptId: 'att_ok',
    execution: { executionId: 'exec_ok' },
    admission: { enabled: true, decision: 'execute' },
    report: { attemptId: 'att_ok', status: 'ready', deliverables: [{ path: 'out.md' }] },
    review: null,
  };
  recordDelegationOutcome(obligation, validHandoff);
  assert.equal(obligation.status, 'satisfied');
  const verdict = evaluateTurnDelegationCompletion(obligation, {
    getHandoff: () => validHandoff,
    responseText: '汇总完成',
  });
  assert.equal(verdict.action, 'allow_complete');
  assert.equal(verdict.evidence.handoffStatus, 'in_review');
  assert.equal(verdict.evidence.accepted, false);

  // 6. Live re-verification catches a later cancellation on the stored handoff
  const cancelledLater = evaluateTurnDelegationCompletion(obligation, {
    getHandoff: () => ({ ...validHandoff, status: 'cancelled' }),
    responseText: '汇总完成',
  });
  assert.notEqual(cancelledLater.action, 'allow_complete');
});

test('E2E isolated Core: T003-2 host delegation constraint enforces B execution, blocks skip/old/fake-success, preserves A prep & valid loop', { timeout: 45000 }, async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-t0032-e2e-')));
  const cortexHome = path.join(tmp, '.cortex');
  const defaultWs = path.join(tmp, 'default-ws');
  const enginePath = path.join(tmp, 't0032-engine.mjs');
  const traceLog = path.join(tmp, 'trace.jsonl');
  fs.mkdirSync(cortexHome, { recursive: true });
  fs.mkdirSync(defaultWs, { recursive: true });
  fs.writeFileSync(enginePath, makeT0032EngineSource(traceLog), 'utf8');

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
      OPENAI_API_KEY: 'sk-test-isolated-dummy',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  coreProc.stdout.on('data', (c) => { logs += c.toString(); });
  coreProc.stderr.on('data', (c) => { logs += c.toString(); });

  try {
    assert.equal(await waitForHealth(baseUrl, 15000), true, `Core failed:\n${logs}`);

    assert.equal((await apiJson(baseUrl, '/api/profiles', { method: 'POST', body: { id: 'alpha', description: 'A' } })).status, 200);
    assert.equal((await apiJson(baseUrl, '/api/profiles', { method: 'POST', body: { id: 'beta', description: 'B' } })).status, 200);

    const alphaWs = path.join(cortexHome, 'profiles', 'alpha', 'workspace');
    fs.mkdirSync(alphaWs, { recursive: true });

    // Enable duty enforcement on BOTH alpha and beta
    const cfgA = await apiJson(baseUrl, '/api/profiles/config?profile=alpha');
    assert.equal(
      (await apiJson(baseUrl, '/api/profiles/config?profile=alpha', {
        method: 'PATCH',
        body: {
          instructions: '',
          revision: cfgA.data.revision,
          boundary: {
            ...cfgA.data.boundary,
            dutyEnforcementEnabled: true,
            primaryDuties: ['整理资料并汇总简报'],
            mustHandoffScopes: ['执行受控明细统计'],
          },
        },
      })).status,
      200
    );
    const cfgB = await apiJson(baseUrl, '/api/profiles/config?profile=beta');
    assert.equal(
      (await apiJson(baseUrl, '/api/profiles/config?profile=beta', {
        method: 'PATCH',
        body: {
          instructions: '',
          revision: cfgB.data.revision,
          boundary: {
            ...cfgB.data.boundary,
            dutyEnforcementEnabled: true,
            primaryDuties: ['执行受控明细统计'],
            mustHandoffScopes: ['B 必须转交范围'],
          },
        },
      })).status,
      200
    );
    assert.equal(
      (await apiJson(baseUrl, '/api/workbench/capabilities/workflow-access?profile=beta', {
        method: 'PATCH',
        headers: { 'x-cortex-workbench': '1' },
        body: { inboundProfileIds: ['alpha'] },
      })).status,
      200
    );

    const wsA = await openWs(wsUrl);
    await wsA.waitFor((e) => e.type === 'session_init');
    const sessA = 'sess-t0032-a';

    // 1. Direct out-of-scope execution (even if caller tries to smuggle delegationExpected: true) -> blocked BEFORE business engine
    const blockedDirect = await runWsTurn(wsA, {
      profile: 'alpha',
      sessionId: sessA,
      windowId: 'w1',
      workspacePath: alphaWs,
      delegationExpected: true,
      prompt: 'DIRECT_OUT_OF_SCOPE_NO_DELEGATION: 自行完成受控明细统计',
    });
    assert.equal(blockedDirect.error, null);
    assert.match(blockedDirect.text, /已由宿主阻止进入业务执行/);

    // 2. A skips B and directly claims completion -> host REJECTS completion with DELEGATION_REQUIRED_UNMET
    const skipB = await runWsTurn(wsA, {
      profile: 'alpha',
      sessionId: sessA,
      windowId: 'w1',
      workspacePath: alphaWs,
      prompt: 'MODE_DELEGATE_SKIP_B: 委派给 beta 并汇总',
    });
    assert.equal(skipB.errorCode, 'DELEGATION_REQUIRED_UNMET');
    assert.equal(skipB.doneEvent, null);
    assert.ok(skipB.events.some((e) => e.type === 'text_replace' && e.text === ''));

    // 3. Valid loop: A prepares own file (`prep-note.md`), delegates to B, B returns `in_review` (`accepted: false`), A reads & summarizes
    const validLoop = await runWsTurn(wsA, {
      profile: 'alpha',
      sessionId: sessA,
      windowId: 'w1',
      workspacePath: alphaWs,
      prompt: 'MODE_DELEGATE_VALID_LOOP: 整理资料后委派给 beta 并汇总',
    });
    assert.equal(validLoop.error, null);
    assert.ok(fs.existsSync(path.join(alphaWs, 'prep-note.md')), 'A must remain able to prepare its own files');
    assert.match(validLoop.text, /RESULT_CODE=777/);
    assert.match(validLoop.text, /from_prep=A_PREPARED_INPUT/);
    assert.equal(validLoop.doneEvent?.completed, true);
    assert.equal(validLoop.doneEvent?.delegation?.satisfied, true);
    assert.equal(validLoop.doneEvent?.delegation?.handoffStatus, 'in_review');
    assert.equal(validLoop.doneEvent?.delegation?.accepted, false);

    // Next primary-duty turn on A must NOT duplicate-inject the already-delivered handoff result
    const afterValid = await runWsTurn(wsA, {
      profile: 'alpha',
      sessionId: sessA,
      windowId: 'w1',
      workspacePath: alphaWs,
      prompt: 'Normal follow-up primary task on A',
    });
    assert.equal(afterValid.error, null);
    assert.equal(JSON.parse(afterValid.text).hasHandoffResults, false);

    // 4. A tries to satisfy a NEW run by reusing the OLD handoff via idempotencyKey -> host REJECTS completion!
    const reuseOld = await runWsTurn(wsA, {
      profile: 'alpha',
      sessionId: sessA,
      windowId: 'w1',
      workspacePath: alphaWs,
      prompt: 'MODE_DELEGATE_REUSE_OLD_HANDOFF: 再次委派给 beta',
    });
    assert.equal(reuseOld.errorCode, 'DELEGATION_REQUIRED_UNMET');
    assert.equal(reuseOld.doneEvent, null);

    // 5. B rejects (DUTY_OUT_OF_SCOPE) and A tries to silently claim success -> host REJECTS with DELEGATION_UNMET_AFTER_FAILURE!
    const fakeSuccessAfterReject = await runWsTurn(wsA, {
      profile: 'alpha',
      sessionId: sessA,
      windowId: 'w1',
      workspacePath: alphaWs,
      prompt: 'MODE_DELEGATE_B_REJECT_FAKE_SUCCESS: 委派给 beta',
    });
    assert.equal(fakeSuccessAfterReject.errorCode, 'DELEGATION_UNMET_AFTER_FAILURE');
    assert.equal(fakeSuccessAfterReject.doneEvent, null);

    // 6. B fails and A honestly reports failure & next steps -> host returns honest unmet status (`completed: false`, `satisfied: false`) + status banner!
    const honestFail = await runWsTurn(wsA, {
      profile: 'alpha',
      sessionId: sessA,
      windowId: 'w1',
      workspacePath: alphaWs,
      prompt: 'MODE_DELEGATE_B_FAIL_HONEST: 委派给 beta',
    });
    assert.equal(honestFail.error, null);
    assert.equal(honestFail.doneEvent?.completed, false);
    assert.equal(honestFail.doneEvent?.delegation?.satisfied, false);
    assert.equal(honestFail.doneEvent?.delegation?.status, 'failed');
    assert.match(honestFail.text, /\[宿主委派状态\]/);
    assert.match(honestFail.text, /建议排查后重试/);

    wsA.close();
  } finally {
    try { coreProc.kill('SIGTERM'); } catch {}
    await delay(200);
    try { coreProc.kill('SIGKILL'); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
