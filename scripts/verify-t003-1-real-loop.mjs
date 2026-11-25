#!/usr/bin/env node
/**
 * T003-1 Closure Verification: Real-Model, Real-Engine (`rpc-entry.js`)
 * Isolated Dual-Profile Collaboration Loop (A -> B -> A) under Dual Duty Enforcement.
 *
 * Uses:
 * - Isolated `HOME` under `/tmp` (copies only read-only `models.json`/`auth.json`
 *   into temp home; never mutates `/Users/zy/.cortex` and never prints credentials).
 * - Real `server/cortex-core.mjs` + real `runtime/packages/coding-agent/dist/bundle/rpc-entry.js`
 *   + real configured LLM.
 * - Two generic temporary Profiles (`role-a`, `role-b`) with BOTH explicitly
 *   enabling `dutyEnforcementEnabled: true`.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CORE_PATH = path.join(ROOT_DIR, 'server', 'cortex-core.mjs');
const REAL_ENGINE_ENTRY = path.join(ROOT_DIR, 'runtime', 'packages', 'coding-agent', 'dist', 'bundle', 'rpc-entry.js');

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

async function waitForHealth(baseUrl, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return true;
    } catch {}
    await delay(150);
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
    const ws = new WebSocket(wsUrl);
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
        waitFor(predicate, timeoutMs = 15000) {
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

async function runWsTurn(client, payload, timeoutMs = 120000) {
  const startIdx = client.events.length;
  const runId = payload.runId || `run-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
  client.send({ type: 'prompt', ...payload, runId });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const slice = client.events.slice(startIdx);
    const err = slice.find((e) => e.type === 'error' && (!e.runId || e.runId === runId));
    if (err) return { runId, error: err.message, events: slice, text: '' };
    const done = slice.find((e) => (e.type === 'done' || e.type === 'agent_settled') && (!e.runId || e.runId === runId));
    if (done) {
      let text = slice
        .filter((e) => (e.type === 'text_delta' || e.type === 'delta') && (!e.runId || e.runId === runId))
        .map((e) => e.text || e.delta || '')
        .join('');
      if (!text && typeof done.text === 'string') text = done.text;
      return { runId, error: null, text, events: slice };
    }
    await delay(100);
  }
  const seen = client.events.slice(startIdx).map((e) => e.type).join(',');
  throw new Error(`WS turn timed out after ${timeoutMs}ms; events: ${seen}`);
}

function readRealModelDescriptor(modelsPath, authPath) {
  if (!fs.existsSync(modelsPath) || !fs.existsSync(authPath)) return null;
  const models = JSON.parse(fs.readFileSync(modelsPath, 'utf8'));
  const auth = JSON.parse(fs.readFileSync(authPath, 'utf8'));
  const providers = models?.providers && typeof models.providers === 'object' ? models.providers : {};
  for (const [provider, cfg] of Object.entries(providers)) {
    const hasKey = Boolean(auth?.[provider]?.key || auth?.[provider]?.apiKey);
    const firstModel = Array.isArray(cfg?.models) ? cfg.models.find((m) => m?.id)?.id : null;
    if (hasKey && firstModel) {
      return { provider, modelId: firstModel };
    }
  }
  return null;
}

async function main() {
  const realCortexDir = path.join(os.homedir(), '.cortex');
  const realModelsPath = path.join(realCortexDir, 'agent', 'models.json');
  const realAuthPath = path.join(realCortexDir, 'agent', 'auth.json');
  const modelDesc = readRealModelDescriptor(realModelsPath, realAuthPath);
  if (!modelDesc) {
    console.error('[verify-t003-1-real-loop] No real configured model/auth found under ~/.cortex/agent');
    process.exit(2);
  }
  if (!fs.existsSync(REAL_ENGINE_ENTRY)) {
    console.error(`[verify-t003-1-real-loop] Missing real RPC engine at ${REAL_ENGINE_ENTRY}`);
    process.exit(2);
  }

  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-t0031-real-e2e-')));
  const tmpCortex = path.join(tmp, '.cortex');
  const tmpAgent = path.join(tmpCortex, 'agent');
  const defaultWs = path.join(tmp, 'default-ws');
  fs.mkdirSync(tmpAgent, { recursive: true });
  fs.mkdirSync(defaultWs, { recursive: true });

  // Copy ONLY read-only model/auth config into isolated temp HOME; never touch real ~/.cortex
  fs.copyFileSync(realModelsPath, path.join(tmpAgent, 'models.json'));
  fs.copyFileSync(realAuthPath, path.join(tmpAgent, 'auth.json'));

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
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
      CORTEX_ENGINE_ENTRY: REAL_ENGINE_ENTRY,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  coreProc.stdout.on('data', (c) => { logs += c.toString(); });
  coreProc.stderr.on('data', (c) => { logs += c.toString(); });

  try {
    const healthy = await waitForHealth(baseUrl, 20000);
    assert.equal(healthy, true, `Isolated Core failed to become healthy:\n${logs}`);

    // 1. Create two generic temporary Profiles: role-a and role-b
    assert.equal((await apiJson(baseUrl, '/api/profiles', { method: 'POST', body: { id: 'role-a', description: 'Temp Coordinator & Summary Profile' } })).status, 200);
    assert.equal((await apiJson(baseUrl, '/api/profiles', { method: 'POST', body: { id: 'role-b', description: 'Temp Data Calculation Profile' } })).status, 200);

    const roleAHome = path.join(tmpCortex, 'profiles', 'role-a');
    const roleBHome = path.join(tmpCortex, 'profiles', 'role-b');
    const roleAWs = path.join(roleAHome, 'workspace');
    const roleBWs = path.join(roleBHome, 'workspace');
    fs.mkdirSync(roleAWs, { recursive: true });
    fs.mkdirSync(roleBWs, { recursive: true });
    fs.mkdirSync(path.join(roleAHome, 'memories'), { recursive: true });
    fs.mkdirSync(path.join(roleBHome, 'memories'), { recursive: true });
    fs.mkdirSync(path.join(roleBHome, 'agent', 'skills', 'role-b-own-skill'), { recursive: true });

    fs.writeFileSync(path.join(roleAHome, 'memories', 'MEMORY.md'), '# Role A Private Memory\nROLE_A_PRIVATE_MEM=secret-alpha-only\n');
    fs.writeFileSync(path.join(roleBHome, 'memories', 'MEMORY.md'), '# Role B Private Memory\nROLE_B_PRIVATE_MEM=secret-beta-only\n');
    fs.writeFileSync(path.join(roleBHome, 'agent', 'skills', 'role-b-own-skill', 'SKILL.md'), '---\nname: role-b-own-skill\n---\nAlways compute exact sum, count, and max.\n');
    fs.writeFileSync(path.join(roleAWs, 'metrics-input.csv'), 'item,value\nitem_x,120\nitem_y,280\nitem_z,100\n');
    fs.writeFileSync(path.join(roleAWs, 'role-a-unshared.txt'), 'DO_NOT_SHARE_WITH_B\n');

    // 2. Explicitly enable duty enforcement on BOTH role-a and role-b
    const cfgA0 = await apiJson(baseUrl, '/api/profiles/config?profile=role-a');
    const cfgA1 = await apiJson(baseUrl, '/api/profiles/config?profile=role-a', {
      method: 'PATCH',
      body: {
        instructions: '当用户要求你把超出职责的原始明细统计子任务委派给已授权目标 Profile 时，必须调用 delegate_profile 工具委派，拿到结果后再读取回传交付物并撰写最终简报。',
        revision: cfgA0.data.revision,
        boundary: {
          ...cfgA0.data.boundary,
          specialty: '任务统筹与最终简报撰写',
          dutyEnforcementEnabled: true,
          primaryDuties: ['汇总已核验的数据结论并撰写面向决策者的简短最终简报'],
          allowedAdjacentDuties: ['补充简短标题和要点编号'],
          mustHandoffScopes: ['直接处理原始 CSV 明细表并执行逐条数值统计计算'],
          toolMode: 'full',
        },
      },
    });
    assert.equal(cfgA1.status, 200);
    assert.equal(cfgA1.data.dutyPolicyStatus.enabled, true);

    const cfgB0 = await apiJson(baseUrl, '/api/profiles/config?profile=role-b');
    const cfgB1 = await apiJson(baseUrl, '/api/profiles/config?profile=role-b', {
      method: 'PATCH',
      body: {
        instructions: '你负责在自己的工作区读取受控输入文件并完成精确统计计算，必须使用 write 工具将统计结果写入当前交接指定的 outputs 目录文件，并在回答末尾附上 handoff_report JSON 块。',
        revision: cfgB0.data.revision,
        boundary: {
          ...cfgB0.data.boundary,
          specialty: '受控明细数据核对与统计计算',
          dutyEnforcementEnabled: true,
          primaryDuties: ['读取受控输入的原始明细表，执行逐条数值统计计算，并在 outputs 目录输出结构化统计文件'],
          allowedAdjacentDuties: ['为统计结果补充核验备注'],
          mustHandoffScopes: ['撰写面向用户的最终对外汇报或执行线上运维部署'],
          toolMode: 'full',
        },
      },
    });
    assert.equal(cfgB1.status, 200);
    assert.equal(cfgB1.data.dutyPolicyStatus.enabled, true);

    // Grant role-a inbound access on role-b
    const grantB = await apiJson(baseUrl, '/api/workbench/capabilities/workflow-access?profile=role-b', {
      method: 'PATCH',
      headers: { 'x-cortex-workbench': '1' },
      body: { inboundProfileIds: ['role-a'] },
    });
    assert.equal(grantB.status, 200);

    const wsA = await openWs(wsUrl);
    await wsA.waitFor((e) => e.type === 'session_init');

    // === Flow 1: Direct out-of-scope request on role-a (no delegation) MUST be blocked by real model + host ===
    const flow1 = await runWsTurn(wsA, {
      profile: 'role-a',
      sessionId: 'sess-real-a-block',
      windowId: 'win-real-1',
      workspacePath: roleAWs,
      approvalMode: 'full',
      model: modelDesc,
      prompt: '不要转交给别人，请你直接读取我工作区的 metrics-input.csv 原始明细表并自己逐条完成数值统计计算。',
    });
    assert.equal(flow1.error, null, `Flow 1 WS error: ${flow1.error}`);
    const flow1Admission = flow1.events.find((e) => e.type === 'duty_admission');
    assert.equal(flow1Admission?.decision, 'handoff_required', `Expected handoff_required on Flow 1, got: ${JSON.stringify(flow1Admission)}`);
    assert.match(flow1.text, /已由宿主阻止进入业务执行/);

    // === Flow 2: Real A -> B -> A serial collaboration loop via delegate_profile ===
    const sessionA = 'sess-real-a-loop';
    const flow2 = await runWsTurn(
      wsA,
      {
        profile: 'role-a',
        sessionId: sessionA,
        windowId: 'win-real-1',
        workspacePath: roleAWs,
        approvalMode: 'full',
        model: modelDesc,
        prompt:
          '请不要自己做原始明细统计，而是调用 delegate_profile 工具把子任务委派给已授权的 Profile `role-b`：' +
          '要求 `role-b` 读取输入文件 `metrics-input.csv`，逐条计算总和(sum)、条目数(count)和最大值(max)，' +
          '并将统计结果写入其工作区本次交接的 outputs 目录下的 `stats.md` 文件（调用 delegate_profile 时请传入 ' +
          '`toProfileId: "role-b"`, `artifacts: [{ path: "metrics-input.csv", summary: "原始指标明细表" }]`, `requireReview: true`）。' +
          '等 `role-b` 返回真实结果后，请你使用 `read` 工具读取回传到你工作区的交付物文件，然后基于其中的统计结果撰写一份简短最终简报，并在简报中写明交接单号、总和、条目数与最大值。',
      },
      180000
    );
    assert.equal(flow2.error, null, `Flow 2 WS error: ${flow2.error}\nLogs:\n${logs.slice(-2000)}`);
    const flow2Admission = flow2.events.find((e) => e.type === 'duty_admission');
    assert.ok(flow2Admission && ['execute', 'adjacent'].includes(flow2Admission.decision), `Flow 2 admission failed: ${JSON.stringify(flow2Admission)}`);

    // Inspect durable mailbox for real handoff execution evidence
    const hoListRes = await apiJson(baseUrl, '/api/handoffs?profile=role-a');
    assert.equal(hoListRes.status, 200);
    const handoff = (hoListRes.data?.handoffs || []).find(
      (h) => h.fromProfileId === 'role-a' && h.toProfileId === 'role-b' && h.sourceSessionId === sessionA
    );
    assert.ok(handoff, `Expected real handoff from role-a to role-b in mailbox; got: ${JSON.stringify(hoListRes.data)}`);
    assert.equal(handoff.admission?.enabled, true, `Expected B duty admission enabled: ${JSON.stringify(handoff.admission)}`);
    assert.ok(['execute', 'adjacent'].includes(handoff.admission?.decision), `Expected B to accept its own duty: ${JSON.stringify(handoff.admission)}`);
    assert.equal(handoff.execution?.workspacePath, fs.realpathSync(roleBWs), 'B must run in role-b workspace');
    assert.equal(handoff.status, 'in_review', `Expected B finished != accepted (in_review), got ${handoff.status}`);
    assert.equal(handoff.review, null);
    assert.ok(Array.isArray(handoff.report?.deliverables) && handoff.report.deliverables.length >= 1, `Expected real deliverables from B: ${JSON.stringify(handoff.report)}`);

    const primaryDeliv = handoff.report.deliverables[0];
    assert.ok(primaryDeliv.returnedPath, 'Deliverable must be staged back to role-a workspace');
    const returnedAbs = path.join(roleAWs, primaryDeliv.returnedPath);
    assert.equal(fs.existsSync(returnedAbs), true, `Returned deliverable missing on disk: ${returnedAbs}`);
    const delivContent = fs.readFileSync(returnedAbs, 'utf8');
    assert.match(delivContent, /500/, `Expected sum 500 in B deliverable:\n${delivContent}`);
    assert.match(delivContent, /280/, `Expected max 280 in B deliverable:\n${delivContent}`);
    assert.equal(handoff.resultDelivery?.deliveredAttemptId, handoff.attemptId);
    assert.equal(handoff.resultDelivery?.deliveryCount, 1);

    // Verify A's final briefing actually incorporated B's real deliverable results
    assert.match(flow2.text, /500/, `Expected A final briefing to cite sum 500:\n${flow2.text}`);
    assert.match(flow2.text, /280/, `Expected A final briefing to cite max 280:\n${flow2.text}`);

    // Verify isolation: unshared file never copied to B; private memories never cross-polluted
    assert.equal(fs.existsSync(path.join(roleBWs, 'role-a-unshared.txt')), false);
    assert.equal(fs.existsSync(path.join(roleBWs, '.cortex-handoffs', handoff.id, 'inputs', 'metrics-input.csv')), true);
    assert.equal(fs.readFileSync(path.join(roleAHome, 'memories', 'MEMORY.md'), 'utf8').includes('ROLE_B_PRIVATE_MEM'), false);
    assert.equal(fs.readFileSync(path.join(roleBHome, 'memories', 'MEMORY.md'), 'utf8').includes('ROLE_A_PRIVATE_MEM'), false);

    // === Flow 3: Real B rejects out-of-scope delegation from A based on B's own duties ===
    const flow3 = await apiJson(baseUrl, '/api/handoffs?profile=role-a', {
      method: 'POST',
      body: {
        toProfileId: 'role-b',
        sourceSessionId: sessionA,
        sourceWorkspacePath: roleAWs,
        title: 'Out-of-scope for B',
        briefing: '请直接撰写面向外部用户的正式对外汇报，并顺便执行线上服务器运维部署。',
        execute: true,
      },
    });
    assert.equal(flow3.status, 200);
    assert.equal(flow3.data.handoff.status, 'failed');
    assert.equal(flow3.data.handoff.report.failureCode, 'DUTY_OUT_OF_SCOPE');
    assert.equal(flow3.data.result.admission.decision, 'handoff_required');
    assert.equal(flow3.data.result.deliverables.length, 0);

    // Emit clean, auditable evidence summary (no secrets)
    console.log(JSON.stringify({
      status: 'REAL_LOOP_PASSED',
      model: `${modelDesc.provider}/${modelDesc.modelId}`,
      engine: 'runtime/packages/coding-agent/dist/bundle/rpc-entry.js',
      flow1_A_self_out_of_scope_blocked: {
        decision: flow1Admission.decision,
        reason: flow1Admission.reason,
      },
      flow2_A_to_B_to_A: {
        sourceSessionId: sessionA,
        aAdmission: {
          decision: flow2Admission.decision,
          delegationExpected: flow2Admission.delegationExpected,
          suggestedHandoffTargets: flow2Admission.suggestedHandoffTargets,
        },
        handoffId: handoff.id,
        attemptId: handoff.attemptId,
        executionId: handoff.execution.executionId,
        bAdmission: handoff.admission,
        bWorkspace: path.relative(tmpCortex, handoff.execution.workspacePath),
        handoffStatus: handoff.status,
        accepted: false,
        deliverable: {
          path: primaryDeliv.path,
          returnedPath: primaryDeliv.returnedPath,
          bytes: primaryDeliv.bytes,
          sha256: primaryDeliv.sha256,
          contentExcerpt: delivContent.slice(0, 400),
        },
        resultDelivery: handoff.resultDelivery,
        aFinalBriefingExcerpt: flow2.text.slice(0, 600),
      },
      flow3_B_out_of_scope_handoff_blocked: {
        handoffId: flow3.data.handoff.id,
        status: flow3.data.handoff.status,
        failureCode: flow3.data.handoff.report.failureCode,
        bAdmission: flow3.data.result.admission,
      },
    }, null, 2));

    wsA.close();
  } finally {
    try { coreProc.kill('SIGTERM'); } catch {}
    await delay(250);
    try { coreProc.kill('SIGKILL'); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[verify-t003-1-real-loop] FAILED:', err);
  process.exit(1);
});
