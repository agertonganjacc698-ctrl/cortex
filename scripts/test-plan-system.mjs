import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  PLAN_STATES,
  canTransitionPlanState,
  createRunRecord,
  createRunStore,
  mergePlanTasks,
  appendPlanVersion,
  normalizePlanUnderstanding,
  normalizePlanInvestigation,
  normalizePlanDesign,
  normalizePlanRisks,
  validatePlanDependencies,
  validateApprovalInput,
  buildPlanHandoffPackage,
  recoverInterruptedRuns,
} from '../server/run-store.mjs';
import { createRunExecutor, buildTaskPrompt } from '../server/run-executor.mjs';
import {
  verifyRun,
  criteriaFingerprint,
  canonicalWorkspacePath,
} from '../server/run-verifier.mjs';

const CORE_SRC = fs.readFileSync(
  path.resolve(import.meta.dirname, '..', 'server', 'cortex-core.mjs'),
  'utf8'
);

function loadApprovalExtensionFromCore() {
  const startMarker = 'const APPROVAL_EXT_SOURCE = `';
  const start = CORE_SRC.indexOf(startMarker);
  assert.ok(start > 0);
  const bodyStart = start + startMarker.length;
  const end = CORE_SRC.indexOf('`;\n\nfunction ensureApprovalExtension', bodyStart);
  assert.ok(end > bodyStart);
  const raw = CORE_SRC.slice(bodyStart, end).replace(/\\\\/g, '\\');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-plan-sys-ext-'));
  const extPath = path.join(tmpDir, 'cortex-approval.mjs');
  fs.writeFileSync(extPath, raw, 'utf8');
  return { tmpDir, extPath };
}

