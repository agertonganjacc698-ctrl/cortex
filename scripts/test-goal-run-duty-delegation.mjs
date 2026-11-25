#!/usr/bin/env node
/**
 * T003-3: Goal Run Duty Admission, Persistent Delegation Obligation & Recovery Tests.
 *
 * Exercises the REAL Cortex Core HTTP/WS Goal Run entrypoints (`/api/runs`,
 * `/api/runs/:id/approve`, `/api/runs/:id/pause`, `/api/runs/:id/resume`,
 * `/api/runs/planning-mode`) in an isolated temp HOME with an ephemeral port
 * and a deterministic fake RPC engine script.
 *
 * Covers:
 * 1. In-duty Goal executes & passes verifyRun (and reuses duty admission across
 *    unchanged steps); out-of-scope Goal blocks BEFORE business execution.
 * 2. Valid delegated Goal Run: A delegates to B via capability lease, B runs in
 *    B's own isolated Profile workspace/env, returns `in_review` (`accepted: false`)
 *    deliverable, A consumes it and passes `verifyRun`; AND B success alone does
 *    not bypass failed `verifyRun`.
 * 3. Missing B return (A skips B), B rejection (`DUTY_OUT_OF_SCOPE`), or stale
 *    handoff from an earlier Run CANNOT let Goal succeed.
 * 4. Switching active UI Profile via WS does NOT alter Goal Run's execution
 *    Profile; tombstoned/invalid `profileId` fails closed (never falls back to default).
 * 5. Pause + Resume preserves unmet obligations, prevents double-dispatching B
 *    when B already settled, and never reuses revoked inbound authorization.
 * 6. Unconfigured `default` main Agent stays compatible; Plan read-only stage
 *    (`mode: 'plan'` & `planning-mode`) never triggers business execution.
 */
import test from 'node:test';
import { registerTestCore, testCoreFetch as fetch, testCoreWsOptions } from './test-support/core-auth.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { handoffHasCurrentRunEvidence, handoffHasRunProvenance } from '../server/profile-handoff.mjs';

import {
  computeRunDutyScopeFingerprint,
  canReuseGoalRunAdmission,
} from '../server/profile-duty-admission.mjs';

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

