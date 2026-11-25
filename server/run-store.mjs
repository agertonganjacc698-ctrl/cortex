import { readJsonState, writeJsonState } from './json-state-io.mjs';
import path from 'node:path';
import {
  normalizeCriteria,
  normalizeSubgoalText,
  normalizeSubgoals,
  normalizePermissionMode,
  MAX_SUBGOALS,
} from './run-verifier.mjs';
import { normalizeTraceMeta } from './trace-context.mjs';

export { normalizeSubgoals, MAX_SUBGOALS };

export const DEFAULT_BUDGET = Object.freeze({
  maxModelCalls: 40,
  maxRetries: 2,
  maxConsecutiveFailures: 3,
  maxCorrectionCycles: 2,
  maxWallClockMs: 45 * 60 * 1000,
  maxNoProgressMs: 15 * 60 * 1000,
});

export const CONTRACT_FIELD_MAX = 2000;
/** Top-level provenance id: bounded, printable, single-line only. */
export const SOURCE_MESSAGE_ID_MAX = 200;

/**
 * A chat message id is provenance, not execution input. Only an explicit,
 * trimmed, bounded string without control characters is persisted; everything
 * else is omitted so legacy/imported records keep their exact old shape.
 */
function normalizeSourceMessageId(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > SOURCE_MESSAGE_ID_MAX) return '';
  if (/[\u0000-\u001f\u007f-\u009f]/.test(trimmed)) return '';
  return trimmed;
}
/**
 * Completion contract fields in canonical order. Input accepts camelCase and
 * the snake_case alias `stop_when`; persisted/rendered output is always
 * camelCase. Each field accepts a string or an array of strings (arrays are
 * joined with "\n"); unknown keys and non-string values are ignored, and a
 * contract with no valid field becomes null.
 */
export const CONTRACT_FIELDS = Object.freeze([
  'outcome',
  'verification',
  'constraints',
  'boundaries',
  'stopWhen',
]);

const CONTRACT_INPUT_KEYS = Object.freeze({
  outcome: 'outcome',
  verification: 'verification',
  constraints: 'constraints',
  boundaries: 'boundaries',
  stopWhen: 'stopWhen',
  stop_when: 'stopWhen',
});

const CONTRACT_LABELS = Object.freeze({
  outcome: 'Outcome（结果）',
  verification: 'Verification（验证方式）',
  constraints: 'Constraints（约束）',
  boundaries: 'Boundaries（边界）',
  stopWhen: 'Stop when blocked（阻塞条件）',
});

/**
 * Strict validation for the explicit approval transaction. Approval must name
 * the exact plan version being approved and an explicit permission mode; a
 * bodyless/partial request is invalid input and never falls back to the
 * current plan version or the global approval-mode setting.
 *
 * A valid request that targets a version other than `expectedPlanVersion` is a
 * stale-plan conflict (409 at the HTTP layer) rather than bad input.
 */
export function validateApprovalInput(body, expectedPlanVersion) {
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    body.__invalidJson === true
  ) {
    return { ok: false, code: 'invalid_input', error: '请求体必须是 JSON 对象' };
  }
  const planVersion = body.planVersion;
  if (
    typeof planVersion !== 'number' ||
    !Number.isInteger(planVersion) ||
    planVersion <= 0
  ) {
    return {
      ok: false,
      code: 'invalid_input',
      error: 'planVersion 必须是正整数',
    };
  }
  const permissionMode = normalizePermissionMode(body.permissionMode);
  if (!permissionMode) {
    return {
      ok: false,
      code: 'invalid_input',
      error: 'permissionMode 必须是 ask、smart 或 full',
    };
  }
  const expected = Number(expectedPlanVersion);
  if (!Number.isInteger(expected) || expected <= 0 || planVersion !== expected) {
    return {
      ok: false,
      code: 'stale_plan',
      error: '计划已更新，请刷新后重新批准',
    };
  }
  return { ok: true, planVersion, permissionMode };
}

function normalizeContractValue(value) {
  let text = '';
  if (typeof value === 'string') {
    text = value;
  } else if (Array.isArray(value)) {
    text = value
      .filter((item) => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean)
      .join('\n');
  } else {
    // Invalid types are ignored rather than stringified ("[object Object]").
    return '';
  }
  return text.trim().slice(0, CONTRACT_FIELD_MAX);
}

export function normalizeContract(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const contract = {};
  for (const [key, value] of Object.entries(raw)) {
    const field = CONTRACT_INPUT_KEYS[key];
    if (!field) continue;
    // If both spellings are supplied, canonical camelCase wins regardless of
    // object key order.
    if (
      field === 'stopWhen' &&
      key === 'stop_when' &&
      Object.prototype.hasOwnProperty.call(raw, 'stopWhen')
    ) {
      continue;
    }
    const text = normalizeContractValue(value);
    if (text) contract[field] = text;
  }
  return Object.keys(contract).length > 0 ? contract : null;
}

/**
 * Render a deterministic completion-contract block for planner/worker prompts.
 * Returns '' when no contract is configured, so existing prompt behavior is
 * unchanged for runs without a contract.
 */
export function renderContractBlock(contract) {
  const normalized = normalizeContract(contract);
  if (!normalized) return '';
  const lines = CONTRACT_FIELDS.filter((field) => normalized[field]).map(
    (field) => {
      const value = normalized[field]
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .join('；');
      return `- ${CONTRACT_LABELS[field]}：${value}`;
    }
  );
  if (lines.length === 0) return '';
  return ['完成契约（Completion Contract）：', ...lines].join('\n');
}

export const TERMINAL_STATUSES = new Set([
  'completed',
  'failed',
  'blocked',
  'cancelled',
  'awaiting_review',
]);

