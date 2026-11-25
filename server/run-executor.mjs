import {
  appendExecutionLog,
  computeGoalProgress,
  normalizeTaskPriority,
  renderContractBlock,
} from './run-store.mjs';
import {
  normalizeSubgoals,
  resolveRunExecutionAuth,
} from './run-verifier.mjs';

const PRIORITY_RANK = Object.freeze({ high: 0, medium: 1, low: 2 });
const MAX_TOTAL_TASKS = 16;
const MAX_DISCOVERED_PER_STEP = 4;

/**
 * Build a structured completion / summary report from the real persisted tasks,
 * verification checks, reflections and artifacts. Never fabricates passing checks.
 */
export function buildCompletionReport(run, verification = null) {
  const tasks = Array.isArray(run?.plan?.tasks) ? run.plan.tasks : [];
  const ver = verification || run?.verification || null;
  const checks = Array.isArray(ver?.checks) ? ver.checks : [];
  const completedWork = tasks
    .filter((t) => t.status === 'completed')
    .map((t) => ({
      id: t.id,
      title: t.title,
      origin: t.origin || 'initial',
      summary: truncate(t.output || t.expectedArtifact || '已完成', 400),
    }));
  const uncompletedWork = tasks
    .filter((t) => t.status !== 'completed')
    .map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      reason: truncate(t.error || t.action?.note || '未完成', 300),
    }));
  const testResults = checks
    .filter((c) => c.type === 'command' || c.type === 'json_field')
    .map((c) => ({
      id: c.id,
      description: c.description,
      status: c.status,
      expected: c.expected || '',
      actual: truncate(c.actual || '', 400),
    }));
  const acceptanceResults = checks.map((c) => ({
    id: c.id,
    description: c.description,
    type: c.type,
    status: c.status,
    expected: c.expected || '',
    actual: truncate(c.actual || '', 400),
  }));
  const remainingRisks = [];
  for (const check of checks) {
    if (check.status !== 'passed') {
      remainingRisks.push(
        `[${check.status}] ${check.description}${check.actual ? `：${truncate(check.actual, 200)}` : ''}`
      );
    }
  }
  for (const q of Array.isArray(run?.plan?.openQuestions) ? run.plan.openQuestions : []) {
    if (q) remainingRisks.push(`未决问题：${truncate(q, 200)}`);
  }
  if (run?.plan?.warning) {
    remainingRisks.push(`计划提示：${truncate(run.plan.warning, 200)}`);
  }
  const deliverableSet = new Set();
  for (const check of checks) {
    if (
      check.status === 'passed' &&
      ['file_exists', 'file_contains', 'json_field'].includes(check.type) &&
      check.path
    ) {
      deliverableSet.add(String(check.path));
    }
  }
  for (const task of tasks) {
    if (task.status === 'completed' && task.expectedArtifact) {
      deliverableSet.add(String(task.expectedArtifact).slice(0, 240));
    }
  }
  return {
    generatedAt: iso(),
    status: ver?.status === 'passed' ? 'completed' : run?.status || 'blocked',
    objective: String(run?.goal?.objective || run?.goal?.description || '').slice(0, 500),
    completedWork,
    uncompletedWork,
    testResults,
    acceptanceResults,
    remainingRisks: remainingRisks.slice(0, 12),
    deliverables: Array.from(deliverableSet).slice(0, 20),
  };
}

/**
 * Extract bounded follow-up subtasks discovered while executing a step.
 * Accepts either structured `result.discoveredTasks` or an optional
 * `<<<DISCOVERED_TASKS>>>[ ... ]<<<END_DISCOVERED_TASKS>>>` block in text.
 * Deduplicates by title and caps total tasks to prevent scope creep or runaway loops.
 */
export function extractDiscoveredTasks(result, existingTasks, parentTask) {
  let rawList = Array.isArray(result?.discoveredTasks) ? result.discoveredTasks : [];
  if (rawList.length === 0 && typeof result?.text === 'string') {
    const match = result.text.match(
      /<<<DISCOVERED_TASKS>>>([\s\S]*?)<<<END_DISCOVERED_TASKS>>>/
    );
    if (match) {
      try {
        const parsed = JSON.parse(match[1].trim());
        if (Array.isArray(parsed)) rawList = parsed;
      } catch {}
    }
  }
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  const current = Array.isArray(existingTasks) ? existingTasks : [];
  const availableSlots = Math.max(0, MAX_TOTAL_TASKS - current.length);
  if (availableSlots === 0) return [];
  const seenTitles = new Set(
    current.map((t) => String(t.title || '').trim().toLowerCase())
  );
  const created = [];
  for (const item of rawList) {
    if (created.length >= Math.min(MAX_DISCOVERED_PER_STEP, availableSlots)) break;
    if (!item || typeof item !== 'object') continue;
    const title = String(item.title || '').trim().slice(0, 120);
    if (!title) continue;
    const key = title.toLowerCase();
    if (seenTitles.has(key)) continue;
    seenTitles.add(key);
    created.push({
      id: `sub-${Date.now().toString(36)}-${created.length + 1}-${Math.random().toString(36).slice(2, 5)}`,
      title,
      description: String(item.description || title).trim().slice(0, 2000),
      agentRole: String(item.agentRole || 'worker').slice(0, 40),
      priority: normalizeTaskPriority(item.priority || 'high'),
      origin: 'discovered',
      parentTaskId: parentTask?.id || null,
      dependsOn: parentTask?.id ? [parentTask.id] : [],
      status: 'pending',
      attempts: 0,
      maxRetries: 1,
      needsRecheck: false,
      expectedArtifact: String(item.expectedArtifact || '').slice(0, 500),
      verification: null,
    });
  }
  return created;
}

function iso() {
  return new Date().toISOString();
}