async function waitForRunStatus(baseUrl, runId, profileId, expectedStatuses, timeoutMs = 20000) {
  const set = new Set(Array.isArray(expectedStatuses) ? expectedStatuses : [expectedStatuses]);
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const res = await fetch(`${baseUrl}/api/runs/${encodeURIComponent(runId)}?profile=${encodeURIComponent(profileId)}`);
    if (res.ok) {
      const data = await res.json();
      last = data.run || data;
      if (last && set.has(last.status)) return last;
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(
    `Run ${runId} did not reach [${[...set].join(', ')}] within ${timeoutMs}ms; last status=${last?.status} stop=${last?.stopReason?.code} err=${last?.error}`
  );
}

function readTraceEntries(traceLogPath) {
  if (!fs.existsSync(traceLogPath)) return [];
  return fs
    .readFileSync(traceLogPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function createFakeEngineScript(dir, traceLogPath) {
  const scriptPath = path.join(dir, 'fake-goal-rpc-engine.mjs');
  const script = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const TRACE_LOG = ${JSON.stringify(traceLogPath)};
const profileId = process.env.CORTEX_PROFILE || 'default';
const cwd = process.cwd();
const isHandoffChild = process.env.CORTEX_HANDOFF_CHILD === '1';
const capToken = process.env.CORTEX_CAPABILITY_TOKEN || '';
const capUrl = process.env.CORTEX_CAPABILITY_URL || '';
const planModeFile = process.env.CORTEX_PLAN_MODE_FILE || '';
const runId = process.env.CORTEX_RUN_ID || '';

function record(entry) {
  try {
    fs.appendFileSync(TRACE_LOG, JSON.stringify({
      ts: Date.now(),
      profileId,
      cwd,
      runId,
      isHandoffChild,
      hasCapToken: Boolean(capToken),
      hasPlanModeFile: Boolean(planModeFile),
      stateDir: process.env.CORTEX_STATE_DIR || '',
      skillsDir: process.env.CORTEX_SKILLS_DIR || '',
      memoryDir: process.env.CORTEX_MEMORY_DIR || '',
      ...entry,
    }) + '\\n');
  } catch {}
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

async function callCapability(tool, params) {
  const res = await fetch(capUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Cortex-Workbench': capToken,
    },
    body: JSON.stringify({ tool, ...params }),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

function reply(text) {
  emit({ type: 'agent_start' });
  emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: text } });
  emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' } });
  emit({ type: 'agent_settled' });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type !== 'prompt') return;
  const prompt = String(msg.message || '');

  // 1. Unified tool-free duty admission classifier
  if (prompt.includes('职责准入判定器')) {
    const m = prompt.match(/<untrusted_task_request>([\\s\\S]*?)<\\/untrusted_task_request>/);
    const reqText = m ? m[1] : prompt;
    const hasBetaAuthorized = /合法转交目标 Profile:[^\\n]*\\bbeta\\b/.test(prompt);
    let decision;
    if (profileId === 'beta') {
      if (reqText.includes('[BETA_OUT_OF_SCOPE]')) {
        decision = {
          decision: 'handoff_required',
          reason: '该子任务超出 beta 的统计计算职责范围',
          matchedDuty: '必须转交：视觉排版与法务审批',
          delegatedWork: '',
          clarificationQuestions: [],
          suggestedHandoffTargets: [],
          delegationExpected: false,
          scopeExpanded: false,
        };
      } else {
        decision = {
          decision: 'execute',
          reason: '符合 beta 的数值统计计算职责',
          matchedDuty: '数值统计与指标计算',
          delegatedWork: '',
          clarificationQuestions: [],
          suggestedHandoffTargets: [],
          delegationExpected: false,
          scopeExpanded: false,
        };
      }
    } else if (reqText.includes('[OUT_OF_SCOPE]')) {
      decision = {
        decision: 'handoff_required',
        reason: '请求要求 alpha 自行完成数值统计计算，超出 alpha 职责范围',
        matchedDuty: '必须转交：数值统计计算',
        delegatedWork: '',
        clarificationQuestions: [],
        suggestedHandoffTargets: hasBetaAuthorized ? ['beta'] : [],
        delegationExpected: false,
        scopeExpanded: false,
      };
    } else if (reqText.includes('[CLARIFY_REQUIRED]')) {
      decision = {
        decision: 'clarify_required',
        reason: '目标过于模糊，缺少范围与产出要求',
        matchedDuty: '',
        delegatedWork: '',
        clarificationQuestions: ['请明确本次目标的具体范围和期望交付物'],
        suggestedHandoffTargets: [],
        delegationExpected: false,
        scopeExpanded: false,
      };
    } else if (reqText.includes('[DELEGATE_BETA]')) {
      if (hasBetaAuthorized) {
        decision = {
          decision: 'execute',
          reason: 'alpha 负责协调准备与整合，数值计算子任务须委派给已授权目标 beta',
          matchedDuty: '文档整理与结论整合',
          delegatedWork: '对 metrics.txt 执行数值统计并输出统计结果',
          clarificationQuestions: [],
          suggestedHandoffTargets: ['beta'],
          delegationExpected: true,
          scopeExpanded: false,
        };
      } else {
        decision = {
          decision: 'handoff_required',
          reason: '目标 beta 未获入站授权，无法发起跨 Profile 委派',
          matchedDuty: '必须转交：数值统计计算',
          delegatedWork: '',
          clarificationQuestions: [],
          suggestedHandoffTargets: [],
          delegationExpected: false,
          scopeExpanded: false,
        };
      }
    } else {
      decision = {
        decision: 'execute',
        reason: '属于当前 Profile 的本职文档整理工作',
        matchedDuty: '文档整理与结论整合',
        delegatedWork: '',
        clarificationQuestions: [],
        suggestedHandoffTargets: [],
        delegationExpected: false,
        scopeExpanded: false,
      };
    }
    record({ kind: 'classifier', decision: decision.decision, delegationExpected: decision.delegationExpected });
    reply(JSON.stringify(decision));
    return;
  }

  // 2. Planner (Plan mode or Goal mode)
  if (prompt.startsWith('你是 Cortex 计划模式') || prompt.startsWith('你是目标模式内部执行')) {
    record({ kind: 'planner' });
    const goalMatch = prompt.match(/用户(?:目标|需求)：([^\\n]+)/);
    const userGoal = goalMatch ? goalMatch[1].trim() : prompt.slice(0, 120);
    const twoSteps = userGoal.includes('[TWO_STEP]');
    const pauseResume = userGoal.includes('[PAUSE_RESUME_DEDUPE]');
    const tasks = pauseResume
      ? [
          { title: '步骤1：委派 beta 完成统计 [STEP_DELEGATE]', description: '向 beta 委派数值统计子任务 [DELEGATE_BETA]', priority: 'high', dependsOn: [], maxRetries: 0, expectedArtifact: 'beta 统计结果' },
          { title: '步骤2：暂停后汇总交付 [STEP_SLOW_SYNTH]', description: '汇总 beta 结果并写入 final-report.md [DELEGATE_BETA]', priority: 'medium', dependsOn: [0], maxRetries: 0, expectedArtifact: 'final-report.md' },
        ]
      : twoSteps
        ? [
            { title: '步骤1：整理素材 [STEP_1]', description: '在本职范围内整理初步大纲', priority: 'high', dependsOn: [], maxRetries: 0, expectedArtifact: 'outline' },
            { title: '步骤2：输出文档 [STEP_2]', description: '写出最终文档 in-duty.md', priority: 'medium', dependsOn: [0], maxRetries: 0, expectedArtifact: 'in-duty.md' },
          ]
        : [
            { title: '步骤1：执行目标', description: userGoal, priority: 'high', dependsOn: [], maxRetries: userGoal.includes('[WRITE_THEN_FAIL]') ? 2 : 0, expectedArtifact: 'result' },
          ];
    const planJson = {
      summary: '自动化测试计划',
      objective: userGoal,
      scope: '测试范围',
      constraints: [],
      stopConditions: [],
      findings: ['只读调查完成'],
      assumptions: [],
      openQuestions: [],
      acceptance: [],
      tasks,
    };
    reply(JSON.stringify(planJson));
    return;
  }

  // 3. Target Profile B executing a cross-Profile handoff child
  if (isHandoffChild && profileId === 'beta') {
    record({ kind: 'handoff_worker_b' });
    const outDirMatch = prompt.match(/受控输出目录：([^\\n]+)/);
    const outDir = outDirMatch ? outDirMatch[1].trim() : cwd;
    const stagedMatch = prompt.match(/受控读取路径：([^\\n）]+)/);
    let inputVal = 'NO_INPUT';
    if (stagedMatch && fs.existsSync(stagedMatch[1].trim())) {
      inputVal = fs.readFileSync(stagedMatch[1].trim(), 'utf8').trim();
    }
    const outputFile = path.join(outDir, 'beta-stats.txt');
    fs.mkdirSync(path.dirname(outputFile), { recursive: true });
    fs.writeFileSync(outputFile, 'BETA_COMPUTED_SUM=42;INPUT=' + inputVal + ';PROFILE=' + profileId + '\\n', 'utf8');
    const report = {
      status: 'ready',
      summary: 'beta 已在隔离工作区完成统计：BETA_COMPUTED_SUM=42',
      deliverables: [outputFile],
      unresolved: [],
    };
    reply('已完成统计计算。\\n<<<HANDOFF_REPORT>>>' + JSON.stringify(report) + '<<<END_HANDOFF_REPORT>>>');
    return;
  }

  // 4. Goal Run business task execution
  record({
    kind: 'goal_task',
    hasGuard: prompt.includes('<duty_delegation_guard>'),
    guardAlreadySatisfied: prompt.includes('已由权威交接完成'),
  });

  // A side effect followed by lost receipt from the fake engine.
  if (prompt.includes('[WRITE_THEN_FAIL]')) {
    fs.appendFileSync(path.join(cwd, 'f06-write.log'), 'write\\n');
    process.exit(7);
  }

  // Scenario: pause/resume deduplication test
  if (prompt.includes('[STEP_SLOW_SYNTH]')) {
    const priorStart = fs.existsSync(TRACE_LOG) && fs.readFileSync(TRACE_LOG, 'utf8').split('\\n').filter(Boolean)
      .some((line) => { try { const item = JSON.parse(line); return item.runId === runId && item.kind === 'slow_step_wait'; } catch { return false; } });
    if (!priorStart) {
      record({ kind: 'slow_step_wait' });
      // Wait long enough for test harness to call POST /api/runs/:id/pause
      await new Promise((r) => setTimeout(r, 8000));
      reply('slow step finished without pause');
      return;
    }
    // On resume: even if A redundantly calls delegate_profile for beta, host MUST deduplicate without spawning B twice!
    let delegated = null;
    if (capToken && capUrl) {
      delegated = await callCapability('delegate_profile', {
        toProfileId: 'beta',
        title: '重复触发保护测试',
        briefing: '再次请求 beta 统计',
        artifacts: [{ path: 'metrics.txt', summary: '输入数据' }],
      });
      record({ kind: 'goal_delegate_call_on_resume', deduplicated: Boolean(delegated?.data?.deduplicated) });
    }
    fs.writeFileSync(
      path.join(cwd, 'final-report.md'),
      'FINAL_SUMMARY_AFTER_RESUME: ' + (delegated?.data?.summary || 'reused') + '\\n',
      'utf8'
    );
    reply('恢复后已复用 beta 统计结果并写入 final-report.md');
    return;
  }

  // Scenario: Goal step invokes delegate_profile to beta
  if (
    prompt.includes('[DELEGATE_BETA]') &&
    !prompt.includes('[SKIP_DELEGATE]') &&
    (prompt.includes('[STEP_DELEGATE]') || !prompt.includes('[STEP_SLOW_SYNTH]'))
  ) {
    const outOfScopeForB = prompt.includes('[BETA_OUT_OF_SCOPE]');
    const res = await callCapability('delegate_profile', {
      toProfileId: 'beta',
      title: outOfScopeForB ? '超出 B 职责的子任务' : '数值统计子任务',
      briefing: outOfScopeForB
        ? '请执行 [BETA_OUT_OF_SCOPE] 视觉排版与法务审批'
        : '请读取 metrics.txt 并计算统计汇总',
      artifacts: [{ path: 'metrics.txt', summary: '原始指标数据' }],
    });
    record({
      kind: 'goal_delegate_call',
      ok: res.ok,
      handoffId: res.data?.handoffId || null,
      handoffStatus: res.data?.status || null,
      accepted: res.data?.accepted ?? null,
      deduplicated: Boolean(res.data?.deduplicated),
    });

    // If test explicitly requests failing verifyRun even after B succeeds
    if (!prompt.includes('[OMIT_ACCEPTANCE_FILE]') && res.ok && ['in_review', 'completed'].includes(res.data?.status)) {
      let betaContent = '';
      const firstDeliv = Array.isArray(res.data?.deliverables) ? res.data.deliverables[0] : null;
      if (firstDeliv?.contentPreview) {
        betaContent = String(firstDeliv.contentPreview).trim();
      } else if (firstDeliv?.apiUrl && capUrl) {
        try {
          const origin = new URL(capUrl).origin;
          const delivRes = await fetch(origin + firstDeliv.apiUrl, { headers: { 'X-Cortex-Tool-Token': process.env.CORTEX_INTERNAL_TOOL_TOKEN || '' } });
          if (delivRes.ok) betaContent = (await delivRes.text()).trim();
        } catch {}
      }
      fs.writeFileSync(
        path.join(cwd, 'final-report.md'),
        'ALPHA_FINAL_REPORT\\n' + (betaContent || res.data?.summary || '') + '\\n',
        'utf8'
      );
    }
    reply('已完成委派调用，状态：' + (res.data?.status || 'error'));
    return;
  }

  // Scenario: A skips calling B even though delegation was required
  if (prompt.includes('[SKIP_DELEGATE]')) {
    fs.writeFileSync(path.join(cwd, 'final-report.md'), 'ALPHA_FAKED_WITHOUT_BETA\\n', 'utf8');
    reply('任务已完成，已产出 final-report.md');
    return;
  }

  // Scenario: Normal in-duty or default Goal step
  if (prompt.includes('[STEP_2]') || prompt.includes('[WRITE_IN_DUTY]')) {
    fs.writeFileSync(path.join(cwd, 'in-duty.md'), 'IN_DUTY_OK:' + profileId + '\\n', 'utf8');
  }
  reply('步骤执行完成（profile=' + profileId + '）');
});
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}