// Subgoals may be appended while a run is paused/blocked/awaiting review or
// even mid-flight (the new plan version forces re-approval), but never after a
// hard terminal state.
const SUBGOAL_REJECTED_STATUSES = new Set(['completed', 'cancelled', 'failed']);

function iso() {
  return new Date().toISOString();
}

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

export function sanitizeBudget(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const number = (value, fallback, min, max) => {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(parsed)));
  };
  return {
    maxModelCalls: number(input.maxModelCalls, DEFAULT_BUDGET.maxModelCalls, 1, 500),
    maxRetries: number(input.maxRetries, DEFAULT_BUDGET.maxRetries, 0, 3),
    maxConsecutiveFailures: number(
      input.maxConsecutiveFailures,
      DEFAULT_BUDGET.maxConsecutiveFailures,
      1,
      20
    ),
    maxCorrectionCycles: number(
      input.maxCorrectionCycles,
      DEFAULT_BUDGET.maxCorrectionCycles,
      0,
      5
    ),
    maxWallClockMs: number(
      input.maxWallClockMs,
      DEFAULT_BUDGET.maxWallClockMs,
      60_000,
      24 * 60 * 60 * 1000
    ),
    maxNoProgressMs: number(
      input.maxNoProgressMs,
      DEFAULT_BUDGET.maxNoProgressMs,
      60_000,
      24 * 60 * 60 * 1000
    ),
  };
}

export function fallbackTasks(prompt) {
  return [
    {
      id: 'task-1',
      title: '分析目标与约束',
      description: `分析任务目标、边界与约束：${prompt}`,
      agentRole: 'planner',
      dependsOn: [],
      status: 'pending',
      attempts: 0,
      maxRetries: 1,
      expectedArtifact: '目标、范围、约束与关键假设的书面分析',
    },
    {
      id: 'task-2',
      title: '执行任务',
      description: `按分析结果执行：${prompt}`,
      agentRole: 'worker',
      dependsOn: ['task-1'],
      status: 'pending',
      attempts: 0,
      maxRetries: 2,
      expectedArtifact: '可读取的产物或可核对的结果',
    },
    {
      id: 'task-3',
      title: '整理验收证据',
      description: '整理执行结果、产物路径、验证命令与结果、遗留问题。',
      agentRole: 'reviewer',
      dependsOn: ['task-2'],
      status: 'pending',
      attempts: 0,
      maxRetries: 1,
      expectedArtifact: '验收证据清单',
    },
  ];
}

export function normalizeTaskPriority(value) {
  if (value === 'high' || value === 'p0' || value === 'p1' || value === 1) return 'high';
  if (value === 'low' || value === 'p3' || value === 3) return 'low';
  return 'medium';
}

export function normalizeStringList(value, maxItems = 12, maxLen = 400) {
  if (!Array.isArray(value)) {
    if (typeof value === 'string' && value.trim()) {
      return value
        .split(/\r?\n/)
        .map((line) => line.replace(/^[-*•\d.)\s]+/, '').trim())
        .filter(Boolean)
        .slice(0, maxItems)
        .map((item) => item.slice(0, maxLen));
    }
    return [];
  }
  return value
    .map((item) => String(item || '').trim())
    .filter(Boolean)
    .slice(0, maxItems)
    .map((item) => item.slice(0, maxLen));
}

export function normalizeGoalAnalysis(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const currentCompletion = String(raw.currentCompletion || raw.summary || '').trim().slice(0, 1000);
  const existingItems = normalizeStringList(raw.existingItems ?? raw.completed ?? raw.existing, 12, 400);
  const missingItems = normalizeStringList(raw.missingItems ?? raw.missing ?? raw.gaps, 12, 400);
  const knownIssues = normalizeStringList(raw.knownIssues ?? raw.bugs ?? raw.issues, 12, 400);
  const blockers = normalizeStringList(raw.blockers ?? raw.dependencies, 10, 400);
  if (
    !currentCompletion &&
    existingItems.length === 0 &&
    missingItems.length === 0 &&
    knownIssues.length === 0 &&
    blockers.length === 0
  ) {
    return null;
  }
  return {
    currentCompletion,
    existingItems,
    missingItems,
    knownIssues,
    blockers,
    analyzedAt: String(raw.analyzedAt || iso()),
  };
}