function truncate(value, max = 2000) {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function makeStopReason(code, message, extra = {}) {
  return {
    code,
    message,
    completed: Array.isArray(extra.completed) ? extra.completed : [],
    verified: Array.isArray(extra.verified) ? extra.verified : [],
    remaining: Array.isArray(extra.remaining) ? extra.remaining : [],
    minimalNext: String(extra.minimalNext || ''),
    ...(extra.details && typeof extra.details === 'object' ? { details: extra.details } : {}),
  };
}

function taskTitles(tasks, statuses) {
  return (tasks || [])
    .filter((task) => statuses.includes(task.status))
    .map((task) => task.title);
}

function classifyFailure(error) {
  const text = String(error || '');
  const rules = [
    [/超时|timeout|timed out/i, '外部响应过慢或执行超时，重试前应先确认上一步是否已生效'],
    [/权限|permission|denied|EACCES|EPERM/i, '当前权限或授权范围不足'],
    [/不存在|not found|ENOENT|找不到/i, '依赖的路径、文件或资源不存在'],
    [/预算|budget|额度/i, '资源预算不足'],
    [/网络|network|ECONN|DNS|socket/i, '网络或外部服务异常'],
    [/语法|syntax|parse|JSON/i, '输入、代码或数据结构不合法'],
    [/冲突|conflict|EEXIST/i, '目标状态已被其他操作改变'],
  ];
  for (const [pattern, hypothesis] of rules) {
    if (pattern.test(text)) {
      return { hypothesis, hypothesisStatus: 'unverified' };
    }
  }
  return {
    hypothesis: '规则无法判定的失败，需要对实际结果做进一步验证',
    hypothesisStatus: 'unverified',
  };
}

function buildReflection({ trigger, task, expected, actual, correction, next, recheck = null }) {
  const text = truncate(actual, 1500);
  const classified = classifyFailure(text);
  return {
    at: iso(),
    trigger,
    taskId: task?.id || null,
    taskTitle: task?.title || '',
    expected: expected || `步骤「${task?.title || task?.id || '未知'}」成功完成`,
    actual: text,
    deviation: '实际结果与预期不一致',
    confirmedFacts: [text ? `观察到：${text}` : '未获得可引用的实际结果'],
    hypothesis: classified.hypothesis,
    hypothesisStatus: classified.hypothesisStatus,
    correction,
    recheck,
    next,
  };
}

export function buildTaskPrompt(run, task, completedTasks, previousReflection, sessionContext = '') {
  const subgoals = normalizeSubgoals(
    Array.isArray(run?.subgoals) && run.subgoals.length > 0
      ? run.subgoals
      : run?.goal?.subgoals
  );
  const criteria = [
    ...(run.goal?.successCriteria || []).map(
      (criterion) => `- [${criterion.id}] ${criterion.description}`
    ),
    ...subgoals.map(
      (subgoal) => `- [${subgoal.id}] ${subgoal.text}（子目标，需人工验收）`
    ),
  ].join('\n');
  const contractBlock = renderContractBlock(run.contract ?? run.goal?.contract);
  const completed = (completedTasks || [])
    .map((item) => {
      const output = item.output ? `；结果摘要：${truncate(item.output, 300)}` : '';
      return `- ${item.title}${output}`;
    })
    .join('\n');
  const failure = previousReflection
    ? [
        '',
        '上一次尝试失败（用于修正，不要重复相同失败动作）：',
        `- 实际：${truncate(previousReflection.actual, 600)}`,
        `- 原因假设（未验证）：${previousReflection.hypothesis || '未分析'}`,
        `- 修正要求：${previousReflection.correction || '调整方法后重试'}`,
      ].join('\n')
    : '';
  const recheck = task.needsRecheck
    ? `\n注意：${
        task.reevaluationNote
          ? `目标已更新（${task.reevaluationNote}），开始前先确认该步骤在当前目标下是否仍需执行或需调整。`
          : '该步骤在上次中断时可能已经产生部分副作用。开始前先核对真实状态（文件、数据、进程），确认是否已完成；不要重复执行已经成功的写入。'
      }`
    : '';
  const goalScope = run.goal?.scope || run.plan?.scope || '';
  const planScope = goalScope ? `实施范围与约束：${goalScope}` : '';
  const goalConstraints =
    Array.isArray(run.goal?.constraints) && run.goal.constraints.length > 0
      ? `目标约束：\n${run.goal.constraints.map((item) => `- ${item}`).join('\n')}`
      : '';
  const analysis = run.goal?.analysis;
  const analysisBlock = analysis
    ? [
        '现状分析（避免重复已完成工作，聚焦真实差距）：',
        analysis.currentCompletion ? `- 当前完成度：${analysis.currentCompletion}` : '',
        analysis.existingItems?.length
          ? `- 已有功能：${analysis.existingItems.join('；')}`
          : '',
        analysis.missingItems?.length
          ? `- 待补齐项：${analysis.missingItems.join('；')}`
          : '',
        analysis.knownIssues?.length
          ? `- 已知问题：${analysis.knownIssues.join('；')}`
          : '',
        analysis.blockers?.length
          ? `- 当前阻塞：${analysis.blockers.join('；')}`
          : '',
      ]
        .filter(Boolean)
        .join('\n')
    : '';
  const checkpointLine = run.lastCheckpoint
    ? `最近检查点：步骤「${run.lastCheckpoint.taskTitle}」（已完成 ${run.lastCheckpoint.completedCount}/${run.lastCheckpoint.totalCount} 步，${run.lastCheckpoint.at}）`
    : '';
  const handoff = run.planHandoff || null;
  const planOutOfScope =
    Array.isArray(handoff?.outOfScope ?? run.plan?.outOfScope) &&
    (handoff?.outOfScope ?? run.plan?.outOfScope).length > 0
      ? `明确不修改范围：\n${(handoff?.outOfScope ?? run.plan?.outOfScope).map((item) => `- ${item}`).join('\n')}`
      : '';
  const design = handoff?.design ?? run.plan?.design ?? null;
  const planDesignBlock = design
    ? [
        '技术方案：',
        design.approach ? `- 方案：${design.approach}` : '',
        design.rationale ? `- 选型依据：${design.rationale}` : '',
        design.reusedCapabilities?.length
          ? `- 复用能力：${design.reusedCapabilities.join('；')}`
          : '',
        design.newModules?.length
          ? `- 新增模块：${design.newModules.join('；')}`
          : '',
      ]
        .filter(Boolean)
        .join('\n')
    : '';
  const investigation = handoff?.investigation ?? run.plan?.investigation ?? null;
  const planInvestigationBlock = investigation
    ? [
        '项目调查结论：',
        investigation.confirmedFacts?.length
          ? `- 已确认事实：${investigation.confirmedFacts.join('；')}`
          : '',
        investigation.inferredConclusions?.length
          ? `- 推导结论：${investigation.inferredConclusions.join('；')}`
          : '',
      ]
        .filter(Boolean)
        .join('\n')
    : '';
  const risks = handoff?.risks ?? run.plan?.risks ?? [];
  const planRisksBlock =
    Array.isArray(risks) && risks.length > 0
      ? `重要风险与缓解：\n${risks
          .map(
            (r) =>
              `- [${r.category || 'technical'}] ${r.description}${r.mitigation ? `（缓解：${r.mitigation}）` : ''}`
          )
          .join('\n')}`
      : '';
  const planFindings =
    Array.isArray(run.plan?.findings) && run.plan.findings.length > 0
      ? `调查现状：\n${run.plan.findings.map((item) => `- ${item}`).join('\n')}`
      : '';
  const planAssumptions =
    Array.isArray(run.plan?.assumptions) && run.plan.assumptions.length > 0
      ? `关键假设：\n${run.plan.assumptions.map((item) => `- ${item}`).join('\n')}`
      : '';
  const planTradeoffs =
    Array.isArray(run.plan?.tradeoffs) && run.plan.tradeoffs.length > 0
      ? `重要取舍：\n${run.plan.tradeoffs.map((item) => `- ${item}`).join('\n')}`
      : '';
  const taskFilesLine =
    Array.isArray(task.files) && task.files.length > 0
      ? `涉及文件：${task.files.join(', ')}`
      : '';
  return [
    '你是 Cortex 的目标执行器。你正在围绕持久目标推进当前步骤；不要偏离或随意扩大目标范围，也不要降低验收标准。',
    '',
    `总目标（v${run.goal?.version || 1}）：${run.goal?.objective || run.goal?.description || ''}`,
    run.goal?.expectedOutcome ? `预期成果：${run.goal.expectedOutcome}` : '',
    ...(sessionContext ? ['', sessionContext] : []),
    ...(planScope ? [planScope] : []),
    ...(planOutOfScope ? [planOutOfScope] : []),
    ...(goalConstraints ? [goalConstraints] : []),
    ...(contractBlock ? ['', contractBlock] : []),
    `验收条件：\n${criteria || '- 未定义自动验收条件，完成后需要人工验收'}`,
    ...(analysisBlock ? ['', analysisBlock] : []),
    '',
    `计划版本：v${handoff?.planVersion || run.plan?.version || 1}`,
    `计划摘要：${handoff?.summary || run.plan?.summary || ''}`,
    ...(checkpointLine ? [checkpointLine] : []),
    ...(planDesignBlock ? [planDesignBlock] : []),
    ...(planInvestigationBlock ? [planInvestigationBlock] : []),
    ...(planFindings ? [planFindings] : []),
    ...(planAssumptions ? [planAssumptions] : []),
    ...(planTradeoffs ? [planTradeoffs] : []),
    ...(planRisksBlock ? [planRisksBlock] : []),
    '',
    `当前步骤（${task.phase ? `${task.phase} · ` : ''}优先级：${task.priority || 'medium'}）：${task.title}`,
    task.description || '',
    ...(taskFilesLine ? [taskFilesLine] : []),
    task.expectedArtifact ? `预期产物：${task.expectedArtifact}` : '',
    task.verificationMethod ? `步骤验证方式：${task.verificationMethod}` : '',
    '',
    `已完成步骤（供上下文，无需重复）：\n${completed || '- 无'}`,
    failure,
    recheck,
    '',
    '执行要求：',
    '1. 直接执行当前步骤；需要时使用工具读取、修改或验证。',
    '2. 完成后报告：结果、产物路径、验证命令与结果、遗留问题。',
    '3. 不得声称未经验证的完成；无法完成时说明阻塞原因和继续所需的最小条件。',
    '4. 不得修改验收标准、删除失败项或擅自扩大目标范围；若发现原目标范围内必须补修的新问题，可在回复末尾附 <<<DISCOVERED_TASKS>>>[{"title":"...","description":"...","priority":"high"}]<<<END_DISCOVERED_TASKS>>>。',
  ]
    .filter((line) => line !== null && line !== undefined)
    .join('\n');
}

/**
 * The run executor is the only place that advances a goal. It enforces plan
 * version binding, budgets, retry limits and evidence-based completion.
 *
 * `defaultWorkspacePath` is the core's workspace root, used only when a run
 * itself does not carry one. The authorization gate never falls back to the
 * server's current directory: an empty effective workspace fails closed.
 */
export function createRunExecutor({
  store,
  runTask,
  verify,
  checkDutyAdmission = null,
  verifyDelegationObligations = null,
  getSessionContext = null,
  onEvent = null,
  now = () => Date.now(),
  defaultWorkspacePath = '',
}) {
  const active = new Map();

  function stepsSnapshot(tasks) {
    return (Array.isArray(tasks) ? tasks : []).map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
    }));
  }

  function emitRunEvent(run, payload) {
    if (typeof onEvent !== 'function' || !run) return;
    try {
      onEvent({
        runId: run.id,
        profileId: run.profileId || 'default',
        sessionId: run.sessionId || '',
        goalVersion: Number(run.goal?.version || 1),
        planVersion: Number(run.plan?.version || 1),
        ...payload,
      });
    } catch {
      // Event observers must never break execution state transitions.
    }
  }

  function isActive(runId) {
    return active.has(runId);
  }

  async function waitForIdle(runId, timeoutMs = 5000) {
    const control = active.get(runId);
    if (!control) return true;
    return Promise.race([
      control.done.then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), timeoutMs)),
    ]);
  }

  function requestStop(runId, reason, cause = null) {
    const control = active.get(runId);
    if (!control) return false;
    control.stopReason = reason;
    control.stopCause = cause || null;
    try {
      control.abort?.();
    } catch {}
    return true;
  }

  function findNextTask(tasks) {
    const list = Array.isArray(tasks) ? tasks : [];
    const byId = new Map(list.map((task) => [task.id, task]));
    let best = null;
    let bestRank = Infinity;
    for (const task of list) {
      if (task.status !== 'pending') continue;
      if (!(task.dependsOn || []).every((dep) => byId.get(dep)?.status === 'completed')) {
        continue;
      }
      const rank = PRIORITY_RANK[normalizeTaskPriority(task.priority)] ?? 1;
      if (rank < bestRank) {
        best = task;
        bestRank = rank;
      }
    }
    return best;
  }

  function stopBlocked(runId, run, code, message, extra = {}) {
    const tasks = run.plan?.tasks || [];
    // Never overwrite a concurrent cancel/pause with a stale block.
    const updated = store.updateRunIf(runId, (current) => current.status === 'running', {
      status: 'blocked',
      error: message,
      goal: { ...run.goal, status: 'blocked', progress: computeGoalProgress(run) },
      stopReason: makeStopReason(code, message, {
        completed: taskTitles(tasks, 'completed'),
        verified: (run.verification?.checks || [])
          .filter((check) => check.status === 'passed')
          .map((check) => check.description),
        remaining: taskTitles(tasks, ['pending', 'running', 'failed']),
        minimalNext:
          extra.minimalNext || '查看停止原因，补充条件或修改计划后重新批准执行。',
        ...extra,
      }),
    });
    if (updated) {
      emitRunEvent(updated, {
        type: 'run_status',
        phase: 'lifecycle',
        status: updated.status,
        reason: updated.stopReason?.message || message,
        stopReasonCode: updated.stopReason?.code || code,
        minimalNext: updated.stopReason?.minimalNext || '',
        steps: stepsSnapshot(updated.plan?.tasks),
      });
    }
    return false;
  }

  function finalizeStop(runId, reason, cause = null) {
    const run = store.getRun(runId);
    if (!run) return false;
    const reasonCode =
      typeof reason === 'string' ? reason : reason?.code || 'paused';
    const cancelled = reasonCode === 'cancelled' || run.status === 'cancelled';
    const planning =
      !cancelled &&
      (cause === 'planning' ||
        (typeof reason === 'object' && reason?.cause === 'planning'));
    const finishedAt = iso();
    const tasks = (run.plan?.tasks || []).map((task) => {
      if (task.status !== 'running') return task;
      if (cancelled) {
        return {
          ...task,
          status: 'cancelled',
          error: '用户取消',
          action: {
            ...(task.action || {}),
            status: 'cancelled',
            effect: 'unknown',
            finishedAt,
            note: '用户取消',
          },
        };
      }
      return {
        ...task,
        status: 'failed',
        needsRecheck: true,
        error: '执行结果未知，请先核对实际效果。',
        action: {
          ...(task.action || {}),
          status: 'interrupted',
          effect: 'unknown',
          finishedAt,
          note: '暂停时中断；恢复前先核对是否已产生副作用',
        },
      };
    });
    const stopped = store.updateRunIf(
      runId,
      (current) => !['completed', 'cancelled'].includes(current.status),
      {
      plan: run.plan ? { ...run.plan, tasks } : run.plan,
      status: cancelled ? 'cancelled' : 'paused',
      goal: { ...run.goal, status: cancelled ? 'cancelled' : 'paused' },
      stopReason: cancelled
        ? makeStopReason('cancelled', '用户取消目标。', {
            remaining: taskTitles(tasks, ['pending', 'failed']),
            minimalNext: '如需继续，请重新创建或恢复目标。',
          })
        : makeStopReason(
            planning ? 'paused_for_planning' : 'paused',
            planning
              ? '进入计划模式，目标已暂停；进行中的步骤已请求终止。'
              : '用户暂停目标；进行中的步骤已请求终止。',
            {
              completed: taskTitles(tasks, 'completed'),
              remaining: taskTitles(tasks, ['pending', 'failed']),
              minimalNext: planning
                ? '退出计划模式后，核对中断步骤的真实状态，再点击恢复或重新批准。'
                : '核对中断步骤的真实状态后点击恢复。',
            }
          ),
      ...(cancelled ? { error: '用户取消' } : {}),
    });
    if (stopped) {
      emitRunEvent(stopped, {
        type: 'run_status',
        phase: 'lifecycle',
        status: stopped.status,
        reason: stopped.stopReason?.message || '',
        stopReasonCode: stopped.stopReason?.code || '',
        minimalNext: stopped.stopReason?.minimalNext || '',
        steps: stepsSnapshot(stopped.plan?.tasks),
      });
    }
    return true;
  }

  async function runVerification(runId, control) {
    const run = store.getRun(runId);
    if (!run) return false;
    const verifiedPlanVersion = Number(run.plan?.version || 1);
    const verifiedGoalVersion = Number(run.goal?.version || 1);
    const verifying = store.updateRunIf(
      runId,
      (current) =>
        current.status === 'running' &&
        Number(current.plan?.version || 1) === verifiedPlanVersion &&
        Number(current.goal?.version || 1) === verifiedGoalVersion,
      {
        status: 'verifying',
        goal: { ...run.goal, status: 'verifying' },
        stopReason: makeStopReason('verifying', '正在按验收条件核对实际结果。', {
          completed: taskTitles(run.plan?.tasks, 'completed'),
          remaining: [],
          minimalNext: '',
        }),
      }
    );
    if (!verifying) return false;
    emitRunEvent(verifying, {
      type: 'run_status',
      phase: 'verifying',
      status: 'verifying',
      summary: '正在按验收条件核对实际结果',
      steps: stepsSnapshot(verifying.plan?.tasks),
    });
    emitRunEvent(verifying, {
      type: 'verification_start',
      phase: 'verifying',
      summary: '开始核验目标结果',
    });

    let verification;
    try {
      const beforeCommand = (criterion) => {
        const live = store.getRun(runId);
        if (!live || live.status !== 'verifying' || control.stopReason ||
            Number(live.plan?.version || 1) !== verifiedPlanVersion ||
            Number(live.goal?.version || 1) !== verifiedGoalVersion) return false;
        const actions = live.verificationActions || [];
        if (actions.some((action) => action.effect === 'unknown')) return false;
        const previous = actions.find((action) => action.criterionId === criterion.id &&
          action.command === criterion.command && action.planVersion === verifiedPlanVersion &&
          action.goalVersion === verifiedGoalVersion && action.check);
        if (previous) {
          if (Number(previous.correctionCycle || 0) === Number(live.usage?.correctionCycles || 0)) {
            return { check: previous.check };
          }
          // The output may have changed since the command passed; do not replay
          // a possibly writing command or reuse its now-stale success.
          return { check: { id: criterion.id, description: criterion.description, type: 'manual',
            status: 'manual', expected: '人工确认更新后的验收结果', actual: '验收命令已执行，产物随后发生修正，需人工复核。' } };
        }
        const action = { id: `verify-${runId}-${criterion.id}-${now()}`, criterionId: criterion.id,
          command: criterion.command, attempt: actions.filter((item) => item.criterionId === criterion.id).length + 1,
          planVersion: verifiedPlanVersion, goalVersion: verifiedGoalVersion,
          correctionCycle: Number(live.usage?.correctionCycles || 0), effect: 'unknown', startedAt: iso() };
        const saved = store.updateRunIf(runId, (current) => current.status === 'verifying' &&
          Number(current.plan?.version || 1) === verifiedPlanVersion &&
          Number(current.goal?.version || 1) === verifiedGoalVersion &&
          !(current.verificationActions || []).some((item) => item.effect === 'unknown'),
          { verificationActions: [...actions, action] });
        return saved ? { actionId: action.id } : false;
      };
      const onCommandResult = (criterion, check, gate) => {
        if (!gate?.actionId) return;
        const live = store.getRun(runId);
        if (!live) return;
        const actions = (live.verificationActions || []).map((action) => action.id !== gate.actionId ? action : {
          ...action, ...(check.status === 'passed' ? { effect: 'confirmed', check } :
            check.effectEvidence?.kind === 'not_dispatched' ? { effect: 'not_dispatched' } : {}), finishedAt: iso(),
        });
        store.updateRunIf(runId, (current) =>
          (current.status === 'verifying' ||
            (check.effectEvidence?.kind === 'not_dispatched' && ['paused', 'cancelled'].includes(current.status))) &&
          Number(current.plan?.version || 1) === verifiedPlanVersion &&
          Number(current.goal?.version || 1) === verifiedGoalVersion &&
          (current.verificationActions || []).some((action) => action.id === gate.actionId && action.effect === 'unknown'),
          { verificationActions: actions });
      };
      verification = await Promise.resolve(verify(run, { control, beforeCommand, onCommandResult }));
    } catch (error) {
      verification = {
        at: iso(),
        status: 'failed',
        checks: [
          {
            id: 'verify-error',
            description: '验收检查执行异常',
            type: 'command',
            status: 'failed',
            expected: '验收检查可以执行',
            actual: truncate(error?.message || error, 1000),
          },
        ],
        passed: 0,
        failed: 1,
        manual: 0,
      };
    }

    const latest = store.getRun(runId);
    if (!latest) return false;
    if (control?.stopReason) {
      finalizeStop(runId, control.stopReason, control?.stopCause);
      return false;
    }
    if (latest.status === 'cancelled') return false;
    if (
      Number(latest.plan?.version || 1) !== verifiedPlanVersion ||
      Number(latest.goal?.version || 1) !== verifiedGoalVersion
    ) {
      // Stale verification result for an older plan/goal version must never
      // mark a newly edited goal as completed or overwrite its state.
      return false;
    }

    if ((latest.verificationActions || []).some((action) => action.effect === 'unknown')) {
      store.updateRunIf(runId, (current) => current.status === 'verifying', {
        status: 'blocked', goal: { ...latest.goal, status: 'blocked' }, verification,
        stopReason: makeStopReason('effect_unknown', '验收命令的执行效果未知，等待核对。', {
          minimalNext: '核对命令效果，确认未执行后重试，或确认已执行并进行人工验收。',
        }),
      });
      return false;
    }
    const matchesVerifiedVersion = (current) =>
      current.status === 'verifying' &&
      Number(current.plan?.version || 1) === verifiedPlanVersion &&
      Number(current.goal?.version || 1) === verifiedGoalVersion;

    const tasks = latest.plan?.tasks || [];
    const progress = computeGoalProgress({ verification });
    const passedChecks = verification.checks.filter((check) => check.status === 'passed');
    const remainingChecks = verification.checks.filter((check) => check.status !== 'passed');

    if (verification.status === 'passed') {
      const reflections = (latest.reflections || []).map((reflection) =>
        reflection.recheck
          ? reflection
          : { ...reflection, recheck: '通过：最终验收通过' }
      );
      const completionReport = buildCompletionReport(
        { ...latest, status: 'completed', reflections },
        verification
      );
      const executionLog = appendExecutionLog(latest.executionLog, {
        phase: 'verification',
        outcome: 'passed',
        summary: `最终验收通过（${passedChecks.length}/${verification.checks.length} 项），目标完成`,
      });
      const doneRun = store.updateRunIf(
        runId,
        matchesVerifiedVersion,
        {
          status: 'completed',
          verification,
          reflections,
          executionLog,
          completionReport,
          error: null,
          goal: { ...latest.goal, status: 'completed', progress: 100 },
          stopReason: makeStopReason('completed', '目标已完成并通过验收。', {
            completed: taskTitles(tasks, 'completed'),
            verified: passedChecks.map((check) => check.description),
            remaining: [],
            minimalNext: '无需继续。',
          }),
        }
      );
      if (doneRun) {
        emitRunEvent(doneRun, {
          type: 'verification_finish',
          phase: 'verifying',
          verification,
        });
        emitRunEvent(doneRun, {
          type: 'run_status',
          phase: 'lifecycle',
          status: 'completed',
          reason: '目标已完成并通过验收。',
          stopReasonCode: 'completed',
          steps: stepsSnapshot(doneRun.plan?.tasks),
        });
      }
      return true;
    }

    // Authorization/permission/policy refusals are neither a pass nor an
    // ordinary acceptance failure: they must park the run as blocked with the
    // blocking evidence, and can never be mapped to completed or awaiting
    // review. This branch sits before the manual and failed fallthroughs.
    if (verification.status === 'blocked') {
      const blockedChecks = (verification.checks || []).filter(
        (check) => check.status === 'blocked'
      );
      const reason =
        blockedChecks
          .map(
            (check) =>
              `${check.description || check.id || '授权检查'}：${
                check.actual || check.reason || check.code || '未执行'
              }`
          )
          .join('；') ||
        '验收因权限或安全策略被阻止，目标未完成。';
      const executionLog = appendExecutionLog(latest.executionLog, {
        phase: 'verification',
        outcome: 'blocked',
        summary: truncate(reason, 400),
      });
      const completionReport = buildCompletionReport(
        { ...latest, status: 'blocked' },
        verification
      );
      const blockedRun = store.updateRunIf(
        runId,
        matchesVerifiedVersion,
        {
          status: 'blocked',
          verification,
          executionLog,
          completionReport,
          error: truncate(reason, 2000),
          goal: { ...latest.goal, status: 'blocked', progress },
          stopReason: makeStopReason('verification_blocked', reason, {
            completed: taskTitles(tasks, 'completed'),
            verified: passedChecks.map((check) => check.description),
            remaining: remainingChecks.map((check) => check.description),
            minimalNext:
              '按阻塞原因调整权限模式、重新批准计划或修复验收命令后，再重新验收。',
          }),
        }
      );
      if (blockedRun) {
        emitRunEvent(blockedRun, {
          type: 'verification_finish',
          phase: 'verifying',
          verification,
        });
        emitRunEvent(blockedRun, {
          type: 'run_status',
          phase: 'lifecycle',
          status: 'blocked',
          reason,
          stopReasonCode: 'verification_blocked',
          minimalNext: blockedRun.stopReason?.minimalNext || '',
          steps: stepsSnapshot(blockedRun.plan?.tasks),
        });
      }
      return true;
    }

    if (verification.status === 'manual') {
      const executionLog = appendExecutionLog(latest.executionLog, {
        phase: 'verification',
        outcome: 'awaiting_review',
        summary: `自动验收已核对，剩余 ${remainingChecks.length} 项待人工验收`,
      });
      const completionReport = buildCompletionReport(
        { ...latest, status: 'awaiting_review' },
        verification
      );
      const reviewRun = store.updateRunIf(
        runId,
        matchesVerifiedVersion,
        {
          status: 'awaiting_review',
          verification,
          executionLog,
          completionReport,
          error: null,
          goal: { ...latest.goal, status: 'awaiting_review', progress },
          stopReason: makeStopReason(
            'manual_review_required',
            '存在无法客观自动验收的条件，已进入待人工验收。',
            {
              completed: taskTitles(tasks, 'completed'),
              verified: passedChecks.map((check) => check.description),
              remaining: remainingChecks.map((check) => check.description),
              minimalNext: '人工核对验收项后选择通过或驳回。',
            }
          ),
        }
      );
      if (reviewRun) {
        emitRunEvent(reviewRun, {
          type: 'verification_finish',
          phase: 'verifying',
          verification,
        });
        emitRunEvent(reviewRun, {
          type: 'run_status',
          phase: 'lifecycle',
          status: 'awaiting_review',
          reason: reviewRun.stopReason?.message || '',
          stopReasonCode: 'manual_review_required',
          minimalNext: reviewRun.stopReason?.minimalNext || '',
          steps: stepsSnapshot(reviewRun.plan?.tasks),
        });
      }
      return true;
    }

    const failedChecks = (verification.checks || []).filter(
      (check) => check.status === 'failed'
    );
    const failureSummary = remainingChecks
      .map((check) => `${check.description}：${check.actual}`)
      .join('；');
    const failureSignature = failedChecks
      .map((check) => `${check.id || check.description}:${truncate(check.actual || '', 200)}`)
      .join('|');
    const usage = latest.usage || {};
    const budget = latest.budget || {};
    const currentCycles = Number(usage.correctionCycles || 0);
    const maxCycles = Number(budget.maxCorrectionCycles ?? 2);
    const hasModelBudget =
      Number(usage.modelCalls || 0) < Number(budget.maxModelCalls ?? 40);
    const underFailureCap =
      Number(usage.consecutiveFailures || 0) <
      Number(budget.maxConsecutiveFailures ?? 3);
    const repeatedSameFailure =
      currentCycles >= 1 &&
      Boolean(failureSignature) &&
      usage.lastCorrectionSignature === failureSignature;
    const canSelfCorrect =
      latest.mode === 'goal' &&
      failedChecks.length > 0 &&
      currentCycles < maxCycles &&
      tasks.length < MAX_TOTAL_TASKS &&
      hasModelBudget &&
      underFailureCap &&
      !repeatedSameFailure;

    if (canSelfCorrect) {
      const nextCycle = currentCycles + 1;
      const fixTaskId = `fix-${nextCycle}-${Date.now().toString(36)}`;
      const fixTaskTitle = `修复验收失败项（第 ${nextCycle} 轮修正）`;
      const failedLines = failedChecks
        .map(
          (check) =>
            `- [${check.id || 'check'}] ${check.description}（预期：${check.expected || '通过'}；实际：${truncate(check.actual || '失败', 300)}）`
        )
        .join('\n');
      const fixTask = {
        id: fixTaskId,
        title: fixTaskTitle,
        description: `验收未通过，请仅在原目标范围内定位并修复以下问题（不得扩大目标范围或降低验收标准）：\n${failedLines}`,
        agentRole: 'worker',
        priority: 'high',
        origin: 'self_correction',
        dependsOn: [],
        status: 'pending',
        attempts: 0,
        maxRetries: 1,
        needsRecheck: false,
        expectedArtifact: '修复后的产物，确保上述失败验收项通过',
        verification: null,
      };
      const reflection = buildReflection({
        trigger: 'verification_failure',
        expected: '所有验收条件通过',
        actual: failureSummary,
        correction: `自动创建第 ${nextCycle}/${maxCycles} 轮修复子任务并重新验收`,
        next: fixTaskTitle,
      });
      const executionLog = appendExecutionLog(latest.executionLog, {
        phase: 'self_correction',
        outcome: 'remediate',
        taskId: fixTaskId,
        taskTitle: fixTaskTitle,
        summary: `验收发现 ${failedChecks.length} 项未通过，已派发第 ${nextCycle}/${maxCycles} 轮修复任务`,
      });
      const updated = store.updateRunIf(runId, matchesVerifiedVersion, {
        status: 'running',
        verification,
        plan: { ...latest.plan, tasks: [...tasks, fixTask] },
        usage: {
          ...usage,
          correctionCycles: nextCycle,
          lastCorrectionSignature: failureSignature,
        },
        reflections: [...(latest.reflections || []), reflection],
        executionLog,
        goal: { ...latest.goal, status: 'running', progress },
        stopReason: null,
        error: null,
      });
      if (updated) {
        emitRunEvent(updated, {
          type: 'verification_finish',
          phase: 'verifying',
          verification,
        });
        emitRunEvent(updated, {
          type: 'phase_summary',
          phase: 'executing',
          summary: `验收发现 ${failedChecks.length} 项未通过，开始第 ${nextCycle}/${maxCycles} 轮修正`,
          steps: stepsSnapshot(updated.plan?.tasks),
        });
        emitRunEvent(updated, {
          type: 'run_status',
          phase: 'executing',
          status: 'running',
          steps: stepsSnapshot(updated.plan?.tasks),
        });
        return 'remediate';
      }
      return false;
    }

    const reflection = buildReflection({
      trigger: 'verification_failure',
      expected: '所有验收条件通过',
      actual: failureSummary,
      correction: repeatedSameFailure
        ? '同一验收失败重复出现，停止自动循环并请求人工介入'
        : '不标记完成，保留失败证据并停止自动执行',
      next: '根据失败证据修正产物或计划后重新验收',
    });
    const executionLog = appendExecutionLog(latest.executionLog, {
      phase: 'verification',
      outcome: 'failed',
      summary: repeatedSameFailure
        ? `同一验收错误重复出现（已修正 ${currentCycles} 轮），停止自动执行`
        : truncate(`验收未通过：${failureSummary}`, 400),
    });
    const completionReport = buildCompletionReport(
      { ...latest, status: 'blocked', reflections: [...(latest.reflections || []), reflection] },
      verification
    );
    const failedVerifyRun = store.updateRunIf(
      runId,
      matchesVerifiedVersion,
      {
        status: 'blocked',
        verification,
        executionLog,
        completionReport,
        error: '验收未通过',
        reflections: [...(latest.reflections || []), reflection],
        goal: { ...latest.goal, status: 'blocked', progress },
        stopReason: makeStopReason(
          'acceptance_failed',
          repeatedSameFailure
            ? '修正后仍出现相同验收失败，已停止自动重试，请人工介入。'
            : '实际结果未通过验收，目标未完成。',
          {
            completed: taskTitles(tasks, 'completed'),
            verified: passedChecks.map((check) => check.description),
            remaining: remainingChecks.map((check) => check.description),
            minimalNext: '按失败证据修正产物或修改计划，然后重新验收。',
          }
        ),
      }
    );
    if (failedVerifyRun) {
      emitRunEvent(failedVerifyRun, {
        type: 'verification_finish',
        phase: 'verifying',
        verification,
      });
      emitRunEvent(failedVerifyRun, {
        type: 'run_status',
        phase: 'lifecycle',
        status: 'blocked',
        reason: failedVerifyRun.stopReason?.message || '验收未通过',
        stopReasonCode: 'acceptance_failed',
        minimalNext: failedVerifyRun.stopReason?.minimalNext || '',
        steps: stepsSnapshot(failedVerifyRun.plan?.tasks),
      });
    }
    return true;
  }

  async function execute(runId) {
    if (active.has(runId)) return false;
    let resolveDone;
    const done = new Promise((resolve) => {
      resolveDone = resolve;
    });
    const control = { stopReason: null, stopCause: null, abort: null, done };
    active.set(runId, control);
    try {
      // A paused run must not carry a stale running task into a new
      // execution; reset it before picking work.
      const initial = store.getRun(runId);
      const initialTasks = initial?.plan?.tasks || [];
      if (initialTasks.some((task) => task.status === 'running')) {
        store.updateRunIf(
          runId,
          (current) => current.status === 'running',
          {
            plan: {
              ...initial.plan,
              tasks: initialTasks.map((task) =>
                task.status === 'running'
                  ? {
                      ...task,
                      status: 'failed',
                      needsRecheck: true,
                      error: '执行结果未知，请先核对实际效果。',
                      action: {
                        ...(task.action || {}),
                        status: 'interrupted',
                        effect: 'unknown',
                        finishedAt: iso(),
                        note: '恢复前发现步骤停留在运行中，已重置为待执行并标记复核',
                      },
                    }
                  : task
              ),
            },
          }
        );
      }
      while (true) {
        const run = store.getRun(runId);
        if (!run) return false;
        if (run.status !== 'running') return false;
        if (control.stopReason) {
          finalizeStop(runId, control.stopReason, control.stopCause);
          return true;
        }

        const isDirectGoal = run.mode === 'goal' && Boolean(run.goalExecutionScope);

        if (!run.plan) {
          if (isDirectGoal) {
            return stopBlocked(
              runId,
              run,
              'plan_missing',
              '内部执行计划尚未就绪，暂未派发步骤。',
              { minimalNext: '点击继续或补充目标说明以重新生成执行步骤。' }
            );
          }
          store.updateRunIf(runId, (current) => current.status === 'running', {
            status: 'pending_approval',
            goal: { ...run.goal, status: 'pending_approval' },
            stopReason: makeStopReason(
              'reapproval_required',
              '计划版本与已批准版本不一致，需要重新批准后执行。',
              {
                minimalNext: '核对计划版本并点击批准并执行。',
              }
            ),
          });
          return false;
        }

        if (!isDirectGoal && run.approvedPlanVersion !== run.plan.version) {
          store.updateRunIf(runId, (current) => current.status === 'running', {
            status: 'pending_approval',
            goal: { ...run.goal, status: 'pending_approval' },
            stopReason: makeStopReason(
              'reapproval_required',
              '计划版本与已批准版本不一致，需要重新批准后执行。',
              {
                minimalNext: '核对计划版本并点击批准并执行。',
              }
            ),
          });
          return false;
        }

        // G2: Plan mode and explicitly-approved runs validate the full approval
        // transaction (`checkRunAuthorization`). Conversational Goal runs with
        // `goalExecutionScope` validate real canonical workspace + real
        // permission mode without requiring an internal plan-version approval.
        const effectiveWorkspacePath = run.workspacePath || defaultWorkspacePath;
        const hasEffectiveWorkspace =
          typeof effectiveWorkspacePath === 'string' &&
          Boolean(effectiveWorkspacePath.trim());
        const authorization = hasEffectiveWorkspace
          ? resolveRunExecutionAuth(run, { workspacePath: effectiveWorkspacePath })
          : {
              ok: false,
              code: 'WORKSPACE_REQUIRED',
              reason:
                '运行未绑定工作区，且核心未提供默认工作区，拒绝执行与验收。',
              permissionMode: null,
            };
        if (!authorization.ok) {
          if (isDirectGoal) {
            return stopBlocked(
              runId,
              run,
              'authorization_required',
              authorization.reason,
              {
                minimalNext: '确认当前工作区与权限设置后，点击继续推进目标。',
              }
            );
          }
          store.updateRunIf(runId, (current) => current.status === 'running', {
            status: 'pending_approval',
            goal: { ...run.goal, status: 'pending_approval' },
            stopReason: makeStopReason(
              'authorization_required',
              authorization.reason,
              {
                completed: taskTitles(run.plan?.tasks, 'completed'),
                remaining: taskTitles(run.plan?.tasks, [
                  'pending',
                  'running',
                  'failed',
                ]),
                minimalNext:
                  '核对计划版本、权限模式、验收标准和工作区绑定后重新批准执行。',
              }
            ),
          });
          return false;
        }

        const tasks = run.plan.tasks || [];
        if (tasks.some((task) => task.action?.effect === 'unknown') ||
            (run.verificationActions || []).some((action) => action.effect === 'unknown')) {
          return stopBlocked(runId, run, 'effect_unknown', '步骤执行结果未知，不能自动重试。', {
            minimalNext: '核对实际效果，确认已发生或未发生后再继续。',
          });
        }
        const next = findNextTask(tasks);
        if (!next) {
          if (tasks.some((task) => task.status === 'pending')) {
            return stopBlocked(
              runId,
              run,
              'dependency_blocked',
              '存在无法推进的步骤：依赖未完成、失败或被取消。',
              { minimalNext: '修改计划中的失败步骤或依赖关系后重新批准执行。' }
            );
          }
          const unfinished = tasks.filter((task) =>
            ['failed', 'cancelled'].includes(task.status)
          );
          if (unfinished.length > 0) {
            return stopBlocked(
              runId,
              run,
              'step_failed',
              `存在失败或被取消的步骤：${unfinished
                .map((task) => task.title)
                .join('、')}。未完成步骤不会进入完成判定。`,
              {
                remaining: unfinished.map((task) => task.title),
                minimalNext: '重置失败步骤或修改计划后重新批准执行。',
              }
            );
          }
          // T003-3: Before entering Goal verification, re-verify any persisted
          // delegation obligations against the authoritative handoff mailbox.
          // Unmet, failed, rejected, cancelled or stale obligations MUST block
          // the Run and never enter verification as passed.
          if (typeof verifyDelegationObligations === 'function') {
            const preVerifyCheck = await verifyDelegationObligations(run, {
              phase: 'before_verification',
              control,
            });
            if (preVerifyCheck?.runPatch && typeof preVerifyCheck.runPatch === 'object') {
              store.updateRunIf(
                runId,
                (curr) => curr.status === 'running',
                preVerifyCheck.runPatch
              );
            }
            if (preVerifyCheck && preVerifyCheck.ok === false) {
              const refreshed = store.getRun(runId) || run;
              return stopBlocked(
                runId,
                refreshed,
                preVerifyCheck.code || 'delegation_unmet',
                preVerifyCheck.message || '受托子任务未取得有效权威结果，拒绝标记目标完成。',
                {
                  minimalNext:
                    preVerifyCheck.minimalNext ||
                    '检查跨 Profile 委派状态，取得目标 Profile 的有效执行结果后继续。',
                  details: preVerifyCheck.details,
                }
              );
            }
          }
          // Await verification inside the try/finally: the active control must
          // remain reachable so a planning pause can abort the in-flight
          // verifier and finalize the run as paused instead of completed.
          // When Goal self-correction creates a remediation subtask, loop back
          // to execute the fix and re-verify.
          const verifyOutcome = await runVerification(runId, control);
          if (verifyOutcome === 'remediate') continue;
          return Boolean(verifyOutcome);
        }

        // `ask` requires a human confirmation for every tool call. Headless
        // execution has no approval channel, so dispatch nothing and park the
        // run in an explainable, recoverable blocked state. Clearing the
        // approval forces the user to re-approve with smart/full (or run the
        // remaining steps interactively) instead of resuming silently.
        if (authorization.permissionMode === 'ask') {
          const message = isDirectGoal
            ? '当前权限模式为「请求批准 (ask)」，后台自动推进无法逐工具弹窗确认，未派发后续步骤。'
            : 'ask 权限模式要求每一步工具调用都经人工确认；无人值守执行没有审批通道，未派发后续步骤。';
          const askBlocked = store.updateRunIf(runId, (current) => current.status === 'running', {
            status: 'blocked',
            error: message,
            ...(isDirectGoal
              ? {}
              : { approvedPlanVersion: null, authorization: null }),
            goal: {
              ...run.goal,
              status: 'blocked',
              progress: computeGoalProgress(run),
            },
            stopReason: makeStopReason('interactive_approval_required', message, {
              completed: taskTitles(tasks, 'completed'),
              verified: (run.verification?.checks || [])
                .filter((check) => check.status === 'passed')
                .map((check) => check.description),
              remaining: taskTitles(tasks, ['pending', 'running', 'failed']),
              minimalNext: isDirectGoal
                ? '请在输入框左下角切换为「智能批准」或「完全访问」后点击继续，或在聊天中逐步协作完成。'
                : '请选择 smart 或 full 权限模式并重新批准该计划；或在交互界面手动执行剩余步骤。',
            }),
          });
          if (askBlocked) {
            emitRunEvent(askBlocked, {
              type: 'run_status',
              phase: 'lifecycle',
              status: 'blocked',
              reason: message,
              stopReasonCode: 'interactive_approval_required',
              minimalNext: askBlocked.stopReason?.minimalNext || '',
              steps: stepsSnapshot(askBlocked.plan?.tasks),
            });
          }
          return false;
        }

        // T003-3: Unified Profile duty admission gate before dispatching any
        // business step or consuming step budgets. Fails closed on invalid
        // Profile, out-of-scope (`handoff_required`), or unclear (`clarify_required`)
        // goals, and persists/reconciles any server-side delegation obligation.
        let dutyPromptPrefix = '';
        let runForDispatch = run;
        if (typeof checkDutyAdmission === 'function') {
          const dutyGate = await checkDutyAdmission(run, {
            nextTask: next,
            control,
          });
          if (control.stopReason || dutyGate?.cancelled) {
            finalizeStop(runId, control.stopReason || 'paused', control.stopCause);
            return true;
          }
          if (dutyGate?.runPatch && typeof dutyGate.runPatch === 'object') {
            const patched = store.updateRunIf(
              runId,
              (curr) => curr.status === 'running',
              dutyGate.runPatch
            );
            if (patched) runForDispatch = patched;
          }
          if (!dutyGate || dutyGate.allowed !== true) {
            const refreshed = store.getRun(runId) || runForDispatch;
            return stopBlocked(
              runId,
              refreshed,
              dutyGate?.code || 'duty_handoff_required',
              dutyGate?.message || '当前 Profile 职责准入未通过，已阻止进入业务执行。',
              {
                minimalNext:
                  dutyGate?.minimalNext ||
                  '请明确授权合法目标 Profile 进行委派、补充澄清信息，或切换到对应职责 Profile 处理。',
                details: dutyGate?.details,
              }
            );
          }
          if (typeof dutyGate.promptPrefix === 'string' && dutyGate.promptPrefix.trim()) {
            dutyPromptPrefix = dutyGate.promptPrefix.trim();
          }
        }

        // Budgets only gate starting another model-backed step. If every step
        // is finished, verification must still run even when the last model
        // call consumed the remaining budget.
        const budget = runForDispatch.budget || {};
        const usage = runForDispatch.usage || {};
        const startedAt = Date.parse(usage.startedAt || runForDispatch.createdAt) || now();
        const lastProgressAt = Date.parse(usage.lastProgressAt || usage.startedAt || runForDispatch.createdAt) || startedAt;

        if (Number(usage.modelCalls || 0) >= Number(budget.maxModelCalls ?? 40)) {
          return stopBlocked(
            runId,
            run,
            'budget_model_calls',
            `模型调用预算已用尽（${usage.modelCalls}/${budget.maxModelCalls}），目标未完成。`,
            { minimalNext: '提高预算或缩小目标范围后重新批准执行。' }
          );
        }
        if (budget.maxWallClockMs && now() - startedAt > budget.maxWallClockMs) {
          return stopBlocked(
            runId,
            run,
            'budget_wall_clock',
            '执行时间超出预算，目标未完成。',
            { minimalNext: '提高时间预算或拆分目标后重新批准执行。' }
          );
        }
        if (
          budget.maxNoProgressMs &&
          now() - lastProgressAt > budget.maxNoProgressMs
        ) {
          return stopBlocked(
            runId,
            run,
            'no_progress',
            '连续无有效进展，已停止自动执行。',
            { minimalNext: '检查阻塞原因并调整计划后重新批准执行。' }
          );
        }
        if (
          Number(usage.consecutiveFailures || 0) >=
          Number(budget.maxConsecutiveFailures ?? 3)
        ) {
          return stopBlocked(
            runId,
            run,
            'no_progress',
            `连续失败达到上限（${usage.consecutiveFailures}/${budget.maxConsecutiveFailures}），已停止自动执行。`,
            { minimalNext: '查看反思记录，调整方法或计划后重新批准执行。' }
          );
        }

        const dispatchedPlanVersion = Number(run.plan.version || 1);
        const dispatchedGoalVersion = Number(run.goal?.version || 1);
        const attempt = Number(next.attempts || 0) + 1;
        const startedAtIso = iso();
        const actionId = `action-${runId}-${next.id}-${attempt}-${now()}`;
        const runningTasks = tasks.map((task) =>
          task.id === next.id
            ? {
                ...task,
                status: 'running',
                attempts: attempt,
                error: null,
                action: {
                  id: actionId,
                  status: 'running',
                  effect: 'not_started',
                  attempt,
                  startedAt: startedAtIso,
                },
              }
            : task
        );
        const current = store.updateRunIf(
          runId,
          (latestRun) =>
            latestRun.status === 'running' &&
            Number(latestRun.plan?.version || 1) === dispatchedPlanVersion &&
            Number(latestRun.goal?.version || 1) === dispatchedGoalVersion,
          {
            plan: { ...run.plan, tasks: runningTasks },
            usage: {
              ...usage,
              modelCalls: Number(usage.modelCalls || 0) + 1,
              startedAt: usage.startedAt || startedAtIso,
              lastProgressAt: usage.lastProgressAt || startedAtIso,
            },
          }
        );
        if (!current) return false;

        const previousReflection = [...(current.reflections || [])]
          .reverse()
          .find((reflection) => reflection.taskId === next.id);
        const completedTasks = runningTasks.filter((task) => task.status === 'completed');
        const roundIndex = completedTasks.length + 1;
        let sessionContext = '';
        if (typeof getSessionContext === 'function') {
          try {
            sessionContext = String((await getSessionContext(current)) || '').trim();
          } catch {}
        }
        const basePrompt = buildTaskPrompt(
          current,
          next,
          completedTasks,
          previousReflection,
          sessionContext
        );
        const prompt = dutyPromptPrefix ? `${dutyPromptPrefix}\n\n${basePrompt}` : basePrompt;

        emitRunEvent(current, {
          type: 'task_start',
          phase: 'executing',
          round: roundIndex,
          attempt,
          actionId,
          taskId: next.id,
          taskTitle: next.title,
          totalSteps: runningTasks.length,
          completedSteps: completedTasks.length,
          steps: stepsSnapshot(runningTasks),
        });
        emitRunEvent(current, {
          type: 'phase_summary',
          phase: 'executing',
          round: roundIndex,
          taskId: next.id,
          taskTitle: next.title,
          summary: `第 ${roundIndex}/${runningTasks.length} 步：${next.title}${attempt > 1 ? `（第 ${attempt} 次尝试）` : ''}`,
          steps: stepsSnapshot(runningTasks),
        });

        // Persist the uncertainty before handing control to the opaque engine.
        // A crash after this write is conservative even if dispatch never happened.
        const dispatched = store.updateRunIf(runId, (live) =>
          live.status === 'running' && !control.stopReason &&
          Number(live.plan?.version || 1) === dispatchedPlanVersion &&
          Number(live.goal?.version || 1) === dispatchedGoalVersion &&
          (live.plan?.tasks || []).some((task) => task.id === next.id && task.action?.id === actionId),
          { plan: { ...current.plan, tasks: runningTasks.map((task) => task.id !== next.id ? task : {
            ...task, action: { ...task.action, effect: 'unknown' },
          }) } });
        if (!dispatched) {
          if (control.stopReason) finalizeStop(runId, control.stopReason, control.stopCause);
          return false;
        }
        let result;
        try {
          result = await runTask(prompt, {
            run: current,
            task: next,
            control,
            attempt,
            round: roundIndex,
            actionId,
          });
        } catch (error) {
          result = { text: '', error: truncate(error?.message || error, 2000) };
        }

        const latest = store.getRun(runId);
        if (!latest) return false;

        if (result?.cancelled || control.stopReason || latest.status === 'cancelled') {
          const reason =
            control.stopReason ||
            result?.cancelReason ||
            (latest.status === 'cancelled' ? 'cancelled' : 'paused');
          finalizeStop(runId, reason, control?.stopCause);
          return true;
        }

        // Guard against stale/late results after a concurrent pause, plan edit,
        // or goal modification: never clobber a newer version or non-running run.
        if (latest.status !== 'running') {
          return false;
        }
        const isDirectGoalLatest =
          latest.mode === 'goal' && Boolean(latest.goalExecutionScope);
        const versionChangedInFlight =
          Number(latest.plan?.version || 1) !== dispatchedPlanVersion ||
          Number(latest.goal?.version || 1) !== dispatchedGoalVersion ||
          (!isDirectGoalLatest &&
            Number(latest.plan?.version || 1) !== Number(latest.approvedPlanVersion));
        if (versionChangedInFlight) {
          // For conversational Goals, silently discard the stale task result
          // so old work never overwrites the newly edited Goal or kicks it
          // back to a manual approval screen.
          if (isDirectGoalLatest) {
            return true;
          }
          store.updateRunIf(runId, (curr) => curr.status === 'running', {
            status: 'pending_approval',
            goal: { ...latest.goal, status: 'pending_approval' },
            stopReason: makeStopReason(
              'reapproval_required',
              '执行期间计划或目标已更新，已丢弃旧版本步骤结果，需要重新批准后继续。',
              {
                completed: taskTitles(latest.plan?.tasks, 'completed'),
                remaining: taskTitles(latest.plan?.tasks, ['pending', 'failed']),
                minimalNext: '核对新计划版本并重新批准执行。',
              }
            ),
          });
          return true;
        }

        let postDelegationBlock = null;
        if (!result?.error && typeof verifyDelegationObligations === 'function') {
          const postCheck = await verifyDelegationObligations(latest, {
            phase: 'after_task',
            task: next,
            result,
            control,
          });
          if (postCheck?.runPatch && typeof postCheck.runPatch === 'object') {
            store.updateRunIf(
              runId,
              (curr) => curr.status === 'running',
              postCheck.runPatch
            );
          }
          if (postCheck && postCheck.ok === false) {
            postDelegationBlock = postCheck;
          }
        }

        const latestAfterDelegation = postDelegationBlock
          ? store.getRun(runId) || latest
          : latest;

        if (postDelegationBlock) {
          const finishedAtBlock = iso();
          const blockedTasks = (latestAfterDelegation.plan?.tasks || []).map((task) => {
            if (task.id !== next.id) return task;
            return {
              ...task,
              status: 'failed',
              output: String(result?.text || task.output || '').slice(-4000),
              error: truncate(postDelegationBlock.message || '委派子任务未满足完成约束', 2000),
              needsRecheck: true,
              action: {
                ...(task.action || {}),
                status: 'failed',
                finishedAt: finishedAtBlock,
                note: truncate(postDelegationBlock.code || 'delegation_unmet', 120),
              },
            };
          });
          const blockLog = appendExecutionLog(latestAfterDelegation.executionLog, {
            phase: 'delegation',
            outcome: 'blocked',
            taskId: next.id,
            taskTitle: next.title,
            summary: truncate(postDelegationBlock.message || '跨 Profile 委派未完成，阻止标记步骤完成', 400),
          });
          const matchesBlockedRun = (curr) =>
            curr.status === 'running' &&
            Number(curr.plan?.version || 1) === dispatchedPlanVersion &&
            Number(curr.goal?.version || 1) === dispatchedGoalVersion &&
            (curr.plan?.tasks || []).some((t) => t.id === next.id && t.action?.id === actionId);
          const delegationBlockedRun = store.updateRunIf(runId, matchesBlockedRun, {
            plan: { ...latestAfterDelegation.plan, tasks: blockedTasks },
            executionLog: blockLog,
            status: 'blocked',
            error: truncate(postDelegationBlock.message || '跨 Profile 委派未完成', 2000),
            goal: {
              ...latestAfterDelegation.goal,
              status: 'blocked',
              progress: computeGoalProgress(latestAfterDelegation),
            },
            stopReason: makeStopReason(
              postDelegationBlock.code || 'delegation_failed',
              postDelegationBlock.message || '受托目标 Profile 未完成委派子任务，目标不能标为完成。',
              {
                completed: taskTitles(blockedTasks, 'completed'),
                verified: (latestAfterDelegation.verification?.checks || [])
                  .filter((check) => check.status === 'passed')
                  .map((check) => check.description),
                remaining: taskTitles(blockedTasks, ['pending', 'failed']),
                minimalNext:
                  postDelegationBlock.minimalNext ||
                  '查看受托目标 Profile 的真实失败/拒单/澄清原因，补充条件或调整授权后恢复。',
                details: postDelegationBlock.details,
              }
            ),
          });
          if (delegationBlockedRun) {
            emitRunEvent(delegationBlockedRun, {
              type: 'run_status',
              phase: 'lifecycle',
              status: 'blocked',
              reason: delegationBlockedRun.stopReason?.message || '',
              stopReasonCode: delegationBlockedRun.stopReason?.code || 'delegation_failed',
              minimalNext: delegationBlockedRun.stopReason?.minimalNext || '',
              steps: stepsSnapshot(delegationBlockedRun.plan?.tasks),
            });
          }
          return false;
        }

        const failed = Boolean(result?.error);
        const maxAttempts =
          Math.max(
            0,
            Number(next.maxRetries ?? latest.budget?.maxRetries ?? 2)
          ) + 1;
        // This is host-supplied structured evidence, never model text.
        const safeToRetry = ['not_dispatched', 'read_only'].includes(result?.effectEvidence?.kind);
        const effectUnknown = failed && !safeToRetry;
        const canRetry = failed && safeToRetry && attempt < maxAttempts;
        const finishedAt = iso();
        const updatedTasks = (latest.plan?.tasks || []).map((task) => {
          if (task.id !== next.id) return task;
          return {
            ...task,
            status: failed ? (canRetry ? 'pending' : 'failed') : 'completed',
            output: String(result?.text || task.output || '').slice(-4000),
            error: failed ? truncate(result.error, 2000) : null,
            needsRecheck: false,
            action: {
              ...(task.action || {}),
              status: failed ? 'failed' : 'completed',
              effect: effectUnknown ? 'unknown' : failed ? result.effectEvidence.kind : 'confirmed',
              finishedAt,
              note: failed
                ? canRetry
                  ? `第 ${attempt} 次尝试失败，将重试`
                  : effectUnknown ? '结果未知，等待核对' : '达到尝试上限'
                : '步骤完成',
            },
          };
        });
        const usageAfter = {
          ...(latest.usage || {}),
          retries:
            Number(latest.usage?.retries || 0) + (failed && canRetry ? 1 : 0),
          consecutiveFailures: failed
            ? Number(latest.usage?.consecutiveFailures || 0) + 1
            : 0,
          startedAt: latest.usage?.startedAt || startedAtIso,
          lastProgressAt: failed
            ? latest.usage?.lastProgressAt || startedAtIso
            : finishedAt,
        };
        let reflections = Array.isArray(latest.reflections) ? latest.reflections : [];
        if (failed) {
          reflections = [
            ...reflections,
            buildReflection({
              trigger: 'task_failure',
              task: next,
              actual: result.error,
              correction: canRetry
                ? `有限重试（下一次为第 ${attempt + 1}/${maxAttempts} 次尝试）`
                : '达到尝试上限，停止自动执行',
              next: canRetry
                ? `带失败原因重试步骤「${next.title}」`
                : '等待用户补充条件、修改计划或调整预算',
            }),
          ];
        } else {
          let rechecked = false;
          reflections = reflections.map((reflection) => {
            if (!rechecked && reflection.taskId === next.id && !reflection.recheck) {
              rechecked = true;
              return {
                ...reflection,
                recheck: '通过：后续尝试完成该步骤',
              };
            }
            return reflection;
          });
        }

        const discoveredTasks =
          !failed && latest.mode === 'goal'
            ? extractDiscoveredTasks(result, updatedTasks, next)
            : [];
        const tasksWithDiscovered =
          discoveredTasks.length > 0
            ? [
                ...updatedTasks.map((task) =>
                  task.status === 'pending' && (task.dependsOn || []).includes(next.id)
                    ? { ...task, dependsOn: [...task.dependsOn, ...discoveredTasks.map((item) => item.id)] }
                    : task
                ),
                ...discoveredTasks,
              ]
            : updatedTasks;
        const planVersionChanged =
          !isDirectGoalLatest &&
          latest.plan?.version !== latest.approvedPlanVersion;
        const completedCountAfter = tasksWithDiscovered.filter((t) => t.status === 'completed').length;
        const executionLog = appendExecutionLog(latest.executionLog, {
          phase: next.origin === 'self_correction' ? 'self_correction' : 'task',
          outcome: failed ? (canRetry ? 'retry' : 'failed') : 'completed',
          taskId: next.id,
          taskTitle: next.title,
          checkpointId: !failed ? actionId : undefined,
          summary: failed
            ? truncate(`步骤失败（第 ${attempt}/${maxAttempts} 次）：${result.error}`, 360)
            : discoveredTasks.length > 0
              ? `步骤完成，并动态补充 ${discoveredTasks.length} 项子任务：${discoveredTasks.map((t) => t.title).join('、')}`
              : truncate(result?.text || '步骤完成', 300),
        });
        const patch = {
          plan: { ...latest.plan, tasks: tasksWithDiscovered },
          usage: usageAfter,
          reflections,
          executionLog,
          ...(!failed
            ? {
                lastCheckpoint: {
                  at: finishedAt,
                  actionId,
                  taskId: next.id,
                  taskTitle: next.title,
                  planVersion: dispatchedPlanVersion,
                  goalVersion: dispatchedGoalVersion,
                  completedCount: completedCountAfter,
                  totalCount: tasksWithDiscovered.length,
                },
              }
            : {}),
        };

        const matchesDispatchedRun = (curr) =>
          curr.status === 'running' &&
          Number(curr.plan?.version || 1) === dispatchedPlanVersion &&
          Number(curr.goal?.version || 1) === dispatchedGoalVersion &&
          (curr.plan?.tasks || []).some((t) => t.id === next.id && t.action?.id === actionId);

        if (failed && !canRetry) {
          const failedTaskRun = store.updateRunIf(runId, matchesDispatchedRun, {
            ...patch,
            status: 'blocked',
            error: truncate(result.error || '任务执行失败', 2000),
            goal: {
              ...latest.goal,
              status: 'blocked',
              progress: computeGoalProgress(latest),
            },
            stopReason: makeStopReason(
              effectUnknown ? 'effect_unknown' : 'task_failed',
              effectUnknown ? `步骤「${next.title}」执行结果未知，等待核对。` : `步骤「${next.title}」失败且已达到尝试上限。`,
              {
                completed: taskTitles(updatedTasks, 'completed'),
                verified: (latest.verification?.checks || [])
                  .filter((check) => check.status === 'passed')
                  .map((check) => check.description),
                remaining: taskTitles(updatedTasks, ['pending', 'failed']),
                minimalNext:
                  effectUnknown ? '核对实际效果，确认已发生或未发生后再继续。' : '查看反思记录与失败证据，补充条件或修改计划后重新批准执行。',
              }
            ),
          });
          if (failedTaskRun) {
            emitRunEvent(failedTaskRun, {
              type: 'task_finish',
              phase: 'executing',
              round: roundIndex,
              attempt,
              actionId,
              taskId: next.id,
              taskTitle: next.title,
              status: 'failed',
              error: truncate(result.error || '任务执行失败', 600),
              steps: stepsSnapshot(failedTaskRun.plan?.tasks),
            });
            emitRunEvent(failedTaskRun, {
              type: 'run_status',
              phase: 'lifecycle',
              status: 'blocked',
              reason: failedTaskRun.stopReason?.message || '',
              stopReasonCode: effectUnknown ? 'effect_unknown' : 'task_failed',
              minimalNext: failedTaskRun.stopReason?.minimalNext || '',
              steps: stepsSnapshot(failedTaskRun.plan?.tasks),
            });
          }
          return true;
        }

        if (planVersionChanged) {
          store.updateRunIf(runId, matchesDispatchedRun, {
            ...patch,
            status: 'pending_approval',
            goal: { ...latest.goal, status: 'pending_approval' },
            stopReason: makeStopReason(
              'reapproval_required',
              '执行期间计划被修改，需要重新批准后继续。',
              {
                completed: taskTitles(updatedTasks, 'completed'),
                remaining: taskTitles(updatedTasks, ['pending', 'failed']),
                minimalNext: '核对新计划版本并重新批准执行。',
              }
            ),
          });
          return true;
        }

        // Strict version + status + actionId guard: never overwrite a paused,
        // cancelled, or newly edited plan/goal with a stale step completion.
        const savedStep = store.updateRunIf(runId, matchesDispatchedRun, patch);
        if (savedStep) {
          emitRunEvent(savedStep, {
            type: 'task_finish',
            phase: 'executing',
            round: roundIndex,
            attempt,
            actionId,
            taskId: next.id,
            taskTitle: next.title,
            status: failed ? 'retry' : 'completed',
            error: failed ? truncate(result.error, 600) : null,
            discoveredCount: discoveredTasks.length,
            completedSteps: completedCountAfter,
            totalSteps: tasksWithDiscovered.length,
            steps: stepsSnapshot(tasksWithDiscovered),
          });
        }
      }
    } catch (error) {
      // A filesystem/permission/parser failure must not escape as an
      // unhandled rejection; leave the run in an explicit blocked state.
      try {
        const latest = store.getRun(runId);
        const erroredRun = store.updateRunIf(
          runId,
          (current) => current.status === 'running',
          {
            status: 'blocked',
            error: `执行器异常：${error?.message || error}`,
            goal: {
              ...(latest?.goal || {}),
              status: 'blocked',
              progress: computeGoalProgress(latest || {}),
            },
            stopReason: makeStopReason(
              'executor_error',
              `执行器异常：${error?.message || error}`,
              {
                completed: taskTitles(latest?.plan?.tasks, 'completed'),
                remaining: taskTitles(latest?.plan?.tasks, [
                  'pending',
                  'running',
                  'failed',
                ]),
                minimalNext: '查看错误日志，修复环境后恢复或修改计划。',
              }
            ),
          }
        );
        if (erroredRun) {
          emitRunEvent(erroredRun, {
            type: 'run_status',
            phase: 'lifecycle',
            status: 'blocked',
            reason: erroredRun.stopReason?.message || '',
            stopReasonCode: 'executor_error',
            minimalNext: erroredRun.stopReason?.minimalNext || '',
            steps: stepsSnapshot(erroredRun.plan?.tasks),
          });
        }
      } catch {}
      return false;
    } finally {
      active.delete(runId);
      resolveDone?.();
    }
  }

  return { execute, requestStop, isActive, waitForIdle, hasActive: () => active.size > 0 };
}
