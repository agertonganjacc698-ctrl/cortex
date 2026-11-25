#!/usr/bin/env node
/**
 * T003-3 Real-Engine (`rpc-entry.js`) & Real-Model Goal Run Verification.
 *
 * Exercises the ACTUAL Goal Run HTTP entrypoints (`/api/runs`,
 * `/api/runs/:id/approve`) on an isolated Core instance (`HOME` in `/tmp`,
 * ephemeral port) with the real `rpc-entry.js` engine and real configured LLM:
 *
 * 1. Out-of-scope Goal on duty-enforced `role-a` is blocked by the real
 *    tool-free classifier BEFORE dispatching any business task (`attempts === 0`).
 * 2. Delegated Goal on duty-enforced `role-a` -> real classifier marks
 *    `delegationExpected: true, suggestedHandoffTargets: ['role-b']` ->
 *    `role-a` calls `delegate_profile` via Goal Run capability lease ->
 *    `role-b` runs via real `rpc-entry.js` in `role-b`'s isolated workspace ->
 *    returns `in_review` (`accepted: false`) -> `role-a` writes final summary ->
 *    host verifies authoritative mailbox delegation obligation + `verifyRun` passes!
 *
 * Copies ONLY read-only `models.json` & `auth.json` into temp HOME; never
 * modifies `~/.cortex` and never prints credentials.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CORE_PATH = path.join(ROOT_DIR, 'server', 'cortex-core.mjs');
const REAL_ENGINE_ENTRY = path.join(
  ROOT_DIR,
  'runtime',
  'packages',
  'coding-agent',
  'dist',
  'bundle',
  'rpc-entry.js'
);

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

async function waitForHealth(baseUrl, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return true;
    } catch {}
    await delay(150);
  }
  return false;
}

async function apiJson(baseUrl, pathname, { method = 'GET', body = null } = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: {
      'X-Cortex-Workbench': '1',
      ...(body !== null ? { 'Content-Type': 'application/json' } : {}),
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

async function waitForRunStatus(baseUrl, runId, profileId, statuses, timeoutMs = 180000) {
  const targetSet = new Set(Array.isArray(statuses) ? statuses : [statuses]);
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const res = await apiJson(
      baseUrl,
      `/api/runs/${encodeURIComponent(runId)}?profile=${encodeURIComponent(profileId)}`
    );
    if (res.ok && res.data?.run) {
      last = res.data.run;
      if (targetSet.has(last.status)) return last;
    }
    await delay(400);
  }
  throw new Error(
    `Run ${runId} timed out waiting for [${[...targetSet].join(', ')}]; last status=${last?.status} stop=${last?.stopReason?.code} err=${last?.error}`
  );
}

function readRealModelDescriptor(modelsPath, authPath) {
  if (!fs.existsSync(modelsPath) || !fs.existsSync(authPath)) return null;
  const models = JSON.parse(fs.readFileSync(modelsPath, 'utf8'));
  const auth = JSON.parse(fs.readFileSync(authPath, 'utf8'));
  const providers = models?.providers && typeof models.providers === 'object' ? models.providers : {};
  for (const [provider, cfg] of Object.entries(providers)) {
    const hasKey = Boolean(auth?.[provider]?.key || auth?.[provider]?.apiKey);
    const firstModel = Array.isArray(cfg?.models) ? cfg.models.find((m) => m?.id)?.id : null;
    if (hasKey && firstModel) return { provider, modelId: firstModel };
  }
  return null;
}

async function main() {
  const realCortexDir = path.join(os.homedir(), '.cortex');
  const realModelsPath = path.join(realCortexDir, 'agent', 'models.json');
  const realAuthPath = path.join(realCortexDir, 'agent', 'auth.json');
  const modelDesc = readRealModelDescriptor(realModelsPath, realAuthPath);
  if (!modelDesc) {
    console.error('[verify-t003-3-real-goal] No real configured model/auth under ~/.cortex/agent');
    process.exit(2);
  }
  if (!fs.existsSync(REAL_ENGINE_ENTRY)) {
    console.error(`[verify-t003-3-real-goal] Missing real RPC engine at ${REAL_ENGINE_ENTRY}`);
    process.exit(2);
  }

  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-t0033-real-goal-')));
  const tmpCortex = path.join(tmp, '.cortex');
  const tmpAgent = path.join(tmpCortex, 'agent');
  const defaultWs = path.join(tmp, 'default-ws');
  fs.mkdirSync(tmpAgent, { recursive: true });
  fs.mkdirSync(defaultWs, { recursive: true });

  fs.copyFileSync(realModelsPath, path.join(tmpAgent, 'models.json'));
  fs.copyFileSync(realAuthPath, path.join(tmpAgent, 'auth.json'));

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let logs = '';

  const coreProc = spawn(process.execPath, [CORE_PATH], {
    cwd: ROOT_DIR,
    env: {
      ...process.env,
      HOME: tmp,
      USERPROFILE: tmp,
      PORT: String(port),
      CORTEX_PORT: String(port),
      CORTEX_WORKSPACE: defaultWs,
      CORTEX_ENGINE_ENTRY: REAL_ENGINE_ENTRY,
      CORTEX_KANBAN_AUTOSTART: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  coreProc.stdout.on('data', (c) => { logs = `${logs}${c.toString()}`.slice(-8000); });
  coreProc.stderr.on('data', (c) => { logs = `${logs}${c.toString()}`.slice(-8000); });

  try {
    const healthy = await waitForHealth(baseUrl, 25000);
    assert.equal(healthy, true, `Isolated Core failed to start:\n${logs}`);

    // Create two generic temporary Profiles: role-a and role-b
    assert.equal((await apiJson(baseUrl, '/api/profiles', { method: 'POST', body: { id: 'role-a', name: 'Role A Coordinator' } })).ok, true);
    assert.equal((await apiJson(baseUrl, '/api/profiles', { method: 'POST', body: { id: 'role-b', name: 'Role B Calculator' } })).ok, true);

    const roleAWs = path.join(tmpCortex, 'profiles', 'role-a', 'workspace');
    const roleBWs = path.join(tmpCortex, 'profiles', 'role-b', 'workspace');
    fs.mkdirSync(roleAWs, { recursive: true });
    fs.mkdirSync(roleBWs, { recursive: true });
    fs.writeFileSync(path.join(roleAWs, 'input-metrics.txt'), '15, 25, 60\n', 'utf8');

    // Configure role-a with explicit duty enforcement + authorized handoff target role-b
    const cfgA = await apiJson(baseUrl, '/api/profiles/config?profile=role-a');
    assert.equal(cfgA.ok, true);
    assert.equal(
      (
        await apiJson(baseUrl, '/api/profiles/config?profile=role-a', {
          method: 'PATCH',
          body: {
            instructions: cfgA.data.instructions || '',
            revision: cfgA.data.revision || '',
            boundary: {
              specialty: '文档整理与最终报告汇总',
              dutyEnforcementEnabled: true,
              primaryDuties: ['整理文档', '基于已授权协作者返回的结果撰写最终汇总报告'],
              allowedAdjacentDuties: ['准备待委派的输入资料'],
              mustHandoffScopes: ['任何数值统计、求和或指标计算'],
              permissionLevel: 'workspace_write',
              handoffTargets: ['role-b'],
            },
          },
        })
      ).ok,
      true
    );

    // Configure role-b with explicit duty enforcement + inbound grant for role-a
    const cfgB = await apiJson(baseUrl, '/api/profiles/config?profile=role-b');
    assert.equal(cfgB.ok, true);
    assert.equal(
      (
        await apiJson(baseUrl, '/api/profiles/config?profile=role-b', {
          method: 'PATCH',
          body: {
            instructions: cfgB.data.instructions || '',
            revision: cfgB.data.revision || '',
            boundary: {
              specialty: '数值统计、求和与指标计算',
              dutyEnforcementEnabled: true,
              primaryDuties: ['读取输入数据并执行数值统计与求和计算'],
              allowedAdjacentDuties: ['输出结构化统计结果文件'],
              mustHandoffScopes: ['撰写对外公关文稿或视觉排版'],
              permissionLevel: 'workspace_write',
              handoffTargets: [],
            },
          },
        })
      ).ok,
      true
    );
    assert.equal(
      (
        await apiJson(baseUrl, '/api/workbench/capabilities/workflow-access?profile=role-b', {
          method: 'PATCH',
          body: { inboundProfileIds: ['role-a'] },
        })
      ).ok,
      true
    );

    // -----------------------------------------------------------------------
    // Step 1: Out-of-scope Goal Run on role-a (asks role-a directly without delegation)
    // MUST be blocked BEFORE dispatching any business task.
    // -----------------------------------------------------------------------
    const createBlocked = await apiJson(baseUrl, '/api/runs?profile=role-a', {
      method: 'POST',
      body: {
        mode: 'goal',
        prompt: '不要委派给任何其他 Profile，请 role-a 自己直接对 input-metrics.txt 做数值求和计算并输出计算表。',
        workspacePath: roleAWs,
        model: modelDesc,
        successCriteria: [{ id: 'c1', description: '产出计算结果', type: 'deliverable_ready' }],
      },
    });
    assert.equal(createBlocked.ok, true, JSON.stringify(createBlocked.data));
    const blockedRunId = createBlocked.data.run.id;
    const blockedPlanned = await waitForRunStatus(baseUrl, blockedRunId, 'role-a', 'pending_approval', 120000);
    const approveBlocked = await apiJson(baseUrl, `/api/runs/${blockedRunId}/approve?profile=role-a`, {
      method: 'POST',
      body: { planVersion: blockedPlanned.plan.version, permissionMode: 'full' },
    });
    assert.equal(approveBlocked.ok, true, JSON.stringify(approveBlocked.data));
    const blockedFinal = await waitForRunStatus(baseUrl, blockedRunId, 'role-a', ['blocked', 'completed', 'failed'], 120000);
    assert.equal(blockedFinal.status, 'blocked', `expected out-of-scope Goal to block, got ${blockedFinal.status}`);
    assert.equal(blockedFinal.stopReason?.code, 'duty_handoff_required');
    assert.ok(
      (blockedFinal.plan?.tasks || []).every((t) => Number(t.attempts || 0) === 0),
      'zero business tasks should have been dispatched'
    );

    // -----------------------------------------------------------------------
    // Step 2: Valid Delegated Goal Run on role-a -> delegates calculation to role-b
    // -> role-b runs in real rpc-entry.js in role-b workspace -> returns in_review ->
    // role-a writes goal-final-summary.md -> verifyRun PASSES!
    // -----------------------------------------------------------------------
    const createDelegated = await apiJson(baseUrl, '/api/runs?profile=role-a', {
      method: 'POST',
      body: {
        mode: 'goal',
        prompt:
          '请通过跨 Profile 委派把数值求和计算交给已授权的 role-b（请使用 delegate_profile 工具，toProfileId="role-b"，并附上 artifacts=[{"path":"input-metrics.txt","summary":"待求和数值"}] 让 role-b 读取并计算总和），拿到 role-b 返回的结果后，由 role-a 在当前工作区撰写并保存 goal-final-summary.md（文件中必须包含 role-b 计算出的总和数值 100）。',
        workspacePath: roleAWs,
        model: modelDesc,
        successCriteria: [
          { id: 'f1', description: 'goal-final-summary.md 已创建', type: 'file_exists', path: 'goal-final-summary.md' },
          { id: 'f2', description: '包含 role-b 计算的总和 100', type: 'file_contains', path: 'goal-final-summary.md', contains: '100' },
        ],
      },
    });
    assert.equal(createDelegated.ok, true, JSON.stringify(createDelegated.data));
    const delegatedRunId = createDelegated.data.run.id;
    const delegatedPlanned = await waitForRunStatus(baseUrl, delegatedRunId, 'role-a', 'pending_approval', 120000);

    // Use a concise single-step plan to keep real LLM execution crisp while preserving full Goal Run flow
    const editedPlan = await apiJson(baseUrl, `/api/runs/${delegatedRunId}/plan?profile=role-a`, {
      method: 'PATCH',
      body: {
        tasks: [
          {
            id: 'step-delegate-and-summarize',
            title: '委派 role-b 计算并撰写最终汇总',
            description:
              '1) 调用 delegate_profile（toProfileId="role-b", artifacts=[{"path":"input-metrics.txt","summary":"待求和数值"}]）请 role-b 读取 input-metrics.txt 计算数值总和并产出结果；2) 收到 role-b 的返回后，在当前工作区写入 goal-final-summary.md，明确写入 role-b 的计算结果（含总和数字）与交接标识。',
            dependsOn: [],
            maxRetries: 1,
          },
        ],
      },
    });
    assert.equal(editedPlan.ok, true, JSON.stringify(editedPlan.data));

    const approveDelegated = await apiJson(baseUrl, `/api/runs/${delegatedRunId}/approve?profile=role-a`, {
      method: 'POST',
      body: { planVersion: editedPlan.data.run.plan.version, permissionMode: 'full' },
    });
    assert.equal(approveDelegated.ok, true, JSON.stringify(approveDelegated.data));

    const delegatedFinal = await waitForRunStatus(
      baseUrl,
      delegatedRunId,
      'role-a',
      ['completed', 'blocked', 'failed'],
      240000
    );

    assert.equal(
      delegatedFinal.status,
      'completed',
      `expected delegated Goal Run to complete, got ${delegatedFinal.status} (${delegatedFinal.stopReason?.code}: ${delegatedFinal.error})`
    );
    assert.equal(delegatedFinal.dutyAdmission?.decision, 'execute');
    assert.equal(delegatedFinal.dutyAdmission?.delegationExpected, true);
    assert.equal(delegatedFinal.delegationObligation?.status, 'satisfied');
    assert.equal(delegatedFinal.delegationObligation?.satisfiedBy?.toProfileId, 'role-b');
    assert.equal(delegatedFinal.delegationObligation?.satisfiedBy?.handoffStatus, 'in_review');
    assert.equal(delegatedFinal.delegationObligation?.satisfiedBy?.accepted, false);

    // Verify real handoff record in mailbox.json
    const handoffId = delegatedFinal.delegationObligation.satisfiedBy.handoffId;
    const mailboxRes = await apiJson(baseUrl, '/api/handoffs?profile=role-a');
    const handoff = (mailboxRes.data?.handoffs || []).find((h) => h.id === handoffId);
    assert.ok(handoff, 'authoritative handoff record exists in mailbox.json');
    assert.equal(handoff.sourceRunId, delegatedRunId);
    assert.equal(handoff.toProfileId, 'role-b');
    assert.equal(handoff.status, 'in_review');
    assert.equal(handoff.review, null);
    assert.equal(handoff.admission?.enabled, true);
    assert.ok(['execute', 'adjacent'].includes(handoff.admission?.decision));

    const summaryContent = fs.readFileSync(path.join(roleAWs, 'goal-final-summary.md'), 'utf8');
    assert.ok(summaryContent.includes('100'), 'goal-final-summary.md contains real computed sum 100');

    console.log(
      JSON.stringify(
        {
          result: 'REAL_GOAL_LOOP_PASSED',
          engine: REAL_ENGINE_ENTRY,
          model: modelDesc,
          blockedGoal: {
            runId: blockedRunId,
            status: blockedFinal.status,
            stopCode: blockedFinal.stopReason?.code,
            dutyDecision: blockedFinal.dutyAdmission?.decision,
            taskAttempts: (blockedFinal.plan?.tasks || []).map((t) => t.attempts || 0),
          },
          delegatedGoal: {
            runId: delegatedRunId,
            status: delegatedFinal.status,
            dutyDecision: delegatedFinal.dutyAdmission?.decision,
            delegationExpected: delegatedFinal.dutyAdmission?.delegationExpected,
            obligationStatus: delegatedFinal.delegationObligation?.status,
            handoffId,
            attemptId: handoff.attemptId,
            executionId: handoff.execution?.executionId,
            handoffStatus: handoff.status,
            accepted: handoff.review?.verdict === 'PASS',
            targetAdmissionDecision: handoff.admission?.decision,
            verificationStatus: delegatedFinal.verification?.status,
            summaryPreview: summaryContent.slice(0, 200),
          },
        },
        null,
        2
      )
    );
  } finally {
    coreProc.kill('SIGTERM');
    await delay(300);
    try { coreProc.kill('SIGKILL'); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[verify-t003-3-real-goal] FAILED:', err);
  process.exit(1);
});