export function appendExecutionLog(existing, entry) {
  const list = Array.isArray(existing) ? existing : [];
  const normalized = {
    id: entry?.id || `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    at: entry?.at || iso(),
    phase: String(entry?.phase || 'execution').slice(0, 40),
    outcome: String(entry?.outcome || 'info').slice(0, 40),
    taskId: entry?.taskId || null,
    taskTitle: String(entry?.taskTitle || '').slice(0, 160),
    summary: String(entry?.summary || '').slice(0, 500),
    ...(entry?.checkpointId ? { checkpointId: String(entry.checkpointId).slice(0, 120) } : {}),
  };
  return [...list, normalized].slice(-60);
}

/**
 * Re-evaluate remaining (non-completed) tasks after the Goal itself changes.
 * Completed tasks are preserved verbatim so already-finished work is never
 * blindly repeated; remaining pending/failed tasks are flagged for recheck
 * against the updated objective/constraints/scope before dispatch.
 */
export function reEvaluateRemainingTasks(existingTasks, updatedGoal, reason = '目标已更新') {
  const at = iso();
  const note = String(reason || '目标已更新，需按新目标核对剩余步骤').slice(0, 240);
  const goalDesc = String(updatedGoal?.objective || updatedGoal?.description || '').slice(0, 160);
  return (Array.isArray(existingTasks) ? existingTasks : []).map((task) => {
    if (task.status === 'completed') return task;
    if (task.status === 'cancelled') return task;
    return {
      ...task,
      status: 'pending',
      needsRecheck: true,
      error: null,
      reevaluatedAt: at,
      reevaluationNote: goalDesc ? `${note}（新目标：${goalDesc}）` : note,
    };
  });
}

export const PLAN_STATES = Object.freeze({
  DRAFT: 'DRAFT',
  INVESTIGATING: 'INVESTIGATING',
  CLARIFYING: 'CLARIFYING',
  REVIEWING: 'REVIEWING',
  REVISING: 'REVISING',
  APPROVED: 'APPROVED',
  HANDED_OFF: 'HANDED_OFF',
  CANCELLED: 'CANCELLED',
});

const PLAN_TRANSITIONS = Object.freeze({
  DRAFT: new Set(['INVESTIGATING', 'REVIEWING', 'CANCELLED']),
  INVESTIGATING: new Set(['CLARIFYING', 'REVIEWING', 'DRAFT', 'CANCELLED']),
  CLARIFYING: new Set(['REVISING', 'REVIEWING', 'APPROVED', 'CANCELLED']),
  REVIEWING: new Set(['REVISING', 'CLARIFYING', 'REVIEWING', 'APPROVED', 'CANCELLED']),
  REVISING: new Set(['INVESTIGATING', 'CLARIFYING', 'REVIEWING', 'CANCELLED']),
  APPROVED: new Set(['HANDED_OFF', 'CANCELLED']),
  HANDED_OFF: new Set([]),
  CANCELLED: new Set([]),
});

export function canTransitionPlanState(fromState, toState) {
  const from = String(fromState || '').toUpperCase();
  const to = String(toState || '').toUpperCase();
  if (!PLAN_STATES[to]) return false;
  if (!from || !PLAN_TRANSITIONS[from]) return to === 'DRAFT' || to === 'INVESTIGATING';
  return PLAN_TRANSITIONS[from].has(to);
}

export function normalizePlanUnderstanding(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const problem = String(raw.problem || raw.coreProblem || '').trim().slice(0, 1000);
  const expectedResult = String(raw.expectedResult || raw.outcome || '').trim().slice(0, 1000);
  const modules = normalizeStringList(raw.modules, 12, 200);
  const knownConditions = normalizeStringList(raw.knownConditions, 12, 400);
  const constraints = normalizeStringList(raw.constraints, 12, 400);
  const ambiguities = normalizeStringList(raw.ambiguities, 10, 400);
  const conflicts = normalizeStringList(raw.conflicts, 10, 400);
  if (
    !problem &&
    !expectedResult &&
    modules.length === 0 &&
    knownConditions.length === 0 &&
    constraints.length === 0 &&
    ambiguities.length === 0 &&
    conflicts.length === 0
  ) {
    return null;
  }
  return {
    problem,
    expectedResult,
    modules,
    knownConditions,
    constraints,
    ambiguities,
    conflicts,
  };
}

export function normalizePlanInvestigation(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const checkedModules = normalizeStringList(raw.checkedModules ?? raw.inspected, 16, 240);
  const confirmedFacts = normalizeStringList(raw.confirmedFacts ?? raw.facts, 16, 500);
  const inferredConclusions = normalizeStringList(raw.inferredConclusions ?? raw.inferences, 12, 500);
  const unverifiedAssumptions = normalizeStringList(raw.unverifiedAssumptions ?? raw.assumptions, 12, 500);
  const needsUserDecision = normalizeStringList(raw.needsUserDecision ?? raw.decisions, 10, 400);
  if (
    checkedModules.length === 0 &&
    confirmedFacts.length === 0 &&
    inferredConclusions.length === 0 &&
    unverifiedAssumptions.length === 0 &&
    needsUserDecision.length === 0
  ) {
    return null;
  }
  return {
    checkedModules,
    confirmedFacts,
    inferredConclusions,
    unverifiedAssumptions,
    needsUserDecision,
    investigatedAt: String(raw.investigatedAt || iso()),
  };
}

export function normalizePlanDesign(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const approach = String(raw.approach || raw.architecture || '').trim().slice(0, 1500);
  const rationale = String(raw.rationale || raw.why || '').trim().slice(0, 1000);
  const reusedCapabilities = normalizeStringList(raw.reusedCapabilities ?? raw.reuse, 12, 300);
  const newModules = normalizeStringList(raw.newModules, 12, 300);
  const layerImpacts = normalizeStringList(raw.layerImpacts ?? raw.impacts, 10, 300);
  if (
    !approach &&
    !rationale &&
    reusedCapabilities.length === 0 &&
    newModules.length === 0 &&
    layerImpacts.length === 0
  ) {
    return null;
  }
  return {
    approach,
    rationale,
    reusedCapabilities,
    newModules,
    layerImpacts,
  };
}

export function normalizePlanRisks(raw) {
  if (!Array.isArray(raw)) return [];
  const allowedCategories = new Set([
    'technical',
    'data',
    'compatibility',
    'regression',
    'security',
    'rework',
  ]);
  const out = [];
  for (const item of raw.slice(0, 12)) {
    if (typeof item === 'string' && item.trim()) {
      out.push({
        category: 'technical',
        description: item.trim().slice(0, 400),
        mitigation: '',
      });
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const description = String(item.description || item.risk || '').trim().slice(0, 400);
    if (!description) continue;
    const rawCat = String(item.category || 'technical').trim().toLowerCase();
    out.push({
      category: allowedCategories.has(rawCat) ? rawCat : 'technical',
      description,
      mitigation: String(item.mitigation || item.action || '').trim().slice(0, 400),
    });
  }
  return out;
}

/**
 * Validate task dependency graph for cycles (DFS 3-color detection).
 * Returns `{ ok: true }` or `{ ok: false, cycle: string[], error: string }`.
 */
export function validatePlanDependencies(tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  const byId = new Map(list.map((t) => [t.id, t]));
  const color = new Map(); // 0=unvisited, 1=visiting, 2=visited
  const stack = [];
  const dfs = (id) => {
    color.set(id, 1);
    stack.push(id);
    const task = byId.get(id);
    for (const dep of Array.isArray(task?.dependsOn) ? task.dependsOn : []) {
      if (!byId.has(dep)) continue;
      const state = color.get(dep) || 0;
      if (state === 1) {
        const startIdx = stack.indexOf(dep);
        return [...stack.slice(startIdx), dep];
      }
      if (state === 0) {
        const cycle = dfs(dep);
        if (cycle) return cycle;
      }
    }
    stack.pop();
    color.set(id, 2);
    return null;
  };
  for (const task of list) {
    if ((color.get(task.id) || 0) === 0) {
      const cycle = dfs(task.id);
      if (cycle) {
        return {
          ok: false,
          cycle,
          error: `任务存在循环依赖：${cycle.join(' -> ')}`,
        };
      }
    }
  }
  return { ok: true, cycle: [] };
}

/**
 * Build the immutable Plan -> Executor handoff package bound to the exact
 * user-confirmed plan version so no constraints, facts, or risks are lost.
 */
export function buildPlanHandoffPackage(run, permissionMode) {
  const plan = run?.plan || null;
  if (!plan) return null;
  return {
    planId: plan.id || `plan-${run.id}`,
    planVersion: Number(plan.version || 1),
    handedOffAt: iso(),
    approvedBy: 'user',
    permissionMode: normalizePermissionMode(permissionMode) || 'ask',
    originalPrompt: String(run.goal?.description || '').slice(0, 4000),
    summary: String(plan.summary || '').slice(0, 500),
    understanding: clone(plan.understanding || null),
    scope: String(plan.scope || run.goal?.scope || '').slice(0, 1000),
    outOfScope: clone(plan.outOfScope || []),
    constraints: clone(
      (plan.understanding?.constraints?.length ? plan.understanding.constraints : run.goal?.constraints) || []
    ),
    investigation: clone(plan.investigation || null),
    design: clone(plan.design || null),
    risks: clone(plan.risks || []),
    tradeoffs: clone(plan.tradeoffs || []),
    assumptions: clone(plan.assumptions || []),
    tasks: clone(plan.tasks || []),
    acceptance: clone(plan.acceptance || run.goal?.successCriteria || []),
  };
}

function clampRetries(value, fallback = 1) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(3, Math.max(0, Math.trunc(parsed)));
}

function preservedStatus(previous) {
  if (!previous) return 'pending';
  if (previous.status === 'running') return 'pending';
  if (previous.status === 'cancelled') return 'pending';
  return previous.status || 'pending';
}

/**
 * Merge edited tasks with the previous plan. Unchanged tasks keep their
 * status/attempts/output; changed or new tasks restart as pending. This is
 * what prevents an edit from re-running already completed writes.
 */
export function mergePlanTasks(existingTasks, rawTasks, prompt) {
  const existing = Array.isArray(existingTasks) ? existingTasks : [];
  if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
    return existing.length > 0 ? existing : fallbackTasks(prompt);
  }
  // An edited or removed in-flight action must not erase an unresolved effect.
  if (existing.some((task) => task.status === 'running' || task.action?.effect === 'unknown')) {
    throw new Error('存在执行结果待核对的步骤；请先核对后再修改计划。');
  }
  const raw = rawTasks.slice(0, 12);
  const usedIds = new Set();
  const prepared = raw.map((item, index) => {
    const task = item && typeof item === 'object' ? item : {};
    const rawId = typeof task.id === 'string' && task.id.trim() ? task.id.trim() : '';
    const title =
      String(task.title || task.name || `步骤 ${index + 1}`).trim().slice(0, 120) ||
      `步骤 ${index + 1}`;
    const description = String(task.description || title || prompt || '')
      .trim()
      .slice(0, 4000);
    const byId = rawId ? existing.find((entry) => entry.id === rawId) : null;
    const byIndex = !byId ? existing[index] : null;
    const previous = byId || (byIndex && (!rawId || byIndex.id === rawId) ? byIndex : null);
    const sameContent =
      previous &&
      previous.title === title &&
      String(previous.description || '') === description;
    const preserve = sameContent ? previous : null;

    let id = rawId || preserve?.id || `task-${index + 1}`;
    if (usedIds.has(id)) {
      let suffix = 2;
      while (usedIds.has(`${id}-${suffix}`)) suffix += 1;
      id = `${id}-${suffix}`;
    }
    usedIds.add(id);

    const status = preserve ? preservedStatus(preserve) : 'pending';
    const retrySource =
      task.maxRetries != null
        ? task.maxRetries
        : preserve
          ? preserve.maxRetries
          : undefined;
    // An interrupted attempt was aborted before it produced a result; do not
    // let it consume the retry budget.
    const attempts = preserve
      ? Math.max(
          0,
          Number(preserve.attempts || 0) - (preserve.status === 'running' ? 1 : 0)
        )
      : 0;
    return {
      id,
      title,
      description,
      agentRole: String(task.agentRole || preserve?.agentRole || 'worker').slice(0, 40),
      priority: normalizeTaskPriority(task.priority ?? preserve?.priority),
      origin: String(task.origin || preserve?.origin || 'initial').slice(0, 32),
      dependsOnRaw: Array.isArray(task.dependsOn)
        ? task.dependsOn
        : preserve && Array.isArray(preserve.dependsOn)
          ? preserve.dependsOn
          : [],
      status,
      attempts,
      maxRetries: clampRetries(retrySource, undefined),
      output: preserve ? preserve.output : undefined,
      error:
        preserve && preserve.status !== 'cancelled' && preserve.status !== 'running'
          ? preserve.error || null
          : null,
      needsRecheck: preserve
        ? Boolean(preserve.needsRecheck || preserve.status === 'running')
        : false,
      action: preserve ? clone(preserve.action) : undefined,
      expectedArtifact: String(
        task.expectedArtifact || preserve?.expectedArtifact || ''
      ).slice(0, 500),
      ...(String(task.phase || preserve?.phase || '').trim()
        ? { phase: String(task.phase || preserve?.phase || '').trim().slice(0, 120) }
        : {}),
      ...(normalizeStringList(task.files ?? preserve?.files, 12, 240).length > 0
        ? { files: normalizeStringList(task.files ?? preserve?.files, 12, 240) }
        : {}),
      ...(String(task.verificationMethod || preserve?.verificationMethod || '').trim()
        ? {
            verificationMethod: String(
              task.verificationMethod || preserve?.verificationMethod || ''
            )
              .trim()
              .slice(0, 400),
          }
        : {}),
      verification: task.verification ?? preserve?.verification ?? null,
    };
  });

  const idByIndex = prepared.map((task) => task.id);
  for (const task of prepared) {
    const deps = [];
    for (const dep of Array.isArray(task.dependsOnRaw) ? task.dependsOnRaw : []) {
      let depId = null;
      if (typeof dep === 'number' && Number.isInteger(dep) && dep >= 0) {
        depId = idByIndex[dep] || null;
      } else if (typeof dep === 'string') {
        const trimmed = dep.trim();
        if (/^\d+$/.test(trimmed)) {
          depId = idByIndex[Number(trimmed)] || null;
        } else if (trimmed) {
          depId = trimmed;
        }
      }
      if (depId && depId !== task.id && !deps.includes(depId)) deps.push(depId);
    }
    task.dependsOn = deps.filter((depId) => idByIndex.includes(depId));
    delete task.dependsOnRaw;
  }
  return prepared;
}

export function normalizeTasks(rawTasks, prompt) {
  return mergePlanTasks([], rawTasks, prompt);
}

export function appendPlanVersion(run, plan, reason) {
  const history = Array.isArray(run?.planHistory) ? run.planHistory : [];
  const snapshot = {
    version: plan.version,
    summary: plan.summary,
    assumptions: clone(plan.assumptions || []),
    openQuestions: clone(plan.openQuestions || []),
    acceptance: clone(plan.acceptance || []),
    tasks: clone(plan.tasks || []),
    savedAt: iso(),
    reason: String(reason || '计划更新').slice(0, 200),
  };
  return [...history, snapshot].slice(-20);
}

export function computeGoalProgress(run) {
  const checks = Array.isArray(run?.verification?.checks) ? run.verification.checks : [];
  if (checks.length === 0) return 0;
  const passed = checks.filter((check) => check.status === 'passed').length;
  return Math.round((passed / checks.length) * 100);
}

export function refreshRunProgress(run) {
  return {
    ...run,
    goal: run?.goal ? { ...run.goal, progress: computeGoalProgress(run) } : run?.goal,
  };
}

export function createRunRecord(input = {}) {
  const now = iso();
  const id =
    String(input.id || '').trim() ||
    `run-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const mode = input.mode === 'goal' ? 'goal' : input.mode === 'plan' ? 'plan' : 'normal';
  const profileId = String(input.profileId || input.profile || 'default').slice(0, 64);
  const prompt = String(input.prompt || '').slice(0, 4000);
  // Optional provenance stays top-level: it identifies the chat message that
  // requested this run and must not leak into goal/plan/verification shapes.
  const sourceMessageId = normalizeSourceMessageId(input.sourceMessageId);
  const trace = input.trace
    ? normalizeTraceMeta(input.trace, {
        originProfileId: profileId,
        originSessionId: String(input.sessionId || '') || undefined,
        originMessageId: sourceMessageId || undefined,
      })
    : null;
  const criteria = normalizeCriteria(input.successCriteria);
  const contract = normalizeContract(input.contract ?? input.goal?.contract);
  const subgoals = normalizeSubgoals(input.subgoals ?? input.goal?.subgoals);
  const model =
    input.model && typeof input.model === 'object'
      ? {
          provider: String(input.model.provider || '').slice(0, 80),
          modelId: String(input.model.modelId || '').slice(0, 160),
          baseUrl: String(input.model.baseUrl || '').slice(0, 500),
        }
      : null;
  const autoStart = mode === 'goal' && input.autoStart === true;
  const autoStartPermissionMode = autoStart
    ? normalizePermissionMode(input.autoStartPermissionMode ?? input.permissionMode) || null
    : null;
  const rawGoalScope =
    mode === 'goal' && input.goalExecutionScope && typeof input.goalExecutionScope === 'object'
      ? input.goalExecutionScope
      : null;
  const goalExecutionScope =
    rawGoalScope &&
    normalizePermissionMode(rawGoalScope.permissionMode) &&
    typeof rawGoalScope.workspacePath === 'string' &&
    rawGoalScope.workspacePath.trim()
      ? {
          permissionMode: normalizePermissionMode(rawGoalScope.permissionMode),
          workspacePath: rawGoalScope.workspacePath.trim(),
          startedBy: String(rawGoalScope.startedBy || 'user').slice(0, 64),
          startedAt: String(rawGoalScope.startedAt || now),
        }
      : null;
  return {
    id,
    sessionId: String(input.sessionId || ''),
    profileId,
    ...(sourceMessageId ? { sourceMessageId } : {}),
    ...(trace ? { trace } : {}),
    ...(autoStart ? { autoStart: true, ...(autoStartPermissionMode ? { autoStartPermissionMode } : {}) } : {}),
    ...(goalExecutionScope ? { goalExecutionScope } : {}),
    ...(mode === 'plan' ? { planState: PLAN_STATES.DRAFT, planHandoff: null } : {}),
    mode,
    model,
    status: mode === 'normal' ? 'pending_approval' : 'planning',
    workspacePath: String(input.workspacePath || ''),
    contract,
    subgoals,
    goal: {
      id: `goal-${id}`,
      version: 1,
      profileId,
      name: String(input.goalName || prompt).slice(0, 120),
      objective: String(input.objective || input.goalDescription || prompt).slice(0, 4000),
      description: String(input.goalDescription || prompt).slice(0, 4000),
      expectedOutcome: String(input.expectedOutcome || '').slice(0, 2000),
      scope: String(input.scope || '').slice(0, 1000),
      constraints: normalizeStringList(input.constraints, 12, 400),
      analysis: normalizeGoalAnalysis(input.analysis),
      successCriteria: criteria,
      subgoals,
      contract,
      krs: [],
      milestones: [],
      progress: 0,
      status: mode === 'normal' ? 'pending_approval' : 'planning',
      stopConditions:
        normalizeStringList(input.stopConditions, 10, 200).length > 0
          ? normalizeStringList(input.stopConditions, 10, 200)
          : [
              '权限不足',
              '关键输入缺失',
              '达到最大重试次数',
              '连续无有效进展',
              '超出预算',
            ],
    },
    plan: null,
    planHistory: [],
    goalHistory: [],
    planGeneration: null,
    approvedPlanVersion: null,
    authorization: null,
    budget: sanitizeBudget(input.budget),
    usage: {
      modelCalls: 0,
      retries: 0,
      consecutiveFailures: 0,
      correctionCycles: 0,
      startedAt: null,
      lastProgressAt: null,
    },
    verification: null,
    reflections: [],
    executionLog: [],
    lastCheckpoint: null,
    completionReport: null,
    stopReason: null,
    review: null,
    recovery: null,
    error: null,
    createdAt: now,
    updatedAt: now,
  };
}

export function createRunStore(baseDir) {
  const runsPath = path.join(baseDir, 'runs.json');

  const validateRuns = (data) => data !== null && typeof data === 'object' && !Array.isArray(data) && Array.isArray(data.runs);

  function loadRuns() {
    return readJsonState(runsPath, { validate: validateRuns, initial: () => ({ runs: [] }) });
  }

  function saveRuns(data) {
    writeJsonState(runsPath, data, { validate: validateRuns });
  }

  function getRun(id) {
    return loadRuns().runs.find((run) => run.id === id) || null;
  }

  function updateRun(id, patch) {
    const data = loadRuns();
    const index = data.runs.findIndex((run) => run.id === id);
    if (index < 0) return null;
    data.runs[index] = {
      ...data.runs[index],
      ...patch,
      updatedAt: iso(),
    };
    saveRuns(data);
    return data.runs[index];
  }

  function updateRunIf(id, predicate, patch) {
    const data = loadRuns();
    const index = data.runs.findIndex((run) => run.id === id);
    if (index < 0) return null;
    if (typeof predicate === 'function' && !predicate(data.runs[index])) return null;
    data.runs[index] = {
      ...data.runs[index],
      ...patch,
      updatedAt: iso(),
    };
    saveRuns(data);
    return data.runs[index];
  }

  function saveRun(run) {
    const data = loadRuns();
    const index = data.runs.findIndex((entry) => entry.id === run.id);
    const record = { ...run, updatedAt: iso() };
    if (index >= 0) data.runs[index] = record;
    else data.runs.push(record);
    saveRuns(data);
    return record;
  }

  function listRuns(sessionId) {
    return loadRuns()
      .runs.filter((run) => !sessionId || run.sessionId === sessionId)
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }

  function createRun(record) {
    const data = loadRuns();
    data.runs.push(record);
    saveRuns(data);
    return record;
  }

  /**
   * Append manual acceptance subgoals to an existing run.
   *
   * - Rejects completed/cancelled/failed runs (no silent reopen).
   * - Dedupes by normalized text and caps the list at MAX_SUBGOALS (20).
   * - Completed tasks are preserved. When a plan exists, a new plan version is
   *   recorded (version history is kept), approval is cleared, and stale
   *   verification/review state is invalidated so the run cannot be marked
   *   completed against the old acceptance set.
   * - Subgoals live at both `run.subgoals` and `run.goal.subgoals`.
   *
   * Returns { ok, code?, error?, run, added, skipped }.
   */
  function appendSubgoals(runId, texts, options = {}) {
    const data = loadRuns();
    const index = data.runs.findIndex((run) => run.id === runId);
    if (index < 0) {
      return { ok: false, code: 'not_found', error: 'run not found' };
    }
    const run = data.runs[index];
    if (run.status === 'completed') {
      return {
        ok: false,
        code: 'run_completed',
        error: '目标已完成，不能追加子目标；如需新增验收条件，请重新创建目标。',
        run,
      };
    }
    if (SUBGOAL_REJECTED_STATUSES.has(run.status)) {
      return {
        ok: false,
        code: 'run_terminal',
        error: `目标状态为 ${run.status}，不能追加子目标。`,
        run,
      };
    }
    const incoming = typeof texts === 'string' ? [texts] : texts;
    if (!Array.isArray(incoming)) {
      return {
        ok: false,
        code: 'invalid_input',
        error: 'subgoals 必须是字符串或字符串数组。',
        run,
      };
    }

    const existing = normalizeSubgoals(
      Array.isArray(run.subgoals) && run.subgoals.length > 0
        ? run.subgoals
        : run.goal?.subgoals
    );
    const seen = new Set(existing.map((subgoal) => subgoal.text));
    const skipped = [];
    const additions = [];
    for (const item of incoming) {
      const rawText =
        typeof item === 'string'
          ? item
          : item && typeof item === 'object'
            ? typeof item.text === 'string'
              ? item.text
              : typeof item.description === 'string'
                ? item.description
                : null
            : null;
      if (typeof rawText !== 'string') {
        skipped.push({ reason: 'invalid', text: '' });
        continue;
      }
      const text = normalizeSubgoalText(rawText);
      if (!text) {
        skipped.push({ reason: 'empty', text: '' });
        continue;
      }
      if (seen.has(text)) {
        skipped.push({ reason: 'duplicate', text });
        continue;
      }
      if (existing.length + additions.length >= MAX_SUBGOALS) {
        skipped.push({ reason: 'limit', text });
        continue;
      }
      seen.add(text);
      additions.push({ text, addedAt: iso() });
    }

    if (additions.length === 0) {
      const limitHit = skipped.some((entry) => entry.reason === 'limit');
      return {
        ok: !limitHit,
        code: limitHit ? 'limit_reached' : 'no_change',
        ...(limitHit
          ? { error: `子目标上限为 ${MAX_SUBGOALS} 条。` }
          : { message: '没有新增子目标（重复或为空）。' }),
        run,
        added: [],
        skipped,
      };
    }

    const nextSubgoals = normalizeSubgoals([...existing, ...additions]);
    const addedTexts = new Set(additions.map((entry) => entry.text));
    const added = nextSubgoals.filter((subgoal) => addedTexts.has(subgoal.text));
    const now = iso();
    const canVersionPlan = Boolean(run.plan) && run.status !== 'planning';
    const nextPlan = canVersionPlan
      ? {
          ...run.plan,
          version: (Number(run.plan.version) || 1) + 1,
          updatedAt: now,
        }
      : run.plan;
    // A running executor must be allowed to finish the current task and persist
    // its result; it notices the unapproved plan version on its next loop and
    // parks the run at pending_approval. A verifying run is moved immediately:
    // its in-flight verification used the old acceptance set and must not land
    // as a completion.
    const nextStatus = canVersionPlan
      ? run.status === 'running'
        ? 'running'
        : 'pending_approval'
      : run.status;
    const statusChanged = nextStatus !== run.status;
    const patch = {
      subgoals: nextSubgoals,
      // The acceptance set changed; any old verification/review is stale even
      // if this run had no versioned plan.
      verification: null,
      review: null,
      goal: {
        ...(run.goal || {}),
        subgoals: nextSubgoals,
        ...(canVersionPlan && run.status !== 'running'
          ? { status: 'pending_approval', progress: 0 }
          : {}),
      },
    };

    if (canVersionPlan) {
      patch.plan = nextPlan;
      patch.planHistory = appendPlanVersion(
        run,
        nextPlan,
        String(options.reason || '追加子目标')
      );
      patch.approvedPlanVersion = null;
      patch.authorization = null;
      patch.error = null;
      if (statusChanged) patch.status = nextStatus;
      // Let a running executor publish its own re-approval stop reason after
      // the in-flight task settles.
      if (run.status !== 'running') {
        patch.stopReason = {
          code: 'subgoals_added',
          message: '验收条件已追加子目标，需要重新批准后继续。',
          completed: (nextPlan.tasks || [])
            .filter((task) => task.status === 'completed')
            .map((task) => task.title),
          verified: [],
          remaining: (nextPlan.tasks || [])
            .filter((task) => task.status !== 'completed')
            .map((task) => task.title),
          minimalNext: '核对新增子目标并重新批准执行。',
        };
      }
    }

    data.runs[index] = { ...run, ...patch, updatedAt: now };
    saveRuns(data);
    return { ok: true, run: data.runs[index], added, skipped };
  }

  // Called only after an explicit user reconciliation, never by model output.
  function resolveUnknownEffect(runId, input = {}) {
    if (!['completed', 'not_applied', 'uncertain'].includes(input.resolution)) return null;
    const run = getRun(runId);
    if (!run || !['paused', 'blocked', 'pending_approval'].includes(run.status)) return null;
    const matchesScope = (current) =>
      (input.profileId === undefined || String(current.profileId || 'default') === input.profileId) &&
      (input.sessionId === undefined || String(current.sessionId || '') === input.sessionId);
    if (!matchesScope(run)) return null;
    if (input.criterionId) {
      const action = (run.verificationActions || []).find((item) => item.id === input.actionId &&
        item.criterionId === input.criterionId && item.effect === 'unknown' &&
        Number(item.attempt) === Number(input.attempt));
      if (!action || Number(run.plan?.version || 1) !== Number(input.planVersion) ||
          Number(run.goal?.version || 1) !== Number(input.goalVersion)) return null;
      if (input.resolution === 'uncertain') return run;
      const actions = run.verificationActions.map((item) => item.id !== action.id ? item : {
        ...item, effect: input.resolution === 'not_applied' ? 'confirmed_not_applied' : 'confirmed_completed',
        reconciledAt: iso(), ...(input.resolution === 'completed' ? { check: {
          id: item.criterionId, description: '命令执行后人工验收', type: 'manual', status: 'manual',
          expected: '人工确认验收结果', actual: '用户确认命令已执行；验收结果需人工确认。',
        } } : {}),
      });
      return updateRunIf(runId, (current) => matchesScope(current) && ['paused', 'blocked', 'pending_approval'].includes(current.status) &&
        Number(current.plan?.version || 1) === Number(input.planVersion) &&
        Number(current.goal?.version || 1) === Number(input.goalVersion) &&
        (current.verificationActions || []).some((item) => item.id === action.id && item.effect === 'unknown' &&
          Number(item.attempt) === Number(input.attempt)), { verificationActions: actions });
    }
    const task = (run.plan?.tasks || []).find((item) => item.id === input.taskId);
    if (!task || task.action?.effect !== 'unknown' || task.action?.id !== input.actionId ||
        Number(task.action?.attempt) !== Number(input.attempt) ||
        Number(run.plan?.version || 1) !== Number(input.planVersion) ||
        Number(run.goal?.version || 1) !== Number(input.goalVersion)) return null;
    if (input.resolution === 'uncertain') return run;
    const occurred = input.resolution === 'completed';
    const tasks = run.plan.tasks.map((item) => item.id !== task.id ? item : {
      ...item, status: occurred ? 'completed' : 'pending', error: null, needsRecheck: false,
      action: { ...item.action, effect: occurred ? 'confirmed_completed' : 'confirmed_not_applied',
        status: occurred ? 'completed' : 'reconciled', reconciledAt: iso(),
        note: occurred ? '用户核对确认整步已完成' : '用户核对确认未执行' },
    });
    return updateRunIf(runId, (current) =>
      matchesScope(current) && ['paused', 'blocked', 'pending_approval'].includes(current.status) &&
      Number(current.plan?.version || 1) === Number(input.planVersion) &&
      Number(current.goal?.version || 1) === Number(input.goalVersion) &&
      (current.plan?.tasks || []).some((item) => item.id === task.id &&
        item.action?.id === input.actionId && item.action?.effect === 'unknown' &&
        Number(item.action?.attempt) === Number(input.attempt)),
      { plan: { ...run.plan, tasks } });
  }

  return {
    runsPath,
    loadRuns,
    saveRuns,
    getRun,
    updateRun,
    updateRunIf,
    saveRun,
    listRuns,
    createRun,
    appendSubgoals,
    resolveUnknownEffect,
  };
}

/**
 * Interrupted runs are never left looking alive. On restart, in-flight steps
 * remain blocked as unknown until the user reconciles their actual effect.
 */
export function recoverInterruptedRuns(store) {
  const data = store.loadRuns();
  const now = iso();
  let recovered = 0;
  for (const run of data.runs) {
    const tasks = Array.isArray(run.plan?.tasks) ? run.plan.tasks : [];
    const hasRunningTasks = tasks.some((task) => task.status === 'running');
    // A pause writes status=paused before the in-flight child is finalized.
    // If the process dies in that window, a paused run can still contain a
    // stale running task; recover that too, otherwise resume would skip it.
    if (
      !['planning', 'running', 'verifying'].includes(run.status) &&
      !(run.status === 'paused' && hasRunningTasks)
    ) {
      continue;
    }
    const previousStatus = run.status;
    // Plan mode restart recovery: preserve any completed plan version for
    // review, or park ungenerated plans back at DRAFT without touching Goal logic.
    if (run.mode === 'plan' && previousStatus === 'planning') {
      if (run.plan) {
        run.status = 'pending_approval';
        run.planState = PLAN_STATES.REVIEWING;
        run.goal = { ...(run.goal || {}), status: 'pending_approval' };
        run.recovery = {
          at: now,
          from: previousStatus,
          note: '服务重启时计划修订中断，已恢复到上一有效审阅版本。',
        };
      } else {
        run.status = 'paused';
        run.planState = PLAN_STATES.DRAFT;
        run.goal = { ...(run.goal || {}), status: 'paused' };
        run.recovery = {
          at: now,
          from: previousStatus,
          note: '服务重启时项目调查中断，可重新发起调查规划。',
        };
      }
      run.updatedAt = now;
      recovered += 1;
      continue;
    }
    const updatedTasks = tasks.map((task) => {
      if (task.status !== 'running') return task;
      return {
        ...task,
        status: 'failed',
        needsRecheck: true,
        error: '执行结果未知，请先核对实际效果。',
        action: {
              id: task.action?.id || `legacy-${run.id}-${task.id}-${task.attempts || 0}`,
              attempt: task.action?.attempt ?? Number(task.attempts || 0),
              ...(task.action || {}),
              status: 'interrupted',
              effect: 'unknown',
              finishedAt: now,
              note: '服务重启时步骤中断；恢复前先核对是否已产生副作用',
            },
      };
    });
    run.status = 'paused';
    if (run.plan) run.plan = { ...run.plan, tasks: updatedTasks };
    run.goal = {
      ...(run.goal || {}),
      status: 'paused',
      progress: computeGoalProgress(run),
    };
    run.recovery = {
      at: now,
      from: previousStatus,
      note: '服务重启时执行中断，已恢复到暂停状态。',
    };
    run.stopReason = {
      code: 'interrupted',
      message: '服务重启导致执行中断，目标未完成。',
      completed: updatedTasks
        .filter((task) => task.status === 'completed')
        .map((task) => task.title),
      verified: (run.verification?.checks || [])
        .filter((check) => check.status === 'passed')
        .map((check) => check.description),
      remaining: updatedTasks
        .filter((task) => task.status !== 'completed')
        .map((task) => task.title),
      minimalNext: '恢复运行前先核对中断步骤的真实状态，再点击恢复。',
    };
    run.reflections = [
      ...(Array.isArray(run.reflections) ? run.reflections : []),
      {
        at: now,
        trigger: 'interrupted',
        expected: '执行进程持续存活直到目标完成或明确停止',
        actual: `服务重启时状态为 ${previousStatus}`,
        deviation: '执行进程中断，无法确认在途步骤是否产生副作用',
        hypothesis: '宿主进程重启导致执行链路中断',
        hypothesisStatus: 'confirmed',
        correction: '不自动重跑；将中断步骤标记为结果未知',
        recheck: '待恢复后核对',
        next: '恢复运行，先核对中断步骤的真实状态',
      },
    ];
    run.updatedAt = now;
    recovered += 1;
  }
  if (recovered > 0) store.saveRuns(data);
  return recovered;
}