test('Cases 1, 2, 3 & 4: Plan lifecycle investigates first, structures facts vs inferences vs assumptions, and clarifies when needed', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-plan-s14-'));
  try {
    const store = createRunStore(tmpDir);
    const run = createRunRecord({
      mode: 'plan',
      prompt: '在现有项目中新增视频分析模块',
      sessionId: 'sess-plan-sys',
      profileId: 'default',
      workspacePath: tmpDir,
    });
    store.createRun(run);

    // Case 1: Starts at DRAFT and must transition legally DRAFT -> INVESTIGATING -> CLARIFYING/REVIEWING
    assert.equal(run.planState, PLAN_STATES.DRAFT);
    assert.equal(canTransitionPlanState(PLAN_STATES.DRAFT, PLAN_STATES.INVESTIGATING), true);
    assert.equal(
      canTransitionPlanState(PLAN_STATES.INVESTIGATING, PLAN_STATES.HANDED_OFF),
      false,
      'investigation must never jump directly to execution handoff'
    );
    assert.equal(
      canTransitionPlanState(PLAN_STATES.DRAFT, PLAN_STATES.APPROVED),
      false,
      'cannot approve before review'
    );

    // Case 2 & 3: Structured understanding, investigation (facts vs inferences vs assumptions), design, risks, phased tasks
    const understanding = normalizePlanUnderstanding({
      problem: '项目缺少视频帧提取与结构化分析接口',
      expectedResult: '上传视频后输出带时间轴摘要的 JSON 分析报告',
      modules: ['server/video-analyzer.mjs', 'src/components/VideoPanel.tsx'],
      knownConditions: ['Node 26 后端服务运行在 8765 端口'],
      constraints: ['不修改现有聊天主流程'],
      ambiguities: ['视频单文件体积上限未指定'],
      conflicts: [],
    });
    const investigation = normalizePlanInvestigation({
      checkedModules: ['server/cortex-core.mjs', 'src/components/chat/'],
      confirmedFacts: ['server/cortex-core.mjs 使用原生 http 路由分发'],
      inferredConclusions: ['可在 server/ 下独立新增 video-analyzer 模块并复用现有上传机制'],
      unverifiedAssumptions: ['宿主机已安装 ffmpeg 可执行文件'],
      needsUserDecision: ['视频分析默认使用本地抽帧还是外部多模态模型？'],
    });
    const design = normalizePlanDesign({
      approach: '后端新增只读/分析路由，前端在侧边工作台挂载分析视图',
      rationale: '最小改动复用现有 API 网关和工作台容器',
      reusedCapabilities: ['现有 HTTP 路由', '现有文件存储目录'],
      newModules: ['server/video-analyzer.mjs'],
      layerImpacts: ['后端 API', '前端工作台组件'],
    });
    const risks = normalizePlanRisks([
      { category: 'security', description: '大文件上传可能耗尽磁盘', mitigation: '增加 MIME 与大小限制' },
      { category: 'regression', description: '路由注册顺序可能影响现有路径', mitigation: '使用独立 /api/video/ 前缀' },
    ]);
    const tasks = mergePlanTasks(
      [],
      [
        {
          id: 'p1',
          phase: '阶段一：后端接口',
          title: '实现视频分析服务模块',
          description: '编写分析路由与结果结构化落盘',
          files: ['server/video-analyzer.mjs'],
          priority: 'high',
          dependsOn: [],
          expectedArtifact: 'server/video-analyzer.mjs',
          verificationMethod: '运行单元测试验证解析输出',
        },
        {
          id: 'p2',
          phase: '阶段二：前端接入',
          title: '增加视频分析结果展示',
          description: '调用新接口并渲染结果',
          files: ['src/components/VideoPanel.tsx'],
          priority: 'medium',
          dependsOn: [0],
          expectedArtifact: 'src/components/VideoPanel.tsx',
          verificationMethod: 'tsc --noEmit && vite build 通过',
        },
      ],
      run.goal.description
    );

    assert.deepEqual(investigation.confirmedFacts, ['server/cortex-core.mjs 使用原生 http 路由分发']);
    assert.deepEqual(investigation.inferredConclusions, [
      '可在 server/ 下独立新增 video-analyzer 模块并复用现有上传机制',
    ]);
    assert.deepEqual(investigation.unverifiedAssumptions, ['宿主机已安装 ffmpeg 可执行文件']);
    assert.equal(tasks[0].phase, '阶段一：后端接口');
    assert.deepEqual(tasks[0].files, ['server/video-analyzer.mjs']);
    assert.equal(tasks[1].dependsOn[0], 'p1');
    assert.equal(risks[0].category, 'security');

    // Case 4: Critical open questions transition plan into CLARIFYING
    const nextPlanState =
      investigation.needsUserDecision.length > 0
        ? PLAN_STATES.CLARIFYING
        : PLAN_STATES.REVIEWING;
    assert.equal(nextPlanState, PLAN_STATES.CLARIFYING);
    assert.equal(understanding.ambiguities.length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Cases 5, 6 & 14: Real tool execution layer blocks business writes in Plan mode, allows read-only tools, and leaves normal chat intact', async () => {
  const { tmpDir, extPath } = loadApprovalExtensionFromCore();
  const flagFile = path.join(tmpDir, 'session-plan.flag');
  const approvalFile = path.join(tmpDir, 'approval.mode');
  fs.writeFileSync(flagFile, '1', 'utf8');
  fs.writeFileSync(approvalFile, 'full', 'utf8');

  const prevEnv = {
    CORTEX_BRIDGE: process.env.CORTEX_BRIDGE,
    CORTEX_PLAN_MODE_FILE: process.env.CORTEX_PLAN_MODE_FILE,
    CORTEX_APPROVAL_MODE_FILE: process.env.CORTEX_APPROVAL_MODE_FILE,
    CORTEX_SUBAGENT: process.env.CORTEX_SUBAGENT,
    CORTEX_RUN_APPROVAL_MODE: process.env.CORTEX_RUN_APPROVAL_MODE,
    CORTEX_RUN_APPROVED: process.env.CORTEX_RUN_APPROVED,
  };

  try {
    process.env.CORTEX_BRIDGE = '1';
    process.env.CORTEX_PLAN_MODE_FILE = flagFile;
    process.env.CORTEX_APPROVAL_MODE_FILE = approvalFile;
    process.env.CORTEX_SUBAGENT = '1';
    process.env.CORTEX_RUN_APPROVAL_MODE = 'full';

    const mod = await import(`${pathToFileURL(extPath).href}?t=${Date.now()}`);
    let handler = null;
    mod.default({
      on(event, fn) {
        if (event === 'tool_call') handler = fn;
      },
    });
    assert.ok(typeof handler === 'function');
    const ctx = { hasUI: false };

    // Case 6: Read-only investigation tools are permitted
    for (const roTool of ['read', 'grep', 'find', 'ls', 'workbench_read', 'workbench_git_status']) {
      const res = await handler({ toolName: roTool }, ctx);
      assert.equal(res, undefined, `read-only tool ${roTool} must be allowed in Plan mode`);
    }

    // Case 5: Mutating, shell, git commit, MCP, subagent delegate & unknown tools are hard-blocked
    for (const mutTool of ['write', 'edit', 'bash', 'mcp_db_drop', 'delegate_task', 'git_commit']) {
      const res = await handler({ toolName: mutTool }, ctx);
      assert.equal(res?.block, true, `mutating/side-effect tool ${mutTool} must be blocked in Plan mode`);
    }

    // Case 14: Once Plan mode is inactive (flag removed), normal Agent execution works unhindered
    fs.rmSync(flagFile, { force: true });
    process.env.CORTEX_SUBAGENT = '';
    const normalWrite = await handler({ toolName: 'write' }, ctx);
    assert.equal(normalWrite, undefined, 'normal mode full access write must remain unaffected');

    // Global full and the legacy approved flag cannot authorize this task.
    delete process.env.CORTEX_RUN_APPROVAL_MODE;
    process.env.CORTEX_RUN_APPROVED = '1';
    let asked = 0;
    const denied = await handler({ toolName: 'write' }, { ui: { confirm: async () => { asked++; return false; } } });
    assert.equal(denied?.block, true);
    assert.equal(asked, 1);
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Cases 7, 8, 9, 10, 11 & 12: Plan edit syncs deps & blocks cycles, unapproved refuses execution, confirmed v2 hands off full context, cancelled cannot hand off', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-plan-s712-'));
  try {
    const canonicalWs = canonicalWorkspacePath(tmpDir);
    const projectFile = path.join(tmpDir, 'existing-code.txt');
    fs.writeFileSync(projectFile, 'original-code', 'utf8');

    const store = createRunStore(tmpDir);
    const base = createRunRecord({
      mode: 'plan',
      prompt: '新增数据导出模块',
      sessionId: 'sess-plan-handoff',
      profileId: 'default',
      workspacePath: canonicalWs,
    });

    // Seed v1 in REVIEWING (unapproved)
    const v1Tasks = mergePlanTasks(
      [],
      [
        { id: 't1', phase: '阶段一', title: '编写导出器', description: '实现导出逻辑', priority: 'high', dependsOn: [] },
        { id: 't2', phase: '阶段二', title: '编写旧测试', description: '旧测试', priority: 'low', dependsOn: ['t1'] },
      ],
      base.goal.description
    );
    const v1Plan = {
      id: `plan-${base.id}`,
      version: 1,
      summary: '初版方案 v1',
      scope: '仅修改 export.txt',
      outOfScope: ['不修改数据库表结构'],
      investigation: normalizePlanInvestigation({
        confirmedFacts: ['已有 existing-code.txt'],
        inferredConclusions: ['可直接新增 export.txt'],
        unverifiedAssumptions: [],
      }),
      design: normalizePlanDesign({
        approach: '新增独立导出文件 export.txt',
        rationale: '零侵入现有模块',
        reusedCapabilities: ['现有文件系统'],
      }),
      risks: normalizePlanRisks([{ category: 'regression', description: '避免覆盖已有文件', mitigation: '只写新文件' }]),
      acceptance: [{ id: 'c1', description: '旧验收', type: 'file_exists', path: 'old.txt' }],
      tasks: v1Tasks,
    };
    store.createRun({
      ...base,
      status: 'pending_approval',
      planState: PLAN_STATES.REVIEWING,
      plan: v1Plan,
      goal: { ...base.goal, status: 'pending_approval', successCriteria: v1Plan.acceptance },
    });

    // Case 9: Unapproved plan CANNOT execute even if executor is invoked directly
    let ranUnapproved = false;
    const guardExec = createRunExecutor({
      store,
      defaultWorkspacePath: tmpDir,
      runTask: async () => {
        ranUnapproved = true;
        return { text: 'should not run' };
      },
      verify: async () => ({ status: 'passed', checks: [] }),
    });
    await guardExec.execute(base.id);
    assert.equal(ranUnapproved, false, 'unapproved plan must never start execution');

    // Case 8a: Cyclic dependency is detected and rejected
    const cyclicCheck = validatePlanDependencies([
      { id: 'a', dependsOn: ['b'] },
      { id: 'b', dependsOn: ['a'] },
    ]);
    assert.equal(cyclicCheck.ok, false);
    assert.ok(cyclicCheck.cycle.length >= 2);

    // Case 7 & 8b: User edits scope, removes t2, adds t3 with dangling ref pruned, updates acceptance -> v2
    const v2Tasks = mergePlanTasks(
      v1Tasks,
      [
        {
          id: 't1',
          phase: '阶段一：核心实现',
          title: '编写导出器 v2',
          description: '输出 export.txt 内容 EXPORT_V2',
          files: ['export.txt'],
          priority: 'high',
          dependsOn: ['deleted-step'], // dangling ref must be pruned cleanly!
          expectedArtifact: 'export.txt',
          verificationMethod: '检查 export.txt 包含 EXPORT_V2',
        },
      ],
      base.goal.description
    );
    assert.deepEqual(v2Tasks[0].dependsOn, [], 'dangling dependency to deleted step must be pruned');
    assert.equal(validatePlanDependencies(v2Tasks).ok, true);

    const v2Acceptance = [
      { id: 'c-v2', description: '导出产物包含 EXPORT_V2', type: 'file_contains', path: 'export.txt', contains: 'EXPORT_V2' },
    ];
    const v2Plan = {
      ...v1Plan,
      version: 2,
      summary: '用户修订后的方案 v2',
      scope: '仅新增 export.txt（v2 范围）',
      acceptance: v2Acceptance,
      tasks: v2Tasks,
    };
    const beforeEdit = store.getRun(base.id);
    store.updateRun(base.id, {
      plan: v2Plan,
      planHistory: appendPlanVersion(beforeEdit, v2Plan, '用户修改范围与验收标准'),
      goal: { ...beforeEdit.goal, successCriteria: v2Acceptance },
    });

    // Case 11a: Approving stale v1 is strictly rejected
    const staleApproval = validateApprovalInput({ planVersion: 1, permissionMode: 'full' }, 2);
    assert.equal(staleApproval.ok, false);
    assert.equal(staleApproval.code, 'stale_plan');

    // Case 10 & 11b: Approving v2 builds full handoff package & executor receives exact v2 constraints/facts/design/risks
    const validApproval = validateApprovalInput({ planVersion: 2, permissionMode: 'full' }, 2);
    assert.equal(validApproval.ok, true);
    const readyForHandoff = store.getRun(base.id);
    const handoff = buildPlanHandoffPackage(readyForHandoff, 'full');
    assert.equal(handoff.planVersion, 2);
    assert.equal(handoff.scope, '仅新增 export.txt（v2 范围）');
    assert.deepEqual(handoff.outOfScope, ['不修改数据库表结构']);
    assert.equal(handoff.design.approach, '新增独立导出文件 export.txt');
    assert.equal(handoff.risks[0].category, 'regression');

    const criteriaHash = criteriaFingerprint(readyForHandoff);
    store.updateRun(base.id, {
      status: 'running',
      planState: PLAN_STATES.HANDED_OFF,
      planHandoff: handoff,
      approvedPlanVersion: 2,
      authorization: {
        planVersion: 2,
        permissionMode: 'full',
        workspacePath: canonicalWs,
        criteriaHash,
        approvedAt: new Date().toISOString(),
      },
      goal: { ...readyForHandoff.goal, status: 'running' },
    });

    let receivedPrompt = '';
    const handoffExec = createRunExecutor({
      store,
      defaultWorkspacePath: tmpDir,
      runTask: async (prompt) => {
        receivedPrompt = prompt;
        fs.writeFileSync(path.join(tmpDir, 'export.txt'), 'EXPORT_V2', 'utf8');
        return { text: '已生成 export.txt' };
      },
      verify: async (currentRun) => verifyRun(currentRun, { workspacePath: tmpDir }),
    });
    await handoffExec.execute(base.id);
    const completedPlan = store.getRun(base.id);
    assert.equal(completedPlan.status, 'completed');
    assert.equal(completedPlan.planHandoff.planVersion, 2);
    assert.match(receivedPrompt, /计划版本：v2/);
    assert.match(receivedPrompt, /明确不修改范围/);
    assert.match(receivedPrompt, /技术方案/);
    assert.match(receivedPrompt, /已确认事实/);
    assert.match(receivedPrompt, /重要风险与缓解/);
    assert.match(receivedPrompt, /阶段一：核心实现/);
    assert.match(receivedPrompt, /涉及文件：export\.txt/);
    assert.match(receivedPrompt, /步骤验证方式：检查 export\.txt 包含 EXPORT_V2/);

    // Case 12: Cancelled plan cannot hand off and never deletes existing project files
    assert.equal(canTransitionPlanState(PLAN_STATES.CANCELLED, PLAN_STATES.APPROVED), false);
    assert.equal(canTransitionPlanState(PLAN_STATES.CANCELLED, PLAN_STATES.HANDED_OFF), false);
    assert.equal(canTransitionPlanState(PLAN_STATES.HANDED_OFF, PLAN_STATES.REVISING), false);
    assert.equal(fs.readFileSync(projectFile, 'utf8'), 'original-code');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Case 13: Restart recovery restores Plan state safely without losing confirmed draft versions', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-plan-s13-'));
  try {
    const store = createRunStore(tmpDir);

    // 13a: Plan interrupted during REVISING (already had v1 plan) recovers to REVIEWING preserving v1
    const revisingRun = createRunRecord({
      mode: 'plan',
      prompt: '优化搜索索引',
      sessionId: 'sess-rec-1',
      profileId: 'default',
      workspacePath: tmpDir,
    });
    store.createRun({
      ...revisingRun,
      status: 'planning',
      planState: PLAN_STATES.REVISING,
      plan: {
        id: `plan-${revisingRun.id}`,
        version: 1,
        summary: '保留的 v1 方案',
        tasks: [{ id: 't1', title: '分析索引', status: 'pending', dependsOn: [] }],
        acceptance: [],
      },
    });

    // 13b: Plan interrupted during initial INVESTIGATING (no plan yet) recovers to DRAFT paused
    const investigatingRun = createRunRecord({
      mode: 'plan',
      prompt: '评估重构范围',
      sessionId: 'sess-rec-2',
      profileId: 'default',
      workspacePath: tmpDir,
    });
    store.createRun({
      ...investigatingRun,
      status: 'planning',
      planState: PLAN_STATES.INVESTIGATING,
      plan: null,
    });

    const reopenedStore = createRunStore(tmpDir);
    const count = recoverInterruptedRuns(reopenedStore);
    assert.equal(count, 2);

    const recRev = reopenedStore.getRun(revisingRun.id);
    assert.equal(recRev.status, 'pending_approval');
    assert.equal(recRev.planState, PLAN_STATES.REVIEWING);
    assert.equal(recRev.plan.version, 1);

    const recInv = reopenedStore.getRun(investigatingRun.id);
    assert.equal(recInv.status, 'paused');
    assert.equal(recInv.planState, PLAN_STATES.DRAFT);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