async function apiJson(baseUrl, urlPath, { method = 'GET', body = null } = {}) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-Cortex-Workbench': '1',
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

test('T003-3 pure helpers: computeRunDutyScopeFingerprint & canReuseGoalRunAdmission', () => {
  const runA = {
    profileId: 'alpha',
    mode: 'goal',
    goal: { version: 1, objective: '整理文档', expectedOutcome: 'doc.md', scope: 'docs/' },
    plan: { version: 1, tasks: [{ id: 't1', title: '步骤1', description: '写文档' }] },
  };
  const fp1 = computeRunDutyScopeFingerprint(runA);
  const fp2 = computeRunDutyScopeFingerprint(JSON.parse(JSON.stringify(runA)));
  assert.equal(fp1, fp2, 'identical scope produces identical fingerprint');

  // Changing plan task description invalidates fingerprint
  const runModifiedPlan = JSON.parse(JSON.stringify(runA));
  runModifiedPlan.plan.tasks[0].description = '顺便计算财务报表';
  assert.notEqual(computeRunDutyScopeFingerprint(runModifiedPlan), fp1, 'plan scope change invalidates fingerprint');

  // Changing profileId invalidates fingerprint
  const runOtherProfile = { ...runA, profileId: 'beta' };
  assert.notEqual(computeRunDutyScopeFingerprint(runOtherProfile), fp1, 'profile change invalidates fingerprint');

  // Reuse checks settingsRevision, scopeFingerprint, and live authorizedHandoffTargets
  const stored = {
    dutyEnforcementEnabled: true,
    decision: 'execute',
    profileId: 'alpha',
    settingsRevision: 'rev-1',
    scopeFingerprint: fp1,
    delegationExpected: true,
    suggestedHandoffTargets: ['beta'],
  };
  assert.equal(
    canReuseGoalRunAdmission(stored, {
      profileId: 'alpha',
      settingsRevision: 'rev-1',
      scopeFingerprint: fp1,
      authorizedHandoffTargets: ['beta'],
    }),
    true
  );
  assert.equal(
    canReuseGoalRunAdmission(stored, {
      profileId: 'alpha',
      settingsRevision: 'rev-2',
      scopeFingerprint: fp1,
      authorizedHandoffTargets: ['beta'],
    }),
    false,
    'duty settings revision change invalidates cache'
  );
  assert.equal(
    canReuseGoalRunAdmission(stored, {
      profileId: 'alpha',
      settingsRevision: 'rev-1',
      scopeFingerprint: fp1,
      authorizedHandoffTargets: [],
    }),
    false,
    'revoking target authorization invalidates cached delegation admission'
  );
});

test('T003-3 Goal Run E2E: duty admission, delegation closure, isolation, resume & plan guard', { timeout: 90000 }, async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-t003-3-'));
  const traceLogPath = path.join(tmpHome, 'trace.jsonl');
  const fakeEnginePath = createFakeEngineScript(tmpHome, traceLogPath);
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  registerTestCore(baseUrl, tmpHome);

  // Seed default workspace & minimal auth/models so Core boots cleanly
  const defaultWorkspace = path.join(tmpHome, 'default-workspace');
  fs.mkdirSync(defaultWorkspace, { recursive: true });
  const agentDir = path.join(tmpHome, '.cortex', 'agent');
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(
    path.join(agentDir, 'models.json'),
    JSON.stringify({ providers: { fake: { baseUrl: 'http://127.0.0.1:9', models: [{ id: 'fake-model' }] } } }),
    'utf8'
  );
  fs.writeFileSync(path.join(agentDir, 'auth.json'), JSON.stringify({ fake: { key: 'test-key' } }), 'utf8');

  const core = spawn(process.execPath, [CORE_PATH], {
    cwd: defaultWorkspace,
    env: {
      ...process.env,
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      PORT: String(port),
      CORTEX_PORT: String(port),
      CORTEX_WORKSPACE: defaultWorkspace,
      CORTEX_ENGINE_ENTRY: fakeEnginePath,
      CORTEX_KANBAN_AUTOSTART: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let coreStderr = '';
  core.stderr.on('data', (chunk) => {
    coreStderr = `${coreStderr}${chunk.toString()}`.slice(-4000);
  });

  let ws = null;
  try {
    await waitForHealth(baseUrl);

    // Create temp Profiles: alpha (duty-enforced), beta (duty-enforced, authorizes alpha), gamma (UI distraction)
    for (const id of ['alpha', 'beta', 'gamma']) {
      const created = await apiJson(baseUrl, '/api/profiles', {
        method: 'POST',
        body: { id, name: `Temp ${id}` },
      });
      assert.equal(created.ok, true, `create profile ${id}: ${created.text}`);
    }

    // Configure alpha duty boundary
    const alphaWs = path.join(tmpHome, '.cortex', 'profiles', 'alpha', 'workspace');
    fs.mkdirSync(alphaWs, { recursive: true });
    fs.writeFileSync(path.join(alphaWs, 'metrics.txt'), '10,12,20\n', 'utf8');

    const alphaCfg = await apiJson(baseUrl, '/api/profiles/config?profile=alpha');
    assert.equal(alphaCfg.ok, true, alphaCfg.text);
    const alphaBoundaryRes = await apiJson(baseUrl, '/api/profiles/config?profile=alpha', {
      method: 'PATCH',
      body: {
        instructions: alphaCfg.json.instructions || '',
        revision: alphaCfg.json.revision || '',
        boundary: {
          specialty: '文档整理与结论整合',
          dutyEnforcementEnabled: true,
          primaryDuties: ['整理结构化文档', '整合已授权协作者返回的结论'],
          allowedAdjacentDuties: ['准备交接输入资料'],
          mustHandoffScopes: ['数值统计计算'],
          permissionLevel: 'workspace_write',
          handoffTargets: ['beta'],
        },
      },
    });
    assert.equal(alphaBoundaryRes.ok, true, alphaBoundaryRes.text);

    // Configure beta duty boundary & inbound workflow access from alpha
    const betaCfg = await apiJson(baseUrl, '/api/profiles/config?profile=beta');
    assert.equal(betaCfg.ok, true, betaCfg.text);
    const betaBoundaryRes = await apiJson(baseUrl, '/api/profiles/config?profile=beta', {
      method: 'PATCH',
      body: {
        instructions: betaCfg.json.instructions || '',
        revision: betaCfg.json.revision || '',
        boundary: {
          specialty: '数值统计与指标计算',
          dutyEnforcementEnabled: true,
          primaryDuties: ['数值统计与指标计算'],
          allowedAdjacentDuties: [],
          mustHandoffScopes: ['视觉排版与法务审批'],
          permissionLevel: 'workspace_write',
          handoffTargets: [],
        },
      },
    });
    assert.equal(betaBoundaryRes.ok, true, betaBoundaryRes.text);

    const grantRes = await apiJson(baseUrl, '/api/workbench/capabilities/workflow-access?profile=beta', {
      method: 'PATCH',
      body: { inboundProfileIds: ['alpha'] },
    });
    assert.equal(grantRes.ok, true, grantRes.text);

    // -----------------------------------------------------------------------
    // Case 4 (pre-setup): Switch active UI WS Profile to `gamma`!
    // Must NEVER change any Goal Run's execution Profile.
    // -----------------------------------------------------------------------
    ws = new WebSocket(`ws://127.0.0.1:${port}`, testCoreWsOptions(`ws://127.0.0.1:${port}`));
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    ws.send(JSON.stringify({ type: 'switch_profile', profile: 'gamma' }));
    await new Promise((r) => setTimeout(r, 250));

    // -----------------------------------------------------------------------
    // Case 1A: In-duty 2-step Goal on `alpha` executes, reuses admission on
    // Step 2 (classifier called ONCE), ignores UI Profile `gamma`, passes verifyRun.
    // -----------------------------------------------------------------------
    const traceStart1A = readTraceEntries(traceLogPath).length;
    const create1A = await apiJson(baseUrl, '/api/runs?profile=alpha', {
      method: 'POST',
      body: {
        mode: 'goal',
        prompt: '[TWO_STEP] 整理项目说明文档并写入 in-duty.md',
        workspacePath: alphaWs,
        successCriteria: [
          { id: 'c1', description: 'in-duty.md 已生成', type: 'file_exists', path: 'in-duty.md' },
          { id: 'c2', description: '由 alpha 生成', type: 'file_contains', path: 'in-duty.md', contains: 'IN_DUTY_OK:alpha' },
        ],
      },
    });
    assert.equal(create1A.ok, true, create1A.text);
    const run1AId = create1A.json.run.id;
    const planned1A = await waitForRunStatus(baseUrl, run1AId, 'alpha', 'pending_approval');

    const approve1A = await apiJson(baseUrl, `/api/runs/${run1AId}/approve?profile=alpha`, {
      method: 'POST',
      body: { planVersion: planned1A.plan.version, permissionMode: 'full' },
    });
    assert.equal(approve1A.ok, true, approve1A.text);

    const done1A = await waitForRunStatus(baseUrl, run1AId, 'alpha', ['completed', 'blocked', 'failed']);
    assert.equal(
      done1A.status,
      'completed',
      `1A expected completed, got ${done1A.status} (${done1A.stopReason?.code}: ${done1A.error}; verification=${JSON.stringify(done1A.verification?.checks)}; tasks=${JSON.stringify(done1A.plan?.tasks?.map((t) => ({ id: t.id, title: t.title, status: t.status, error: t.error })))})`
    );
    assert.equal(done1A.dutyAdmission?.decision, 'execute');
    assert.equal(done1A.dutyAdmission?.reused, true, 'Step 2 should reuse Step 1 cached duty admission');

    const trace1A = readTraceEntries(traceLogPath).slice(traceStart1A);
    const classifiers1A = trace1A.filter((e) => e.kind === 'classifier');
    const goalTasks1A = trace1A.filter((e) => e.kind === 'goal_task');
    assert.equal(classifiers1A.length, 1, 'classifier runs once for unchanged 2-step scope');
    assert.equal(goalTasks1A.length, 2, 'both in-duty steps executed');
    assert.ok(goalTasks1A.every((e) => e.profileId === 'alpha'), 'every step ran under persisted alpha Profile, NOT gamma UI Profile');

    // -----------------------------------------------------------------------
    // Case 1B: Out-of-scope Goal on `alpha` is blocked BEFORE business execution.
    // -----------------------------------------------------------------------
    const traceStart1B = readTraceEntries(traceLogPath).length;
    const create1B = await apiJson(baseUrl, '/api/runs?profile=alpha', {
      method: 'POST',
      body: {
        mode: 'goal',
        prompt: '[OUT_OF_SCOPE] 请 alpha 自己直接计算数值统计',
        workspacePath: alphaWs,
        successCriteria: [{ id: 'c1', description: 'deliverable', type: 'deliverable_ready' }],
      },
    });
    assert.equal(create1B.ok, true, create1B.text);
    const run1BId = create1B.json.run.id;
    const planned1B = await waitForRunStatus(baseUrl, run1BId, 'alpha', 'pending_approval');

    await apiJson(baseUrl, `/api/runs/${run1BId}/approve?profile=alpha`, {
      method: 'POST',
      body: { planVersion: planned1B.plan.version, permissionMode: 'full' },
    });
    const done1B = await waitForRunStatus(baseUrl, run1BId, 'alpha', ['blocked', 'completed', 'failed']);
    assert.equal(done1B.status, 'blocked');
    assert.equal(done1B.stopReason?.code, 'duty_handoff_required');
    const trace1B = readTraceEntries(traceLogPath).slice(traceStart1B);
    assert.equal(trace1B.filter((e) => e.kind === 'goal_task').length, 0, 'zero business tasks dispatched when duty admission blocks');

    // -----------------------------------------------------------------------
    // Case 2A: Valid delegated Goal Run (A -> B in B's isolated env -> A -> verifyRun PASS).
    // Verify B's handoff remains `in_review` (`accepted: false`) without manual approval.
    // -----------------------------------------------------------------------
    try { fs.unlinkSync(path.join(alphaWs, 'final-report.md')); } catch {}
    const traceStart2A = readTraceEntries(traceLogPath).length;
    const create2A = await apiJson(baseUrl, '/api/runs?profile=alpha', {
      method: 'POST',
      body: {
        mode: 'goal',
        sessionId: 'pr3c2-original-session',
        prompt: '[DELEGATE_BETA] 将 metrics.txt 统计计算委派给 beta，拿到结果后整合写入 final-report.md',
        workspacePath: alphaWs,
        successCriteria: [
          { id: 'c1', description: 'final-report.md 存在', type: 'file_exists', path: 'final-report.md' },
          { id: 'c2', description: '包含 beta 真实计算结果', type: 'file_contains', path: 'final-report.md', contains: 'BETA_COMPUTED_SUM=42' },
        ],
      },
    });
    assert.equal(create2A.ok, true, create2A.text);
    const run2AId = create2A.json.run.id;
    const planned2A = await waitForRunStatus(baseUrl, run2AId, 'alpha', 'pending_approval');
    await apiJson(baseUrl, `/api/runs/${run2AId}/approve?profile=alpha`, {
      method: 'POST',
      body: { planVersion: planned2A.plan.version, permissionMode: 'full' },
    });
    const done2A = await waitForRunStatus(baseUrl, run2AId, 'alpha', ['completed', 'blocked', 'failed']);
    assert.equal(done2A.status, 'completed', `2A expected completed, got ${done2A.status} (${done2A.stopReason?.code}: ${done2A.error})`);
    assert.equal(done2A.delegationObligation?.status, 'satisfied');
    assert.equal(done2A.delegationObligation?.satisfiedBy?.toProfileId, 'beta');
    assert.equal(done2A.delegationObligation?.satisfiedBy?.handoffStatus, 'in_review');
    assert.equal(done2A.delegationObligation?.satisfiedBy?.accepted, false, 'execution completion must NOT be conflated with manual review acceptance');

    const trace2A = readTraceEntries(traceLogPath).slice(traceStart2A);
    const workerB2A = trace2A.filter((e) => e.kind === 'handoff_worker_b');
    assert.equal(workerB2A.length, 1, 'beta executed once in its own environment');
    assert.equal(workerB2A[0].profileId, 'beta');
    assert.ok(workerB2A[0].stateDir.includes('/profiles/beta/'), 'beta used its own stateDir');
    assert.ok(workerB2A[0].cwd.includes('/profiles/beta/'), 'beta ran in its own workspace');

    // Verify mailbox record is authoritative and still in_review with review=null
    const handoffId2A = done2A.delegationObligation.satisfiedBy.handoffId;
    const handoffCheck2A = await apiJson(baseUrl, `/api/handoffs?profile=alpha`);
    const storedHandoff2A = (handoffCheck2A.json.handoffs || []).find((h) => h.id === handoffId2A);
    assert.ok(storedHandoff2A, 'handoff persisted in mailbox');
    assert.equal(storedHandoff2A.status, 'in_review');
    assert.equal(storedHandoff2A.review, null);
    assert.equal(storedHandoff2A.sourceRunId, run2AId);
    assert.equal(storedHandoff2A.sourceSessionId, 'pr3c2-original-session');
    assert.deepEqual(storedHandoff2A.runProvenance, { version: 1, handoffId: handoffId2A, runId: run2AId, profileId: 'alpha', sessionId: 'pr3c2-original-session' });
    assert.equal(handoffHasRunProvenance(storedHandoff2A, done2A), true);
    assert.equal(handoffHasRunProvenance({ ...storedHandoff2A, id: 'other-handoff' }, done2A), false);
    assert.equal(handoffHasRunProvenance({ ...storedHandoff2A, sourceSessionId: 'other-session' }, done2A), false);
    assert.equal(handoffHasRunProvenance(storedHandoff2A, { ...done2A, profileId: 'beta' }), false);
    assert.equal(handoffHasCurrentRunEvidence(storedHandoff2A, done2A), true);
    assert.equal(handoffHasCurrentRunEvidence({ ...storedHandoff2A, attemptId: 'new-attempt' }, done2A), false);
    assert.equal(handoffHasCurrentRunEvidence({ ...storedHandoff2A, review: { verdict: 'PASS', attemptId: 'old-attempt' } }, done2A), false);
    const sourceView = await apiJson(baseUrl, '/api/tasks/unified?profile=alpha');
    assert.equal(sourceView.ok, true, sourceView.text);
    const sourceRecord = sourceView.json.records.find((item) => item.rawId === handoffId2A);
    assert.equal(sourceRecord.evidenceRefs.assignment.sourceRunRelation, 'verified');
    assert.equal(sourceRecord.verifiedLinks[0].targetRecordKey, `run:alpha:${encodeURIComponent(run2AId)}`);
    assert.ok(sourceView.json.records.find((item) => item.rawId === run2AId).verifiedLinks.some((link) => link.targetRecordKey === sourceRecord.recordKey));
    const receiverView = await apiJson(baseUrl, '/api/tasks/unified?profile=beta');
    assert.equal(receiverView.ok, true, receiverView.text);
    assert.equal(receiverView.json.records.find((item) => item.rawId === handoffId2A).verifiedLinks.length, 0);
    assert.equal(JSON.stringify(receiverView.json.records.find((item) => item.rawId === handoffId2A)).includes(run2AId), false);
    const manual = await apiJson(baseUrl, '/api/handoffs?profile=alpha', {
      method: 'POST',
      body: { toProfileId: 'beta', title: storedHandoff2A.title, briefing: '独立手工交接', sourceSessionId: 'pr3c2-original-session', sourceRunId: run2AId },
    });
    assert.equal(manual.ok, true, manual.text);
    assert.equal(manual.json.handoff.runProvenance, undefined);
    const manualView = await apiJson(baseUrl, '/api/tasks/unified?profile=alpha');
    const manualRecord = manualView.json.records.find((item) => item.rawId === manual.json.handoff.id);
    assert.equal(manualRecord.evidenceRefs.assignment.sourceRunRelation, 'unverified');
    assert.equal(manualRecord.verifiedLinks.length, 0);

    // -----------------------------------------------------------------------
    // Case 2B: Valid B result only satisfies delegation; Goal STILL fails verifyRun
    // when overall acceptance criteria fail!
    // -----------------------------------------------------------------------
    try { fs.unlinkSync(path.join(alphaWs, 'final-report.md')); } catch {}
    const create2B = await apiJson(baseUrl, '/api/runs?profile=alpha', {
      method: 'POST',
      body: {
        mode: 'goal',
        prompt: '[DELEGATE_BETA] [OMIT_ACCEPTANCE_FILE] 委派给 beta 但不写最终交付文件',
        workspacePath: alphaWs,
        successCriteria: [
          { id: 'c1', description: '必须产出 final-report.md', type: 'file_exists', path: 'final-report.md' },
        ],
      },
    });
    const run2BId = create2B.json.run.id;
    const planned2B = await waitForRunStatus(baseUrl, run2BId, 'alpha', 'pending_approval');
    await apiJson(baseUrl, `/api/runs/${run2BId}/approve?profile=alpha`, {
      method: 'POST',
      body: { planVersion: planned2B.plan.version, permissionMode: 'full' },
    });
    const done2B = await waitForRunStatus(baseUrl, run2BId, 'alpha', ['blocked', 'completed', 'failed']);
    assert.equal(done2B.status, 'blocked', 'B success cannot override failed verifyRun');
    assert.equal(done2B.delegationObligation?.status, 'satisfied');
    assert.equal(done2B.stopReason?.code, 'acceptance_failed');

    // -----------------------------------------------------------------------
    // Case 3A & 3C: A skips B (even though valid older handoff 2A exists in mailbox,
    // and A fakes final-report.md itself) -> MUST block with `delegation_unmet`!
    // -----------------------------------------------------------------------
    try { fs.unlinkSync(path.join(alphaWs, 'final-report.md')); } catch {}
    const create3A = await apiJson(baseUrl, '/api/runs?profile=alpha', {
      method: 'POST',
      body: {
        mode: 'goal',
        prompt: '[DELEGATE_BETA] [SKIP_DELEGATE] 需要委派 beta 但 A 跳过委派并尝试自报完成',
        workspacePath: alphaWs,
        successCriteria: [
          { id: 'c1', description: 'final-report.md 存在', type: 'file_exists', path: 'final-report.md' },
        ],
      },
    });
    const run3AId = create3A.json.run.id;
    const planned3A = await waitForRunStatus(baseUrl, run3AId, 'alpha', 'pending_approval');
    await apiJson(baseUrl, `/api/runs/${run3AId}/approve?profile=alpha`, {
      method: 'POST',
      body: { planVersion: planned3A.plan.version, permissionMode: 'full' },
    });
    const done3A = await waitForRunStatus(baseUrl, run3AId, 'alpha', ['blocked', 'completed', 'failed']);
    assert.equal(done3A.status, 'blocked', 'skipping B or relying on old handoff from Run 2A MUST block');
    assert.equal(done3A.stopReason?.code, 'delegation_unmet');
    assert.equal(done3A.delegationObligation?.status, 'pending');

    // -----------------------------------------------------------------------
    // Case 3B: B rejects subtask (`DUTY_OUT_OF_SCOPE`) -> Goal MUST block immediately!
    // -----------------------------------------------------------------------
    const create3B = await apiJson(baseUrl, '/api/runs?profile=alpha', {
      method: 'POST',
      body: {
        mode: 'goal',
        prompt: '[DELEGATE_BETA] [BETA_OUT_OF_SCOPE] 委派给 beta 但子任务超出 beta 自身职责',
        workspacePath: alphaWs,
        successCriteria: [{ id: 'c1', description: 'done', type: 'deliverable_ready' }],
      },
    });
    const run3BId = create3B.json.run.id;
    const planned3B = await waitForRunStatus(baseUrl, run3BId, 'alpha', 'pending_approval');
    await apiJson(baseUrl, `/api/runs/${run3BId}/approve?profile=alpha`, {
      method: 'POST',
      body: { planVersion: planned3B.plan.version, permissionMode: 'full' },
    });
    const done3B = await waitForRunStatus(baseUrl, run3BId, 'alpha', ['blocked', 'completed', 'failed']);
    assert.equal(done3B.status, 'blocked', 'B DUTY_OUT_OF_SCOPE rejection MUST block Goal');
    assert.equal(done3B.stopReason?.code, 'delegation_failed');
    assert.equal(done3B.stopReason?.details?.failureCode, 'DUTY_OUT_OF_SCOPE');

    // -----------------------------------------------------------------------
    // Case 5A: Pause + Resume does NOT drop delegation obligation and does NOT
    // double-dispatch B when B already settled for this Run!
    // -----------------------------------------------------------------------
    try { fs.unlinkSync(path.join(alphaWs, 'final-report.md')); } catch {}
    const traceStart5A = readTraceEntries(traceLogPath).length;
    const create5A = await apiJson(baseUrl, '/api/runs?profile=alpha', {
      method: 'POST',
      body: {
        mode: 'goal',
        prompt: '[PAUSE_RESUME_DEDUPE] [DELEGATE_BETA] 步骤1委派 beta，步骤2暂停后恢复整合',
        workspacePath: alphaWs,
        successCriteria: [
          { id: 'c1', description: 'final-report.md 存在', type: 'file_exists', path: 'final-report.md' },
          { id: 'c2', description: '恢复后内容完整', type: 'file_contains', path: 'final-report.md', contains: 'FINAL_SUMMARY_AFTER_RESUME' },
        ],
      },
    });
    const run5AId = create5A.json.run.id;
    const planned5A = await waitForRunStatus(baseUrl, run5AId, 'alpha', 'pending_approval');
    await apiJson(baseUrl, `/api/runs/${run5AId}/approve?profile=alpha`, {
      method: 'POST',
      body: { planVersion: planned5A.plan.version, permissionMode: 'full' },
    });
    // The trace is a test control channel, outside the business workspace.
    const markerDeadline = Date.now() + 12000;
    while (!readTraceEntries(traceLogPath).some((entry) => entry.runId === run5AId && entry.kind === 'slow_step_wait') && Date.now() < markerDeadline) {
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(readTraceEntries(traceLogPath).some((entry) => entry.runId === run5AId && entry.kind === 'slow_step_wait'), 'Step 2 entered slow pause window');
    const pause5A = await apiJson(baseUrl, `/api/runs/${run5AId}/pause?profile=alpha`, { method: 'POST', body: {} });
    assert.equal(pause5A.ok, true, pause5A.text);
    await waitForRunStatus(baseUrl, run5AId, 'alpha', 'paused');
    const blockedResume5A = await apiJson(baseUrl, `/api/runs/${run5AId}/resume?profile=alpha`, { method: 'POST', body: {} });
    assert.equal(blockedResume5A.status, 409, blockedResume5A.text);
    const paused5A = (await apiJson(baseUrl, `/api/runs/${run5AId}?profile=alpha`)).json.run;
    const uncertainTask5A = paused5A.plan.tasks.find((task) => task.action?.effect === 'unknown');
    assert.ok(uncertainTask5A);
    assert.match(fs.readFileSync(path.join(alphaWs, 'final-report.md'), 'utf8'), /^ALPHA_FINAL_REPORT/, 'operator verified the file still has step 1 content');
    assert.doesNotMatch(fs.readFileSync(path.join(alphaWs, 'final-report.md'), 'utf8'), /FINAL_SUMMARY_AFTER_RESUME/, 'step 2 did not write its intended result');
    const reviewBody5A = { sessionId: paused5A.sessionId || '', taskId: uncertainTask5A.id,
      actionId: uncertainTask5A.action.id, attempt: uncertainTask5A.action.attempt,
      planVersion: paused5A.plan.version, goalVersion: paused5A.goal.version || 1, resolution: 'not_applied' };
    assert.equal((await apiJson(baseUrl, `/api/runs/${run5AId}/effects/review?profile=gamma`, { method: 'POST', body: reviewBody5A })).status, 404);
    assert.equal((await apiJson(baseUrl, `/api/runs/${run5AId}/effects/review?profile=alpha`, { method: 'POST', body: { ...reviewBody5A, sessionId: 'wrong' } })).status, 409);
    const review5A = await apiJson(baseUrl, `/api/runs/${run5AId}/effects/review?profile=alpha`, {
      method: 'POST', body: { sessionId: paused5A.sessionId || '', taskId: uncertainTask5A.id,
        actionId: uncertainTask5A.action.id, attempt: uncertainTask5A.action.attempt,
        planVersion: paused5A.plan.version, goalVersion: paused5A.goal.version || 1, resolution: 'not_applied' },
    });
    assert.equal(review5A.ok, true, review5A.text);
    const resume5A = await apiJson(baseUrl, `/api/runs/${run5AId}/resume?profile=alpha`, { method: 'POST', body: {} });
    assert.equal(resume5A.ok, true, resume5A.text);
    const done5A = await waitForRunStatus(baseUrl, run5AId, 'alpha', ['completed', 'blocked', 'failed']);
    assert.equal(done5A.status, 'completed', `5A expected completed after resume, got ${done5A.status} (${done5A.stopReason?.code}: ${done5A.error})`);

    const trace5A = readTraceEntries(traceLogPath).slice(traceStart5A);
    const workerB5A = trace5A.filter((e) => e.kind === 'handoff_worker_b');
    assert.equal(workerB5A.length, 1, 'beta MUST NOT be double-dispatched across pause/resume');
    const dedupedCall = trace5A.find((e) => e.kind === 'goal_delegate_call_on_resume');
    assert.equal(dedupedCall?.deduplicated, true, 'redundant delegate_profile call on resume deduplicated against mailbox');

    // Core HTTP: a real fixture process writes once and exits without a receipt.
    const failedCreate = await apiJson(baseUrl, '/api/runs?profile=default', {
      method: 'POST', body: { mode: 'goal', prompt: '[WRITE_THEN_FAIL]', workspacePath: defaultWorkspace,
        successCriteria: [{ id: 'c1', description: 'output', type: 'file_exists', path: 'f06-write.log' }] },
    });
    assert.equal(failedCreate.ok, true, failedCreate.text);
    const failedId = failedCreate.json.run.id;
    const failedPlan = await waitForRunStatus(baseUrl, failedId, 'default', 'pending_approval');
    const failedApprove = await apiJson(baseUrl, `/api/runs/${failedId}/approve?profile=default`, {
      method: 'POST', body: { planVersion: failedPlan.plan.version, permissionMode: 'full' },
    });
    assert.equal(failedApprove.ok, true, failedApprove.text);
    const failedRun = await waitForRunStatus(baseUrl, failedId, 'default', 'blocked');
    assert.equal(failedRun.stopReason.code, 'effect_unknown');
    assert.equal(fs.readFileSync(path.join(defaultWorkspace, 'f06-write.log'), 'utf8'), 'write\n');
    assert.equal((await apiJson(baseUrl, `/api/runs/${failedId}/resume?profile=default`, { method: 'POST', body: {} })).status, 409);
    assert.equal(fs.readFileSync(path.join(defaultWorkspace, 'f06-write.log'), 'utf8'), 'write\n');

    // -----------------------------------------------------------------------
    // Case 5B: Revoking target authorization before resume invalidates cached
    // admission and blocks Run instead of reusing revoked permission!
    // -----------------------------------------------------------------------
    const create5B = await apiJson(baseUrl, '/api/runs?profile=alpha', {
      method: 'POST',
      body: {
        mode: 'goal',
        prompt: '[DELEGATE_BETA] [SKIP_DELEGATE] 暂停后撤销 beta 授权再恢复',
        workspacePath: alphaWs,
        successCriteria: [{ id: 'c1', description: 'done', type: 'deliverable_ready' }],
      },
    });
    const run5BId = create5B.json.run.id;
    const planned5B = await waitForRunStatus(baseUrl, run5BId, 'alpha', 'pending_approval');
    await apiJson(baseUrl, `/api/runs/${run5BId}/approve?profile=alpha`, {
      method: 'POST',
      body: { planVersion: planned5B.plan.version, permissionMode: 'full' },
    });
    const blocked5B = await waitForRunStatus(baseUrl, run5BId, 'alpha', 'blocked');
    assert.equal(blocked5B.stopReason?.code, 'delegation_unmet');

    // Revoke beta's inbound grant for alpha
    const revokeRes = await apiJson(baseUrl, '/api/workbench/capabilities/workflow-access?profile=beta', {
      method: 'PATCH',
      body: { inboundProfileIds: [] },
    });
    assert.equal(revokeRes.ok, true, revokeRes.text);

    // Edit plan to reset task to pending & re-approve, then resume/execute -> MUST block with duty_handoff_required!
    const editPlan5B = await apiJson(baseUrl, `/api/runs/${run5BId}/plan?profile=alpha`, {
      method: 'PATCH',
      body: {
        tasks: [{ id: 't-reset', title: '重新尝试委派 beta', description: '[DELEGATE_BETA] 委派给 beta', dependsOn: [] }],
      },
    });
    assert.equal(editPlan5B.ok, true, editPlan5B.text);
    await apiJson(baseUrl, `/api/runs/${run5BId}/approve?profile=alpha`, {
      method: 'POST',
      body: { planVersion: editPlan5B.json.run.plan.version, permissionMode: 'full' },
    });
    const afterRevoke5B = await waitForRunStatus(baseUrl, run5BId, 'alpha', ['blocked', 'completed', 'failed']);
    assert.equal(afterRevoke5B.status, 'blocked');
    assert.equal(afterRevoke5B.stopReason?.code, 'duty_handoff_required', 'revoked beta grant MUST block execution');

    // -----------------------------------------------------------------------
    // Case 6A: General `default` Profile stays compatible (dutyEnforcementEnabled=false,
    // no classifier call, executes and completes normally).
    // -----------------------------------------------------------------------
    const traceStart6A = readTraceEntries(traceLogPath).length;
    const create6A = await apiJson(baseUrl, '/api/runs?profile=default', {
      method: 'POST',
      body: {
        mode: 'goal',
        prompt: '[OUT_OF_SCOPE] [WRITE_IN_DUTY] default 通用主 Agent 保持兼容执行',
        workspacePath: defaultWorkspace,
        successCriteria: [
          { id: 'c1', description: 'in-duty.md 存在', type: 'file_exists', path: 'in-duty.md' },
          { id: 'c2', description: '由 default 执行', type: 'file_contains', path: 'in-duty.md', contains: 'IN_DUTY_OK:default' },
        ],
      },
    });
    assert.equal(create6A.ok, true, create6A.text);
    const run6AId = create6A.json.run.id;
    const planned6A = await waitForRunStatus(baseUrl, run6AId, 'default', 'pending_approval');
    await apiJson(baseUrl, `/api/runs/${run6AId}/approve?profile=default`, {
      method: 'POST',
      body: { planVersion: planned6A.plan.version, permissionMode: 'full' },
    });
    const done6A = await waitForRunStatus(baseUrl, run6AId, 'default', ['completed', 'blocked', 'failed']);
    assert.equal(done6A.status, 'completed');
    assert.equal(done6A.dutyAdmission?.decision, 'unconstrained');
    const trace6A = readTraceEntries(traceLogPath).slice(traceStart6A);
    assert.equal(trace6A.filter((e) => e.kind === 'classifier').length, 0, 'unconfigured default profile skips classifier');

    // -----------------------------------------------------------------------
    // Case 6B: Plan read-only stage (`mode: 'plan'`) NEVER triggers business
    // execution or capability lease, and stops at `pending_approval`.
    // -----------------------------------------------------------------------
    const traceStart6B = readTraceEntries(traceLogPath).length;
    const create6B = await apiJson(baseUrl, '/api/runs?profile=alpha', {
      method: 'POST',
      body: {
        mode: 'plan',
        sessionId: 'plan-ro-session',
        prompt: '规划一个包含统计分析的方案',
        workspacePath: alphaWs,
      },
    });
    assert.equal(create6B.ok, true, create6B.text);
    const run6BId = create6B.json.run.id;
    const planned6B = await waitForRunStatus(baseUrl, run6BId, 'alpha', 'pending_approval');
    assert.equal(planned6B.status, 'pending_approval');
    const trace6B = readTraceEntries(traceLogPath).slice(traceStart6B);
    const planners6B = trace6B.filter((e) => e.kind === 'planner');
    assert.equal(planners6B.length, 1);
    assert.equal(planners6B[0].hasPlanModeFile, true, 'Plan stage sets read-only plan mode flag');
    assert.equal(planners6B[0].hasCapToken, false, 'Plan stage has no capability lease');
    assert.equal(trace6B.filter((e) => e.kind === 'goal_task').length, 0, 'Plan stage never dispatches business tasks');

    // -----------------------------------------------------------------------
    // Case 4B: Deleted/unknown Profile fail-closed check (never falls back to default).
    // -----------------------------------------------------------------------
    const ghostRes = await apiJson(baseUrl, '/api/runs?profile=nonexistent-ghost', {
      method: 'POST',
      body: { mode: 'goal', prompt: 'ghost test' },
    });
    assert.equal(ghostRes.ok, false, 'unknown profile must be rejected, never silently fallback to default');
    assert.ok([400, 404, 410].includes(ghostRes.status), `expected 4xx for ghost profile, got ${ghostRes.status}`);
  } finally {
    try { ws?.close(); } catch {}
    core.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    try { core.kill('SIGKILL'); } catch {}
    fs.rmSync(tmpHome, { recursive: true, force: true });
    if (coreStderr && process.env.DEBUG_TEST_CORE) {
      console.error(coreStderr);
    }
  }
});
