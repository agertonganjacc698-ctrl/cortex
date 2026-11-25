import { coreFetch } from '../../lib/coreAuth';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useChatStore } from '../../store/useChatStore';
import { useProfileStore } from '../../store/useProfileStore';
import { useSettingsStore } from '../../store/useSettingsStore';
import { SelectMenu } from '../layout/SelectMenu';
import { GoalReview, needsGoalReview } from './GoalReview';
import { RunEffectReview, type EffectReviewInput } from './RunEffectReview';
import { DEFAULT_PROFILE_ID, withProfileParam } from '../../lib/profiles';
import {
  GOAL_STATUS_LABELS,
  acknowledgeGoalRunAction,
  clearLegacyGoalContextFor,
  invalidateGoalRunScope,
  publishGoalRuns,
  registerGoalRunRefreshHandler,
  releaseGoalRunScope,
  requestGoalRunAction,
  setGoalRunScope,
  subscribeGoalRunFocus,
  type GoalRunFocusRequest,
  type GoalRunScopeToken,
  type GoalRunSummary,
} from '../../store/useGoalRunStore';
import type {
  ApprovalMode,
  GoalSubagentRecord,
  TurnStepItem,
  TurnStepStatus,
} from '../../types';
import {
  hasLiveGoalStreamData,
  subscribeGoalEventStream,
} from '../../lib/goalEventStream';

const BRIDGE = 'http://127.0.0.1:8765';

/**
 * Build a run API URL with an explicit profile scope. Every request in this
 * panel goes through here so no call can silently fall back to `default`.
 */
const runApiUrl = (path: string, profileId: string): string =>
  withProfileParam(`${BRIDGE}${path}`, profileId);

/** Profile id + generation captured when a request is launched. */
interface ProfileScope {
  profileId: string;
  epoch: number;
}

type RunMode = 'plan' | 'goal' | 'normal';
type RunStatus =
  | 'draft'
  | 'planning'
  | 'pending_approval'
  | 'running'
  | 'verifying'
  | 'paused'
  | 'blocked'
  | 'failed'
  | 'completed'
  | 'cancelled'
  | 'awaiting_review';
type TaskStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';

interface RunTask {
  id: string;
  title: string;
  description?: string;
  agentRole?: string;
  dependsOn?: string[];
  status: TaskStatus;
  attempts?: number;
  maxRetries?: number;
  output?: string;
  error?: string | null;
  needsRecheck?: boolean;
  action?: {
    id: string;
    status: string;
    attempt?: number;
    effect?: string;
    startedAt?: string;
    finishedAt?: string;
    note?: string;
  };
  priority?: 'high' | 'medium' | 'low' | string;
  origin?: 'initial' | 'self_correction' | 'discovered' | string;
  reevaluationNote?: string;
  phase?: string;
  files?: string[];
  expectedArtifact?: string;
  verificationMethod?: string;
}

interface CompletionContract {
  outcome?: string;
  verification?: string;
  constraints?: string;
  boundaries?: string;
  stopWhen?: string;
}

interface RunSubgoal {
  id: string;
  text: string;
  addedAt?: string;
}

interface AcceptanceCheck {
  id: string;
  description: string;
  type: string;
  path?: string;
  contains?: string;
  command?: string;
  expectedExitCode?: number;
  field?: string;
  equals?: unknown;
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
}

interface VerificationCheck {
  id: string;
  description: string;
  type: string;
  status: 'passed' | 'failed' | 'manual' | string;
  expected?: unknown;
  actual?: unknown;
  evidence?: string;
}

interface RunReflection {
  at: string;
  trigger: string;
  taskId?: string;
  expected?: string;
  actual?: string;
  deviation?: string;
  hypothesis?: string;
  correction?: string;
  recheck?: string;
  next?: string;
}

interface StopReason {
  code: string;
  message: string;
  completed?: string[];
  verified?: string[];
  remaining?: string[];
  minimalNext?: string;
}

interface ExecutionRun {
  id: string;
  sessionId: string;
  /** Old cores omit this; a missing profileId means `default`. */
  profileId?: string;
  /** Original persisted user message this goal was created from (optional). */
  sourceMessageId?: string;
  mode: RunMode;
  status: RunStatus;
  autoStart?: boolean;
  goalExecutionScope?: unknown;
  goal?: {
    id?: string;
    version?: number;
    name?: string;
    objective?: string;
    description?: string;
    expectedOutcome?: string;
    scope?: string;
    constraints?: string[];
    stopConditions?: string[];
    analysis?: null | {
      currentCompletion?: string;
      existingItems?: string[];
      missingItems?: string[];
      knownIssues?: string[];
      blockers?: string[];
      analyzedAt?: string;
    };
    progress?: number;
    status?: string;
    successCriteria?: AcceptanceCheck[];
    contract?: CompletionContract | null;
    subgoals?: RunSubgoal[];
  };
  contract?: CompletionContract | null;
  subgoals?: RunSubgoal[];
  goalHistory?: Array<{
    at?: string;
    description?: string;
    expectedOutcome?: string;
    reason?: string;
  }>;
  planState?:
    | 'DRAFT'
    | 'INVESTIGATING'
    | 'CLARIFYING'
    | 'REVIEWING'
    | 'REVISING'
    | 'APPROVED'
    | 'HANDED_OFF'
    | 'CANCELLED'
    | string;
  planHandoff?: null | {
    planVersion: number;
    handedOffAt: string;
    permissionMode?: string;
  };
  plan?: null | {
    id?: string;
    version: number;
    summary?: string;
    scope?: string;
    outOfScope?: string[];
    understanding?: null | {
      problem?: string;
      expectedResult?: string;
      modules?: string[];
      knownConditions?: string[];
      constraints?: string[];
      ambiguities?: string[];
      conflicts?: string[];
    };
    investigation?: null | {
      checkedModules?: string[];
      confirmedFacts?: string[];
      inferredConclusions?: string[];
      unverifiedAssumptions?: string[];
      needsUserDecision?: string[];
      investigatedAt?: string;
    };
    design?: null | {
      approach?: string;
      rationale?: string;
      reusedCapabilities?: string[];
      newModules?: string[];
      layerImpacts?: string[];
    };
    risks?: Array<{
      category?: string;
      description: string;
      mitigation?: string;
    }>;
    findings?: string[];
    assumptions?: string[];
    tradeoffs?: string[];
    openQuestions?: string[];
    acceptance?: AcceptanceCheck[];
    tasks: RunTask[];
    warning?: string;
  };
  verificationActions?: Array<{ id: string; criterionId: string; attempt: number; effect: string; command?: string }>;
  planHistory?: Array<{ version: number; savedAt: string; reason?: string }>;
  approvedPlanVersion?: number | null;
  authorization?: null | {
    approvedAt?: string;
    planVersion?: number;
    approvedBy?: string;
    permissionMode?: ApprovalMode;
    criteriaHash?: string;
    workspacePath?: string;
  };
  verification?: null | {
    at?: string;
    status?: 'passed' | 'failed' | 'manual' | 'blocked' | string;
    checks?: VerificationCheck[];
    passed?: number;
    failed?: number;
    manual?: number;
  };
  reflections?: RunReflection[];
  executionLog?: Array<{
    id?: string;
    at: string;
    phase: string;
    outcome: string;
    taskId?: string | null;
    taskTitle?: string;
    summary: string;
    checkpointId?: string;
  }>;
  lastCheckpoint?: null | {
    at: string;
    actionId?: string;
    taskId?: string;
    taskTitle?: string;
    planVersion?: number;
    goalVersion?: number;
    completedCount: number;
    totalCount: number;
  };
  completionReport?: null | {
    generatedAt: string;
    status: string;
    objective?: string;
    completedWork: Array<{ id: string; title: string; origin?: string; summary?: string }>;
    uncompletedWork: Array<{ id: string; title: string; status: string; reason?: string }>;
    testResults: Array<{ id: string; description: string; status: string; expected?: string; actual?: string }>;
    acceptanceResults: Array<{ id: string; description: string; type?: string; status: string; expected?: string; actual?: string }>;
    remainingRisks: string[];
    deliverables: string[];
  };
  stopReason?: null | StopReason;
  review?: null | { approved: boolean; note?: string; at?: string };
  error?: string;
  budget?: {
    maxModelCalls?: number;
    maxRetries?: number;
    maxConsecutiveFailures?: number;
    maxWallClockMs?: number;
  };
  usage?: {
    modelCalls?: number;
    retries?: number;
    consecutiveFailures?: number;
    startedAt?: string | null;
    lastProgressAt?: string | null;
  };
  recovery?: null | { at: string; from?: string };
  planningHold?: null | { at?: string; note?: string };
  subagents?: {
    items: GoalSubagentRecord[];
    counts: {
      running: number;
      finished: number;
      total: number;
    };
  };
  createdAt?: string;
  updatedAt?: string;
}

interface EditableTask {
  id: string;
  title: string;
  description: string;
  agentRole: string;
  dependsOn: string;
  maxRetries: string;
}

interface EditableCriterion {
  id: string;
  description: string;
  type: string;
  path?: string;
  contains?: string;
  command?: string;
  expectedExitCode?: string;
  field?: string;
  equals?: string;
}

const CRITERION_TYPES = [
  { value: 'manual', label: 'manual（人工）' },
  { value: 'file_exists', label: 'file_exists（文件存在）' },
  { value: 'file_not_exists', label: 'file_not_exists（文件不存在）' },
  { value: 'file_contains', label: 'file_contains（文件包含）' },
  { value: 'command', label: 'command（命令）' },
  { value: 'json_field', label: 'json_field（JSON 字段）' },
  { value: 'subgoal', label: 'subgoal（子目标，人工验收）' },
];

const STATUS_META: Record<string, { label: string; cls: string }> = {
  draft: { label: '准备中', cls: 'bg-slate-100 text-slate-500' },
  planning: { label: '生成计划', cls: 'bg-blue-50 text-blue-600' },
  pending_approval: { label: '待批准', cls: 'bg-amber-50 text-amber-700' },
  running: { label: '执行中', cls: 'bg-blue-50 text-blue-600' },
  verifying: { label: '正在验证', cls: 'bg-indigo-50 text-indigo-600' },
  paused: { label: '已暂停', cls: 'bg-slate-100 text-slate-600' },
  blocked: { label: '已阻塞', cls: 'bg-amber-50 text-amber-700' },
  failed: { label: '失败', cls: 'bg-rose-50 text-rose-600' },
  completed: { label: '已完成', cls: 'bg-emerald-50 text-emerald-600' },
  cancelled: { label: '已取消', cls: 'bg-slate-100 text-slate-500' },
  awaiting_review: { label: '待验收', cls: 'bg-violet-50 text-violet-600' },
};

const goalStatusMeta = (status: string): { label: string; cls: string } => {
  const base = STATUS_META[status] || {
    label: status,
    cls: 'bg-slate-100 text-slate-500',
  };
  return {
    label: GOAL_STATUS_LABELS[status] || base.label,
    cls: base.cls,
  };
};

const PLAN_STATE_META: Record<string, { label: string; cls: string }> = {
  DRAFT: { label: '草稿', cls: 'bg-slate-100 text-slate-500' },
  INVESTIGATING: { label: '项目调查中', cls: 'bg-blue-50 text-blue-600' },
  CLARIFYING: { label: '待用户澄清', cls: 'bg-amber-50 text-amber-700' },
  REVIEWING: { label: '待审阅确认', cls: 'bg-violet-50 text-violet-700' },
  REVISING: { label: '重新规划中', cls: 'bg-indigo-50 text-indigo-600' },
  APPROVED: { label: '已确认', cls: 'bg-emerald-50 text-emerald-700' },
  HANDED_OFF: { label: '已交接执行', cls: 'bg-blue-50 text-blue-700' },
  CANCELLED: { label: '已取消', cls: 'bg-slate-100 text-slate-500' },
};

const RISK_CATEGORY_LABELS: Record<string, string> = {
  technical: '技术',
  data: '数据',
  compatibility: '兼容',
  regression: '回归',
  security: '安全',
  rework: '返工',
};

const TERMINAL_STATUSES = new Set<RunStatus>([
  'completed',
  'failed',
  'blocked',
  'cancelled',
  'awaiting_review',
]);

// A completed/cancelled run must not hide an older paused goal (for example
// the goal held by planning while a newer standalone plan finished).
const CLOSED_RUN_STATUSES = new Set<RunStatus>(['completed', 'cancelled']);

// Status acknowledged by a successful lifecycle command. Used only for an
// optimistic local/shared update until the next authoritative list refresh.
const ACTION_RUN_STATUS: Record<'pause' | 'resume' | 'cancel', RunStatus> = {
  pause: 'paused',
  resume: 'running',
  cancel: 'cancelled',
};

// pending_approval also needs a chat notice; otherwise a long conversation
// hides the top-of-thread panel's approval button and the 4s toast is easy to
// miss.
const NOTIFY_STATUSES = new Set<RunStatus>([...TERMINAL_STATUSES, 'pending_approval']);

/** Module-level dedupe: survives component remounts inside the same app session. */
const NOTIFIED_RUN_STATES = new Set<string>();

// Plan approval/authorization eligibility. Extracted so the run panel and the
// shared Goal snapshot use exactly the same rules.
const runVersionApproved = (run: ExecutionRun): boolean => {
  const plan = run.plan || null;
  return (
    Boolean(plan) &&
    plan?.version != null &&
    run.approvedPlanVersion != null &&
    Number(run.approvedPlanVersion) === Number(plan.version)
  );
};

const runAuthorizationMatches = (run: ExecutionRun): boolean => {
  const authorization = run.authorization || null;
  const plan = run.plan || null;
  return (
    Boolean(authorization) &&
    Number(authorization?.planVersion) === Number(plan?.version) &&
    (authorization?.permissionMode === 'ask' ||
      authorization?.permissionMode === 'smart' ||
      authorization?.permissionMode === 'full') &&
    (authorization?.criteriaHash?.length ?? 0) > 0 &&
    (authorization?.workspacePath?.length ?? 0) > 0
  );
};

const runApprovedMatches = (run: ExecutionRun): boolean =>
  runVersionApproved(run) && runAuthorizationMatches(run);

const runHasFailedTask = (run: ExecutionRun): boolean =>
  (run.plan?.tasks || []).some((task) => task.status === 'failed');

const EDITABLE_RUN_STATUSES = new Set<RunStatus>([
  'pending_approval',
  'paused',
  'blocked',
  'failed',
  'awaiting_review',
]);

const runPlanEditable = (run: ExecutionRun): boolean =>
  Boolean(run.plan) && EDITABLE_RUN_STATUSES.has(run.status);

const runCanResume = (run: ExecutionRun): boolean => {
  const plan = run.plan || null;
  const hasFailedTask = runHasFailedTask(run);
  const versionApproved = runVersionApproved(run);
  const authorizationMatches = runAuthorizationMatches(run);
  return (
    (run.status === 'paused' &&
      !hasFailedTask &&
      (!plan || (versionApproved && authorizationMatches))) ||
    ((run.status === 'blocked' || run.status === 'failed') &&
      !hasFailedTask &&
      Boolean(plan) &&
      versionApproved &&
      authorizationMatches)
  );
};

// Stages that currently expose lifecycle controls in the panel. Cancel is
// allowed in each of these; pause additionally only for running/verifying.
const RUN_ACTION_STATUSES = new Set<RunStatus>([
  'planning',
  'pending_approval',
  'running',
  'verifying',
  'paused',
  'blocked',
  'failed',
  'awaiting_review',
]);

const runHasActions = (run: ExecutionRun): boolean =>
  RUN_ACTION_STATUSES.has(run.status);

/** Build the shared Goal snapshot from a scoped list row. */
const buildGoalRunSummary = (run: ExecutionRun): GoalRunSummary => {
  const tasks = run.plan?.tasks || [];
  const profileId = run.profileId || DEFAULT_PROFILE_ID;
  const reason = (
    run.stopReason?.message ||
    run.error ||
    run.stopReason?.minimalNext ||
    ''
  ).trim();
  const sourceMessageId =
    typeof run.sourceMessageId === 'string' && run.sourceMessageId.trim()
      ? run.sourceMessageId.trim()
      : undefined;
  const startedAt = run.usage?.startedAt || run.createdAt || undefined;
  const isGoal = run.mode === 'goal';
  const statusLabel = isGoal
    ? run.status === 'blocked' && run.stopReason?.code === 'clarification_needed'
      ? '等待回复'
      : goalStatusMeta(run.status).label
    : STATUS_META[run.status]?.label || run.status;
  const description = (run.goal?.description || run.goal?.name || '').trim();
  const constraints = Array.isArray(run.goal?.constraints)
    ? run.goal.constraints.filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
    : undefined;
  return {
    profileId,
    sessionId: run.sessionId,
    id: run.id,
    // Core status only: never infer completion from steps/verification.
    status: run.status,
    statusLabel,
    title: run.goal?.name || run.goal?.description || '未命名目标',
    ...(description ? { description } : {}),
    ...(constraints && constraints.length > 0 ? { constraints } : {}),
    completedSteps: tasks.filter((task) => task.status === 'completed').length,
    totalSteps: tasks.length,
    ...(startedAt ? { startedAt } : {}),
    ...(reason ? { reason } : {}),
    ...(run.stopReason?.code ? { stopReasonCode: run.stopReason.code } : {}),
    ...(sourceMessageId ? { sourceMessageId } : {}),
    ...(typeof run.goal?.version === 'number' ? { goalVersion: run.goal.version } : {}),
    ...(run.subagents && run.subagents.counts.total > 0
      ? {
          subagentRunningCount: run.subagents.counts.running,
          subagentFinishedCount: run.subagents.counts.finished,
          subagentTotalCount: run.subagents.counts.total,
        }
      : {}),
    canPause: isGoal
      ? ['planning', 'running', 'verifying'].includes(run.status)
      : run.status === 'running' || run.status === 'verifying',
    canResume: isGoal
      ? ['paused', 'blocked', 'failed', 'pending_approval'].includes(run.status)
      : runCanResume(run),
    canCancel: runHasActions(run),
  };
};

const mapGoalTaskStatusToTurnStep = (status: TaskStatus): TurnStepStatus => {
  switch (status) {
    case 'completed':
      return 'done';
    case 'running':
      return 'in_progress';
    case 'failed':
      return 'failed';
    case 'cancelled':
      return 'skipped';
    default:
      return 'pending';
  }
};

/**
 * Format a conversational Codex-style chat message for a Goal run.
 * Keeps internal jargon (planner/worker/reviewer, plan JSON, version numbers,
 * retry counts, permission flags) out of the user-facing chat stream while
 * delivering real progress, results, verification evidence and blockers.
 */
const buildGoalChatPresentation = (
  run: ExecutionRun
): {
  steps?: TurnStepItem[];
  stepFocus?: string;
  content: string;
} => {
  const title = run.goal?.name || run.goal?.description || '当前目标';
  const tasks = run.plan?.tasks || [];
  const completedTasks = tasks.filter((t) => t.status === 'completed');
  const runningTask = tasks.find((t) => t.status === 'running');
  const steps: TurnStepItem[] | undefined =
    tasks.length > 0
      ? tasks.map((task) => ({
          title: task.title,
          status: mapGoalTaskStatusToTurnStep(task.status),
        }))
      : undefined;

  let stepFocus = '';
  if (run.status === 'planning' || run.status === 'draft') {
    stepFocus = '正在调研项目并梳理推进步骤';
  } else if (run.status === 'running') {
    stepFocus = runningTask
      ? `正在推进：${runningTask.title}`
      : `正在推进目标（已完成 ${completedTasks.length}/${tasks.length} 步）`;
  } else if (run.status === 'verifying') {
    stepFocus = '正在核验结果';
  } else if (run.status === 'paused') {
    stepFocus = '已暂停';
  } else if (run.status === 'blocked') {
    stepFocus =
      run.stopReason?.code === 'clarification_needed'
        ? '等待你的确认'
        : '已暂停推进';
  } else if (run.status === 'awaiting_review') {
    stepFocus = '等待确认结果';
  } else if (run.status === 'completed') {
    stepFocus = '已完成并验证通过';
  } else if (run.status === 'cancelled') {
    stepFocus = '已取消';
  }

  const parts: string[] = [];

  if (run.status === 'planning' || run.status === 'draft') {
    parts.push(`正在调研项目现状并围绕「${title}」梳理执行步骤，完成后会自动开始推进。`);
  } else if (run.status === 'completed' || run.status === 'awaiting_review') {
    const outputs = completedTasks
      .map((task) => ({
        title: task.title,
        text: String(task.output || '').trim(),
      }))
      .filter((entry) => entry.text.length > 0);
    if (outputs.length > 0) {
      // Present the substantive final output cleanly; if multiple steps
      // produced findings, show the final synthesis prominently or group them.
      const finalEntry = outputs[outputs.length - 1];
      if (outputs.length === 1 || finalEntry.text.length >= 200) {
        parts.push(finalEntry.text);
      } else {
        parts.push(
          outputs
            .map((entry) => `### ${entry.title}\n\n${entry.text}`)
            .join('\n\n')
        );
      }
    } else {
      parts.push(`目标「${title}」已执行完成。`);
    }

    const checks = run.verification?.checks || [];
    if (checks.length > 0) {
      const checkLines = checks.map((check) => {
        const mark =
          check.status === 'passed'
            ? '✅'
            : check.status === 'failed' || check.status === 'blocked'
              ? '❌'
              : '⏳';
        const detail = check.actual ? `：${String(check.actual).trim()}` : '';
        return `- ${mark} ${check.description}${detail}`;
      });
      parts.push(`**验证结果**\n${checkLines.join('\n')}`);
    }

    const report = run.completionReport;
    if (report) {
      const unresolved: string[] = [];
      for (const item of report.uncompletedWork || []) {
        unresolved.push(`${item.title}${item.reason ? `：${item.reason}` : ''}`);
      }
      for (const risk of report.remainingRisks || []) {
        unresolved.push(risk);
      }
      if (unresolved.length > 0) {
        parts.push(
          `**未解决事项 / 注意点**\n${unresolved.map((u) => `- ${u}`).join('\n')}`
        );
      }
    }

    if (run.status === 'awaiting_review') {
      parts.push(needsGoalReview(run)
        ? '请查看下方验收标准与证据，选择通过或驳回。'
        : '如结果符合预期，你可以继续在聊天中补充调整要求或直接结束本次任务。');
    }
  } else if (run.status === 'blocked' || run.status === 'failed') {
    const reason = (
      run.stopReason?.message ||
      run.error ||
      '当前目标遇到阻塞，已停止自动推进。'
    ).trim();
    parts.push(reason);
    if (run.stopReason?.minimalNext) {
      parts.push(`**建议下一步：** ${run.stopReason.minimalNext}`);
    }
    if (completedTasks.length > 0) {
      parts.push(
        `**已完成步骤（${completedTasks.length}/${tasks.length}）**\n${completedTasks
          .map((t) => `- ${t.title}`)
          .join('\n')}`
      );
    }
  } else if (run.status === 'paused') {
    const progressText =
      tasks.length > 0
        ? `目标「${title}」已暂停（已完成 ${completedTasks.length}/${tasks.length} 步）。`
        : `目标「${title}」已暂停。`;
    parts.push(`${progressText}你可以随时在输入框上方状态条点击「继续」，或在聊天中补充新要求。`);
    if (completedTasks.length > 0) {
      const lastDone = completedTasks[completedTasks.length - 1];
      const snippet = String(lastDone.output || '').trim().slice(0, 320);
      if (snippet) {
        parts.push(`**最近完成：** ${lastDone.title}\n\n${snippet}`);
      }
    }
  } else if (run.status === 'cancelled') {
    parts.push(`目标「${title}」已取消。聊天记录与已产生的修改均已保留。`);
    if (completedTasks.length > 0) {
      parts.push(
        `**取消前已完成：**\n${completedTasks.map((t) => `- ${t.title}`).join('\n')}`
      );
    }
  } else {
    // running / verifying / pending_approval
    if (run.plan?.summary && completedTasks.length === 0) {
      parts.push(`已开始推进目标「${title}」：${run.plan.summary}`);
    } else if (completedTasks.length > 0) {
      const lastDone = completedTasks[completedTasks.length - 1];
      const snippet = String(lastDone.output || '').trim().slice(0, 420);
      parts.push(
        `正在推进目标「${title}」（已完成 ${completedTasks.length}/${tasks.length} 步）。` +
          (snippet ? `\n\n**阶段进展（${lastDone.title}）：**\n${snippet}` : '')
      );
    } else {
      parts.push(`正在推进目标「${title}」…`);
    }
  }

  return {
    steps,
    stepFocus,
    content: parts.join('\n\n'),
  };
};

/** Module-level last-synced signature per Goal run id so polling never causes redundant store writes. */
const LAST_SYNCED_GOAL_MSG_SIG = new Map<string, string>();

const syncGoalRunToChat = (run: ExecutionRun) => {
  if (run.mode !== 'goal') return;
  const store = useChatStore.getState();
  if (!store.activeSessionId || store.activeSessionId !== run.sessionId) return;
  const runProfileId = run.profileId || DEFAULT_PROFILE_ID;
  const currentProfileId =
    useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID;
  if (runProfileId !== currentProfileId) return;

  const messageId = `goal-run-${run.id}`;
  const presentation = buildGoalChatPresentation(run);
  const subagentItems =
    run.subagents && Array.isArray(run.subagents.items) && run.subagents.items.length > 0
      ? run.subagents.items
      : undefined;
  const sig = JSON.stringify({
    profileId: runProfileId,
    sessionId: run.sessionId,
    status: run.status,
    stepFocus: presentation.stepFocus,
    steps: presentation.steps,
    subagentCount: subagentItems?.length || 0,
    subagentStatuses: subagentItems?.map((s) => `${s.id}:${s.status}`).join(',') || '',
    content: presentation.content,
  });
  const activeSession = store.sessions.find((s) => s.id === run.sessionId);
  if (!activeSession) return;
  const existing = activeSession.messages.find((m) => m.id === messageId);
  if (existing && LAST_SYNCED_GOAL_MSG_SIG.get(messageId) === sig) return;
  LAST_SYNCED_GOAL_MSG_SIG.set(messageId, sig);

  const isActiveRun = ['draft', 'planning', 'running', 'verifying'].includes(run.status);

  if (existing) {
    // Preserve live streamed text, thinking, tool calls, and ordered timeline
    // delivered via SSE. Never clobber real-time output with polling summary text.
    const hasLiveContent =
      hasLiveGoalStreamData(run.id) ||
      Boolean(existing.toolCalls && existing.toolCalls.length > 0) ||
      Boolean(existing.thinking?.content) ||
      Boolean(existing.activity && existing.activity.length > 0);

    if (hasLiveContent) {
      store.updateMessageInSession(run.sessionId, messageId, (prev) => {
        const nextSubagents = subagentItems ?? prev.subagents;
        const settledToolCalls =
          !isActiveRun && prev.toolCalls?.some((t) => t.status === 'running')
            ? prev.toolCalls.map((t) =>
                t.status === 'running'
                  ? { ...t, status: 'failed' as const, output: `${t.output || ''}${t.output ? '\n' : '[已中断]'}` }
                  : t
              )
            : prev.toolCalls;
        return {
          ...prev,
          goalRunId: run.id,
          goalPhaseStatus: run.status,
          steps: presentation.steps ?? prev.steps,
          stepFocus: prev.goalLiveActivity || presentation.stepFocus || prev.stepFocus,
          ...(nextSubagents ? { subagents: nextSubagents } : {}),
          ...(settledToolCalls !== prev.toolCalls ? { toolCalls: settledToolCalls } : {}),
        };
      });
      return;
    }

    if (
      existing.content === presentation.content &&
      existing.stepFocus === presentation.stepFocus &&
      existing.goalPhaseStatus === run.status &&
      JSON.stringify(existing.steps || []) === JSON.stringify(presentation.steps || [])
    ) {
      return;
    }
    store.updateMessageInSession(run.sessionId, messageId, (prev) => ({
      ...prev,
      goalRunId: run.id,
      goalPhaseStatus: run.status,
      content: presentation.content,
      steps: presentation.steps,
      stepFocus: presentation.stepFocus,
      ...(subagentItems ? { subagents: subagentItems } : {}),
    }));
  } else {
    store.addMessage({
      id: messageId,
      role: 'assistant',
      goalRunId: run.id,
      goalPhaseStatus: run.status,
      content: isActiveRun ? '' : presentation.content,
      steps: presentation.steps,
      stepFocus: presentation.stepFocus,
      ...(subagentItems ? { subagents: subagentItems } : {}),
      timestamp: formatTime(run.updatedAt || new Date().toISOString()),
    });
  }
};

/**
 * Publication selection: among scoped goal-mode runs prefer the newest open
 * goal (list is updatedAt-desc), otherwise the newest closed goal. A newer
 * standalone Plan must not hide a paused/held Goal, and a Plan-only session
 * publishes null.
 */
const selectPublishedGoalRun = (runs: ExecutionRun[]): GoalRunSummary | null => {
  const goals = runs.filter((run) => run.mode === 'goal');
  if (goals.length === 0) return null;
  const selected =
    goals.find((run) => !CLOSED_RUN_STATUSES.has(run.status)) || goals[0];
  return selected ? buildGoalRunSummary(selected) : null;
};

/**
 * Publication selection for the standalone Plan strip row: among plan-mode
 * runs prefer the newest open plan (list is updatedAt-desc), otherwise the
 * newest closed plan. Uses the same summary builder as the Goal so status
 * labels, step counts and action eligibility are identical.
 */
const selectPublishedPlanRun = (runs: ExecutionRun[]): GoalRunSummary | null => {
  const plans = runs.filter((run) => run.mode === 'plan');
  if (plans.length === 0) return null;
  const selected =
    plans.find((run) => !CLOSED_RUN_STATUSES.has(run.status)) || plans[0];
  return selected ? buildGoalRunSummary(selected) : null;
};

/**
 * Visible, actionable explanation when criteria editing was requested by an
 * explicit UI entry point but the existing safe rules do not allow it.
 */
const criteriaEditBlockedReason = (run: ExecutionRun): string => {
  if (run.status === 'planning' || run.status === 'draft') {
    return '计划尚在生成，请等待计划生成后再补充验收条件';
  }
  if (run.status === 'running' || run.status === 'verifying') {
    return '请先暂停目标运行，再补充验收条件';
  }
  if (run.status === 'completed' || run.status === 'cancelled') {
    return '该目标已结束，不能修改验收条件';
  }
  if (!run.plan) return '计划尚未生成';
  return '当前状态不能修改验收条件';
};

const taskIcon = (status: string) => {
  if (status === 'running') return { icon: 'progress_activity', cls: 'animate-spin text-blue-500' };
  if (status === 'completed') return { icon: 'check_circle', cls: 'text-emerald-500' };
  if (status === 'failed') return { icon: 'cancel', cls: 'text-rose-500' };
  if (status === 'cancelled') return { icon: 'block', cls: 'text-slate-400' };
  return { icon: 'radio_button_unchecked', cls: 'text-slate-300' };
};

const checkMeta = (status: string) => {
  if (status === 'passed') return { icon: 'check_circle', cls: 'text-emerald-500', label: '通过' };
  if (status === 'failed') return { icon: 'cancel', cls: 'text-rose-500', label: '失败' };
  if (status === 'blocked') return { icon: 'block', cls: 'text-rose-500', label: '已阻止' };
  if (status === 'manual') return { icon: 'pending_actions', cls: 'text-amber-500', label: '待人工' };
  return { icon: 'radio_button_unchecked', cls: 'text-slate-400', label: '未验收' };
};

const formatTime = (iso?: string): string => {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
};

const prettyValue = (value: unknown): string => {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
};

const FieldLine: React.FC<{ label: string; value?: unknown; mono?: boolean }> = ({
  label,
  value,
  mono,
}) => {
  const text = prettyValue(value);
  if (!text) return null;
  return (
    <p className="text-[10px] leading-relaxed text-slate-600 break-words">
      <span className="text-slate-400">{label}：</span>
      <span className={mono ? 'font-mono' : ''}>{text}</span>
    </p>
  );
};

const NoticeList: React.FC<{ label: string; items?: string[] }> = ({ label, items }) => {
  if (!items || items.length === 0) return null;
  return (
    <div>
      <span className="text-[10px] font-semibold text-slate-400">{label}</span>
      <ul className="mt-0.5 space-y-0.5">
        {items.map((item, index) => (
          <li key={`${label}-${index}`} className="text-[10px] leading-relaxed text-slate-600 break-words">
            · {item}
          </li>
        ))}
      </ul>
    </div>
  );
};

const appendRunNotice = (run: ExecutionRun) => {
  const store = useChatStore.getState();
  if (!store.activeSessionId || store.activeSessionId !== run.sessionId) return;
  const runProfileId = run.profileId || DEFAULT_PROFILE_ID;
  const currentProfileId =
    useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID;
  if (runProfileId !== currentProfileId) return;
  const name = run.goal?.name || run.goal?.description || '未命名目标';
  const label = STATUS_META[run.status]?.label || run.status;
  const checks = run.verification?.checks || [];
  const total = run.verification
    ? checks.length
    : run.goal?.successCriteria?.length || 0;
  const passed = run.verification
    ? run.verification.passed ?? checks.filter((check) => check.status === 'passed').length
    : 0;
  const tail =
    run.stopReason?.message ||
    run.stopReason?.minimalNext ||
    run.error ||
    (run.status === 'completed'
      ? '目标已完成。'
      : run.status === 'awaiting_review'
        ? '请进行人工验收。'
        : run.status === 'cancelled'
          ? '运行已终止。'
          : '');
  // Goal runs auto-start without requiring manual approval; never inject
  // the "请在运行面板中审核并批准" chat message for goal mode.
  if (run.mode === 'goal' && run.status === 'pending_approval') return;
  const content =
    run.status === 'pending_approval'
      ? `计划「${name}」已生成，请在运行面板中审阅并选择操作。`
      : `目标「${name}」${label}，验收通过 ${passed}/${total}${tail ? `。${tail}` : ''}`;
  store.addMessage({
    id: `run-notice-${run.id}-${run.status}-${run.updatedAt || ''}`,
    role: 'assistant',
    content,
    timestamp: formatTime(new Date().toISOString()),
  });
};

export const RunPanel: React.FC = () => {
  const sessionId = useChatStore((s) => s.activeSessionId);
  const currentProfileId =
    useProfileStore((s) => s.currentProfileId) || DEFAULT_PROFILE_ID;
  const defaultPermissionMode = useSettingsStore((s) => s.approvalMode);
  const sessionPermissionMode = useChatStore((s) => s.sessions.find((session) => session.id === s.activeSessionId)?.approvalMode);
  const permissionMode = sessionPermissionMode || defaultPermissionMode;
  // Read-only planning flag of the active session, read reactively. It only
  // gates resume/restore controls; it is never mutated here.
  const planMode = useChatStore((s) => {
    const id = s.activeSessionId;
    if (!id) return false;
    return Boolean(s.sessions.find((session) => session.id === id)?.planMode);
  });
  const [latestRun, setLatestRun] = useState<ExecutionRun | null>(null);
  const [goalHistoryRuns, setGoalHistoryRuns] = useState<ExecutionRun[]>([]);
  // Explicitly requested older Plan/Normal run for the inline panel.
  const [focusedRun, setFocusedRun] = useState<ExecutionRun | null>(null);
  // Expansion for inline Plan/normal runs only. Goal runs never mount an inline
  // panel or management drawer; their progress & deliverables flow into chat.
  const [detailsState, setDetailsState] = useState<{
    runId: string;
    expanded: boolean;
  } | null>(null);
  const [criteriaNotice, setCriteriaNotice] = useState<string | null>(null);
  // Reactive scope generation: bumped synchronously by the profile/session
  // subscriptions below, even when a batched A -> B -> A ends on the same ids,
  // so the binding effect re-runs and starts a fresh scope + GET.
  const [scopeGeneration, setScopeGeneration] = useState(0);
  const [heldRun, setHeldRun] = useState<ExecutionRun | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [pendingFullApproval, setPendingFullApproval] = useState<{
    runId: string;
    planVersion: number;
    permissionMode: ApprovalMode;
  } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [planReviseInput, setPlanReviseInput] = useState('');
  const [editing, setEditing] = useState(false);
  const [draftSummary, setDraftSummary] = useState('');
  const [draftTasks, setDraftTasks] = useState<EditableTask[]>([]);
  const [draftGoalDescription, setDraftGoalDescription] = useState('');
  const [draftExpectedOutcome, setDraftExpectedOutcome] = useState('');
  const [draftCriteria, setDraftCriteria] = useState<EditableCriterion[]>([]);
  const [draftBudgetCalls, setDraftBudgetCalls] = useState('');
  const [draftBudgetMinutes, setDraftBudgetMinutes] = useState('');
  const [draftBudgetFailures, setDraftBudgetFailures] = useState('');
  const [reviewNote, setReviewNote] = useState('');
  const [editingRunId, setEditingRunId] = useState<string | null>(null);
  const editingRunIdRef = useRef<string | null>(null);
  const focusedRunIdRef = useRef<string | null>(null);
  const displayedRunIdRef = useRef<string | null>(null);
  const lastFocusNonceRef = useRef(0);
  const runsRef = useRef<ExecutionRun[]>([]);
  const panelScopeTokenRef = useRef<GoalRunScopeToken | null>(null);
  const fetchAbortRef = useRef<AbortController | null>(null);
  const refreshRef = useRef<() => Promise<void>>(async () => {});
  const refreshSeqRef = useRef(0);
  const actionEpochRef = useRef(0);
  // Bumped on every selected-profile change (including a batched A -> B -> A
  // that leaves the id at A again) and on unmount. A request captures the
  // epoch at send time; its response is discarded once the epoch moves.
  const profileEpochRef = useRef(0);
  const mountedRef = useRef(true);
  const noticeTrackerRef = useRef<{
    sessionId: string | null;
    profileId: string;
    ready: boolean;
  }>({
    sessionId: null,
    profileId: useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID,
    ready: false,
  });

  const captureProfileScope = useCallback((): ProfileScope => ({
    profileId: useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID,
    epoch: profileEpochRef.current,
  }), []);

  const isProfileScopeCurrent = useCallback((scope: ProfileScope): boolean => {
    if (!mountedRef.current) return false;
    return (
      profileEpochRef.current === scope.epoch &&
      (useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID) ===
        scope.profileId
    );
  }, []);

  // The inline panel displays Plan/Normal runs only (Goal progress & delivery
  // flow into normal chat messages and the single GoalStatusStrip above input).
  const run =
    focusedRun && (!latestRun || focusedRun.id !== latestRun.id)
      ? focusedRun
      : latestRun;

  /** Discard a list GET that started before a mutation. */
  const beginMutation = () => {
    refreshSeqRef.current += 1;
    fetchAbortRef.current?.abort();
    fetchAbortRef.current = null;
  };

  /** Read-only planning state for the exact session a click targets. */
  const isPlanModeActiveFor = (targetSessionId: string): boolean => {
    const state = useChatStore.getState();
    if (state.activeSessionId !== targetSessionId) return false;
    return Boolean(
      state.sessions.find((session) => session.id === targetSessionId)?.planMode
    );
  };

  const setRunDetailsExpanded = (runId: string | null, expanded: boolean) => {
    if (!runId) return;
    setDetailsState({ runId, expanded });
  };

  // Bump synchronously the moment the selection changes, before React
  // commits, so a quick A -> B -> A cannot revive a pre-switch response.
  useEffect(
    () =>
      useProfileStore.subscribe((state, previous) => {
        const next = state.currentProfileId || DEFAULT_PROFILE_ID;
        const prev = previous.currentProfileId || DEFAULT_PROFILE_ID;
        if (next === prev) return;
        profileEpochRef.current += 1;
        refreshSeqRef.current += 1;
        actionEpochRef.current += 1;
        // Clear the shared snapshot synchronously so the strip cannot show
        // the previous Profile's goal/error/busy even for one frame.
        invalidateGoalRunScope();
        // Force a rebind even when a synchronous A -> B -> A batch leaves the
        // final rendered profile id equal to the starting one.
        setScopeGeneration((value) => value + 1);
        fetchAbortRef.current?.abort();
      }),
    []
  );

  // Session switches are React-state driven; invalidate the shared scope
  // synchronously as well so no out-of-session goal/error leaks.
  useEffect(
    () =>
      useChatStore.subscribe((state, previous) => {
        if (state.activeSessionId === previous.activeSessionId) return;
        invalidateGoalRunScope();
        // Same batched A -> B -> A protection as the profile subscription.
        setScopeGeneration((value) => value + 1);
        fetchAbortRef.current?.abort();
      }),
    []
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      profileEpochRef.current += 1;
      refreshSeqRef.current += 1;
      actionEpochRef.current += 1;
    };
  }, []);

  const refresh = useCallback(async () => {
    // Capture the scope/token before the first await; never re-read afterwards.
    const scope = captureProfileScope();
    const profileId = scope.profileId;
    const token = panelScopeTokenRef.current;
    if (!sessionId) {
      fetchAbortRef.current?.abort();
      fetchAbortRef.current = null;
      if (mountedRef.current) {
        setLatestRun(null);
        setFocusedRun(null);
        focusedRunIdRef.current = null;
        runsRef.current = [];
        setHeldRun(null);
      }
      publishGoalRuns(token, null, null);
      return;
    }
    const seq = ++refreshSeqRef.current;
    // Cancellable polling: a newer request (event refresh or poll tick)
    // supersedes the previous one instead of stacking.
    fetchAbortRef.current?.abort();
    const controller = new AbortController();
    fetchAbortRef.current = controller;
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const res = await coreFetch(
        runApiUrl(`/api/runs?sessionId=${encodeURIComponent(sessionId)}`, profileId),
        { cache: 'no-store', signal: controller.signal }
      );
      const data = await res.json().catch(() => ({}));
      if (
        seq !== refreshSeqRef.current ||
        !isProfileScopeCurrent(scope) ||
        useChatStore.getState().activeSessionId !== sessionId
      ) {
        return;
      }
      // A transient HTTP/malformed-body failure keeps the last snapshot. Only
      // a real successful list response may replace (or empty) the panel.
      if (!res.ok || !Array.isArray(data?.runs)) return;
      // The core filters by profile + session; repeat both here so a row from
      // another scope can never leak in (an old core that omits `profileId`
      // means `default`, and a missing/foreign sessionId is rejected).
      const runs: ExecutionRun[] = (data.runs as ExecutionRun[])
        .filter((item: ExecutionRun) => {
          if (!item || typeof item !== 'object') return false;
          if (typeof item.id !== 'string' || item.id.trim() === '') return false;
          if (item.sessionId !== sessionId) return false;
          return (item.profileId || DEFAULT_PROFILE_ID) === profileId;
        })
        .map((item: ExecutionRun) => ({
          ...item,
          profileId: item.profileId || DEFAULT_PROFILE_ID,
        }));
      runsRef.current = runs;
      // Publish Goal and standalone Plan together from this same scoped list.
      // The token/epoch prevents a stale response from republishing another
      // scope; an unchanged Goal never suppresses a changed Plan.
      if (
        token &&
        token.profileId === profileId &&
        token.sessionId === sessionId
      ) {
        publishGoalRuns(
          token,
          selectPublishedGoalRun(runs),
          selectPublishedPlanRun(runs)
        );
      }
      // Prefer a still-actionable run over a newer completed/cancelled one.
      // This keeps the paused goal visible after a standalone plan finishes.
      const latest: ExecutionRun | null =
        runs.find((item) => !CLOSED_RUN_STATUSES.has(item.status)) || runs[0] || null;
      // Re-resolve an explicitly opened older Goal by exact id. A historical
      // target that disappeared falls back to the latest run harmlessly.
      const focusId = focusedRunIdRef.current;
      let nextFocused = focusId
        ? runs.find((item) => item.id === focusId) || null
        : null;
      // Focus only matters while it points at a run other than the normal
      // latest one (a held/older Goal). This keeps the panel tracking latest
      // naturally when they are the same run.
      if (nextFocused && latest && nextFocused.id === latest.id) {
        nextFocused = null;
      }
      if (focusId && !nextFocused) {
        focusedRunIdRef.current = null;
      }
      if (mountedRef.current) {
        setFocusedRun(nextFocused);
      }
      const displayedId = (nextFocused || latest)?.id ?? null;
      if (displayedRunIdRef.current !== displayedId) {
        displayedRunIdRef.current = displayedId;
        // Run-bound drafts (review note, full-mode confirmation) never move
        // onto a different run.
        setReviewNote('');
        setPendingFullApproval((current) =>
          current && current.runId !== displayedId ? null : current
        );
      }
      if (
        editingRunIdRef.current &&
        displayedId !== editingRunIdRef.current
      ) {
        editingRunIdRef.current = null;
        setEditingRunId(null);
        setEditing(false);
        setActionError('运行已切换，编辑草稿已取消');
      }
      const held = runs.find((item) => Boolean(item.planningHold)) || null;
      setHeldRun(held && held.id !== latest?.id ? held : null);
      const goalRuns = runs.filter((item) => item.mode === 'goal');
      setGoalHistoryRuns(goalRuns);
      setLatestRun(latest);

      // Sync the active/latest Goal run directly into normal chat messages so
      // investigation, progress, blockers and final deliverables appear inline
      // in the conversation without a separate Goal management panel or drawer.
      const chatGoalRun =
        goalRuns.find((item) => !CLOSED_RUN_STATUSES.has(item.status)) ||
        goalRuns[0] ||
        null;
      if (chatGoalRun) {
        syncGoalRunToChat(chatGoalRun);
      }

      if (!latest || latest.mode === 'goal') return;

      // Baseline bookkeeping + one-shot notification for Plan/Normal runs.
      const stateKey = `${profileId}:${latest.id}:${latest.status}:${latest.updatedAt || ''}`;
      const tracker = noticeTrackerRef.current;
      if (
        tracker.profileId !== profileId ||
        tracker.sessionId !== sessionId
      ) {
        noticeTrackerRef.current = { sessionId, profileId, ready: true };
        NOTIFIED_RUN_STATES.add(stateKey);
      } else if (!tracker.ready) {
        tracker.ready = true;
        NOTIFIED_RUN_STATES.add(stateKey);
      } else if (NOTIFY_STATUSES.has(latest.status) && !NOTIFIED_RUN_STATES.has(stateKey)) {
        NOTIFIED_RUN_STATES.add(stateKey);
        appendRunNotice(latest);
      }
    } catch {
      // Keep the last known snapshot; a transient HTTP failure must never
      // publish empty runs. Polling will retry.
    } finally {
      clearTimeout(timeout);
      if (fetchAbortRef.current === controller) {
        fetchAbortRef.current = null;
      }
    }
  }, [sessionId, captureProfileScope, isProfileScopeCurrent]);

  // Keep the stable refresh registration pointed at the current closure.
  refreshRef.current = refresh;

  useEffect(() => {
    refreshSeqRef.current += 1;
    actionEpochRef.current += 1;
    editingRunIdRef.current = null;
    setEditingRunId(null);
    focusedRunIdRef.current = null;
    displayedRunIdRef.current = null;
    runsRef.current = [];
    // Bind the shared store to this Profile + session. Rebinding always bumps
    // the publication epoch, so a batched A -> B -> A switch cannot revive a
    // pre-switch snapshot.
    const scopeToken = setGoalRunScope({
      profileId: currentProfileId,
      sessionId: sessionId || null,
    });
    panelScopeTokenRef.current = scopeToken;
    // Also runs on profile/session changes: never render the previous
    // Profile's run (even when both profiles reuse the same session id).
    setLatestRun(null);
    setGoalHistoryRuns([]);
    setFocusedRun(null);
    setHeldRun(null);
    setDetailsState(null);
    setCriteriaNotice(null);
    setEditing(false);
    setBusy(null);
    setPendingFullApproval(null);
    setActionError(null);
    setReviewNote('');
    noticeTrackerRef.current = {
      sessionId: null,
      profileId: currentProfileId,
      ready: false,
    };

    // Subscribe to real-time SSE Goal events for this exact (profileId, sessionId).
    // Reconnects cleanly with afterSeq and never starts a second execution loop.
    const unsubscribeEvents = sessionId
      ? subscribeGoalEventStream({
          profileId: currentProfileId,
          sessionId,
        })
      : () => {};

    // Recursive timeout (not setInterval): the next poll starts only after the
    // previous refresh finishes, so slow cores cannot stack requests.
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = (delay: number) => {
      if (cancelled) return;
      timer = setTimeout(async () => {
        timer = null;
        await refresh();
        if (!cancelled) schedule(1500);
      }, delay);
    };
    void (async () => {
      await refresh();
      if (!cancelled) schedule(1500);
    })();

    return () => {
      cancelled = true;
      unsubscribeEvents();
      if (timer) clearTimeout(timer);
      refreshSeqRef.current += 1;
      fetchAbortRef.current?.abort();
      releaseGoalRunScope(scopeToken);
    };
    // scopeGeneration forces a fresh bind + GET even when profile/session
    // finish a batched A -> B -> A on their original ids.
  }, [refresh, currentProfileId, sessionId, scopeGeneration]);

  const request = async (
    scope: ProfileScope,
    runId: string,
    method: 'POST' | 'PATCH',
    path: string,
    body?: unknown
  ) => {
    const response = await coreFetch(
      runApiUrl(`/api/runs/${encodeURIComponent(runId)}${path}`, scope.profileId),
      {
        method,
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30000),
      }
    );
    if (!response.ok) {
      let detail = '';
      try {
        const data: any = await response.json();
        detail = data?.error || data?.message || '';
      } catch {}
      throw new Error(detail || `请求失败 (${response.status})`);
    }
  };

  const submitPlanRevision = async (kind: 'revise' | 'clarify') => {
    if (!run || run.mode !== 'plan') return;
    const text = planReviseInput.trim();
    if (!text) return;
    const scope = captureProfileScope();
    if ((run.profileId || DEFAULT_PROFILE_ID) !== scope.profileId) return;
    const runId = run.id;
    const epoch = actionEpochRef.current;
    beginMutation();
    setBusy(kind);
    setActionError(null);
    try {
      await request(scope, runId, 'POST', `/${kind}`, { feedback: text });
      if (isProfileScopeCurrent(scope) && actionEpochRef.current === epoch) {
        setPlanReviseInput('');
        await refresh();
      }
    } catch (error: any) {
      if (isProfileScopeCurrent(scope) && actionEpochRef.current === epoch) {
        setActionError(error?.message || '提交计划修订失败');
      }
    } finally {
      if (mountedRef.current && actionEpochRef.current === epoch) {
        setBusy(null);
      }
    }
  };

  const act = async (
    action: string,
    options: { permissionMode?: ApprovalMode; confirmedFull?: boolean; reviewNote?: string } = {},
    targetRun: ExecutionRun | null = run
  ) => {
    const subject = targetRun;
    if (!subject) return;
    const scope = captureProfileScope();
    // A profile/session change can land between the last render and this
    // click. Never dispatch a run that belongs to the scope we just left.
    if ((subject.profileId || DEFAULT_PROFILE_ID) !== scope.profileId) return;
    if (useChatStore.getState().activeSessionId !== subject.sessionId) return;
    const runId = subject.id;
    const runSessionId = subject.sessionId;
    const epoch = actionEpochRef.current;
    // A paused Goal held by read-only planning may only be resumed after the
    // user explicitly exits plan mode. No automatic resume exists.
    if (
      action === 'resume' &&
      subject.mode === 'goal' &&
      subject.status === 'paused' &&
      isPlanModeActiveFor(runSessionId)
    ) {
      setActionError('请先退出只读计划模式，再显式恢复目标');
      return;
    }
    if (action === 'approve') {
      // Bind the approval transaction to the mode the user currently sees.
      // Full mode is broad enough that it needs an explicit second step.
      const mode = options.permissionMode || useChatStore.getState().sessions.find((session) => session.id === runSessionId)?.approvalMode || 'ask';
      if (mode === 'full' && !options.confirmedFull) {
        setPendingFullApproval({
          runId: subject.id,
          planVersion: Number(subject.plan?.version) || 0,
          permissionMode: 'full',
        });
        setActionError(null);
        return;
      }
    }
    // A real mutation starts here: discard a list GET that raced ahead.
    beginMutation();
    setBusy(action);
    setActionError(null);
    try {
      if (action === 'review-approve' || action === 'review-reject') {
        await request(scope, runId, 'POST', '/review', {
          approved: action === 'review-approve',
          goalVersion: subject.goal?.version,
          planVersion: subject.plan?.version,
          verification: subject.verification,
          ...((options.reviewNote ?? reviewNote).trim() ? { note: (options.reviewNote ?? reviewNote).trim() } : {}),
        });
      } else if (action === 'promote') {
        await request(scope, runId, 'POST', '/promote', {});
      } else if (action === 'approve') {
        const mode = options.permissionMode || useChatStore.getState().sessions.find((session) => session.id === runSessionId)?.approvalMode || 'ask';
        await request(scope, runId, 'POST', '/approve', {
          // G2: bind approval to the pinned plan version and explicit mode.
          planVersion: subject.plan?.version,
          permissionMode: mode,
        });
      } else if (action === 'pause' || action === 'resume' || action === 'cancel') {
        // Shared real lifecycle path with the strip/store: same endpoint,
        // profile scope and error text. Approval/review/promote stay above.
        await requestGoalRunAction(
          {
            profileId: subject.profileId || DEFAULT_PROFILE_ID,
            sessionId: runSessionId,
            id: runId,
          },
          action
        );
      } else {
        await request(scope, runId, 'POST', `/${action}`);
      }
      // Drop every acknowledgement/state write once the Profile or session
      // changed while the action was in flight.
      if (
        !isProfileScopeCurrent(scope) ||
        useChatStore.getState().activeSessionId !== runSessionId
      ) {
        return;
      }
      if (action === 'pause' || action === 'resume' || action === 'cancel') {
        // The shared strip must show the acknowledged state even when the
        // authoritative refresh below fails (503/malformed/timeout).
        acknowledgeGoalRunAction(
          {
            profileId: subject.profileId || DEFAULT_PROFILE_ID,
            sessionId: runSessionId,
            id: runId,
          },
          action
        );
        const nextStatus = ACTION_RUN_STATUS[action];
        const withStatus = (current: ExecutionRun | null) =>
          current && current.id === runId
            ? { ...current, status: nextStatus }
            : current;
        setLatestRun(withStatus);
        setFocusedRun(withStatus);
        setGoalHistoryRuns((items) =>
          items.map((item) => (item.id === runId ? { ...item, status: nextStatus } : item))
        );
      }
      if (action === 'cancel') {
        // Clear the legacy session goal text only for this exact active goal.
        // A failed cancel throws above and never reaches this branch.
        clearLegacyGoalContextFor({
          profileId: subject.profileId || DEFAULT_PROFILE_ID,
          sessionId: runSessionId,
          id: runId,
        });
      } else if (action === 'review-approve' || action === 'review-reject') {
        setReviewNote('');
      } else if (action === 'approve') {
        setPendingFullApproval(null);
        const store = useChatStore.getState();
        if (runSessionId) {
          // The server cleared planning as part of the approved-plan
          // transition; mirror that acknowledgement on the right session.
          store.setSessionPlanMode(runSessionId, false);
        }
        if (store.activeSessionId === runSessionId && subject.mode !== 'plan') {
          // A standalone plan's goal text must not replace the original goal
          // that is still paused for planning.
          const goalText = subject.goal?.description || subject.goal?.name || '';
          if (goalText) store.setSessionGoal(goalText);
        }
      }
      await refresh();
    } catch (error: any) {
      if (
        epoch === actionEpochRef.current &&
        isProfileScopeCurrent(scope)
      ) {
        setActionError(error?.message || '操作失败，请重试');
      }
    } finally {
      if (isProfileScopeCurrent(scope)) setBusy(null);
    }
  };

  /**
   * Second step for a full-mode approval. Re-check that the user is still
   * looking at the same plan version and the same broad mode before sending.
   */
  const confirmFullApproval = async (targetRun: ExecutionRun | null = run) => {
    if (!targetRun || !pendingFullApproval) return;
    const expectedVersion = Number(targetRun.plan?.version) || 0;
    if (
      targetRun.id !== pendingFullApproval.runId ||
      useSettingsStore.getState().approvalMode !== 'full' ||
      expectedVersion !== pendingFullApproval.planVersion
    ) {
      setPendingFullApproval(null);
      setActionError('权限模式、运行或计划版本已变化，请重新确认批准。');
      return;
    }
    await act('approve', { permissionMode: 'full', confirmedFull: true }, targetRun);
  };

  /**
   * Explicitly restore the goal that planning paused. Deliberately never
   * touches the session goal text or the currently displayed run.
   */
  const restoreHeldRun = async () => {
    if (!heldRun) return;
    const scope = captureProfileScope();
    if ((heldRun.profileId || DEFAULT_PROFILE_ID) !== scope.profileId) return;
    const runId = heldRun.id;
    const runSessionId = heldRun.sessionId;
    if (useChatStore.getState().activeSessionId !== runSessionId) return;
    // Read-only planning must be exited first; this is never automatic.
    if (heldRun.status === 'paused' && isPlanModeActiveFor(runSessionId)) {
      setActionError('请先退出只读计划模式，再显式恢复目标');
      return;
    }
    const epoch = actionEpochRef.current;
    beginMutation();
    setBusy('restore-held');
    setActionError(null);
    try {
      // Only this explicit click resumes the goal paused by planning.
      await requestGoalRunAction(
        {
          profileId: heldRun.profileId || DEFAULT_PROFILE_ID,
          sessionId: runSessionId,
          id: runId,
        },
        'resume'
      );
      if (
        !isProfileScopeCurrent(scope) ||
        useChatStore.getState().activeSessionId !== runSessionId
      ) {
        return;
      }
      // Keep the strip and this panel accurate if the refresh below fails.
      acknowledgeGoalRunAction(
        {
          profileId: heldRun.profileId || DEFAULT_PROFILE_ID,
          sessionId: runSessionId,
          id: runId,
        },
        'resume'
      );
      const withRunningStatus = (current: ExecutionRun | null) =>
        current && current.id === runId
          ? { ...current, status: 'running' as RunStatus }
          : current;
      setLatestRun(withRunningStatus);
      setFocusedRun(withRunningStatus);
      // The explicit restore consumed this banner; a failed refresh must not
      // keep an enabled resume control for an already-resumed goal.
      setHeldRun((current) =>
        current && current.id === runId ? null : current
      );
      await refresh();
    } catch (error: any) {
      if (
        epoch === actionEpochRef.current &&
        isProfileScopeCurrent(scope)
      ) {
        setActionError(error?.message || '恢复原目标失败');
      }
    } finally {
      if (isProfileScopeCurrent(scope)) setBusy(null);
    }
  };

  /** Open the real plan/criteria editor for an explicit run only. */
  const beginEditing = (target: ExecutionRun) => {
    if (!target.plan) return;
    editingRunIdRef.current = target.id;
    setEditingRunId(target.id);
    setEditing(true);
    setRunDetailsExpanded(target.id, true);
    setCriteriaNotice(null);
    setActionError(null);
    setDraftSummary(target.plan.summary || '');
    setDraftGoalDescription(target.goal?.description || '');
    setDraftExpectedOutcome(target.goal?.expectedOutcome || '');
    setDraftBudgetCalls(
      target.budget?.maxModelCalls != null ? String(target.budget.maxModelCalls) : ''
    );
    setDraftBudgetMinutes(
      target.budget?.maxWallClockMs != null
        ? String(Math.round(target.budget.maxWallClockMs / 60000))
        : ''
    );
    setDraftBudgetFailures(
      target.budget?.maxConsecutiveFailures != null
        ? String(target.budget.maxConsecutiveFailures)
        : ''
    );
    const sourceCriteria =
      target.plan.acceptance && target.plan.acceptance.length > 0
        ? target.plan.acceptance
        : target.goal?.successCriteria || [];
    setDraftCriteria(
      sourceCriteria.map((criterion, index) => ({
        id: criterion.id || `check-${Date.now()}-${index}`,
        description: criterion.description || '',
        type: criterion.type || 'manual',
        path: criterion.path || '',
        contains: criterion.contains || '',
        command: criterion.command || '',
        expectedExitCode:
          criterion.expectedExitCode !== undefined && criterion.expectedExitCode !== null
            ? String(criterion.expectedExitCode)
            : '',
        field: criterion.field || '',
        equals:
          criterion.equals === undefined || criterion.equals === null
            ? ''
            : typeof criterion.equals === 'string'
              ? criterion.equals
              : JSON.stringify(criterion.equals) ?? '',
      }))
    );
    setDraftTasks(
      (target.plan.tasks || []).map((task) => ({
        id: task.id,
        title: task.title || '',
        description: task.description || '',
        agentRole: task.agentRole || '',
        dependsOn: (task.dependsOn || []).join(', '),
        maxRetries: task.maxRetries !== undefined && task.maxRetries !== null ? String(task.maxRetries) : '',
      }))
    );
  };

  const startEditing = () => {
    if (run) beginEditing(run);
  };

  const cancelEditing = () => {
    editingRunIdRef.current = null;
    setEditingRunId(null);
    setEditing(false);
    setActionError(null);
  };

  const updateDraftTask = (id: string, patch: Partial<EditableTask>) => {
    setDraftTasks((previous) =>
      previous.map((task) => (task.id === id ? { ...task, ...patch } : task))
    );
  };

  const addDraftTask = () => {
    setDraftTasks((previous) => [
      ...previous,
      {
        id: `task-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        title: '',
        description: '',
        agentRole: '',
        dependsOn: '',
        maxRetries: '',
      },
    ]);
  };

  const removeDraftTask = (id: string) => {
    setDraftTasks((previous) => previous.filter((task) => task.id !== id));
  };

  const updateDraftCriterion = (id: string, patch: Partial<EditableCriterion>) => {
    setDraftCriteria((previous) =>
      previous.map((criterion) => (criterion.id === id ? { ...criterion, ...patch } : criterion))
    );
  };

  const addDraftCriterion = () => {
    setDraftCriteria((previous) => [
      ...previous,
      {
        id: `check-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        description: '',
        type: 'manual',
      },
    ]);
  };

  const removeDraftCriterion = (id: string) => {
    setDraftCriteria((previous) => previous.filter((criterion) => criterion.id !== id));
  };

  const savePlan = async (targetRun: ExecutionRun | null = run) => {
    if (!targetRun) return;
    if (editingRunIdRef.current && editingRunIdRef.current !== targetRun.id) {
      setActionError('运行已切换，请重新打开计划再编辑');
      setEditing(false);
      editingRunIdRef.current = null;
      setEditingRunId(null);
      return;
    }
    const targetRunId = editingRunIdRef.current || targetRun.id;
    const runSessionId = targetRun.sessionId;
    const knownIds = draftTasks.map((task) => task.id);
    const payloadTasks: RunTask[] = [];
    for (const draft of draftTasks) {
      const title = draft.title.trim();
      if (!title) {
        setActionError('任务标题不能为空');
        return;
      }
      const original = (targetRun.plan?.tasks || []).find((task) => task.id === draft.id);
      const retryRaw = draft.maxRetries.trim();
      const retries = retryRaw === '' ? undefined : Number(retryRaw);
      if (retries !== undefined && (!Number.isFinite(retries) || retries < 0)) {
        setActionError('最大重试次数必须是非负数字');
        return;
      }
      // The editor shows 1-based indexes; convert them to real task ids and
      // reject dangling references instead of silently dropping them and
      // running the dependent step too early.
      const dependsOn = draft.dependsOn
        .split(/[,，]/)
        .map((item) => item.trim())
        .filter(Boolean)
        .map((item) => {
          if (/^\d+$/.test(item)) {
            return draftTasks[Number(item) - 1]?.id || item;
          }
          return item;
        });
      const missing = dependsOn.find((dep) => !knownIds.includes(dep));
      if (missing) {
        setActionError(`依赖任务不存在：${missing}（请填序号或任务 ID）`);
        return;
      }
      payloadTasks.push({
        ...(original || {}),
        id: draft.id,
        title,
        description: draft.description.trim() || undefined,
        agentRole: draft.agentRole.trim() || undefined,
        dependsOn,
        status: original?.status || 'pending',
        ...(retries !== undefined ? { maxRetries: retries } : {}),
      });
    }
    if (payloadTasks.length === 0) {
      setActionError('计划至少需要一个任务');
      return;
    }

    const acceptancePayload: AcceptanceCheck[] = [];
    for (const criterion of draftCriteria) {
      const description = criterion.description.trim();
      if (!description) {
        setActionError('验收条件描述不能为空');
        return;
      }
      const type = criterion.type || 'manual';
      const item: AcceptanceCheck = { id: criterion.id, description, type };
      if (
        type === 'file_exists' ||
        type === 'file_not_exists' ||
        type === 'file_contains' ||
        type === 'json_field'
      ) {
        const path = criterion.path?.trim();
        if (!path) {
          setActionError(`${type} 验收必须填写路径`);
          return;
        }
        item.path = path;
      }
      if (type === 'file_contains') {
        const contains = criterion.contains?.trim();
        if (!contains) {
          setActionError('file_contains 验收必须填写要包含的文本');
          return;
        }
        item.contains = contains;
      }
      if (type === 'command') {
        const command = criterion.command?.trim();
        if (!command) {
          setActionError('command 验收必须填写命令');
          return;
        }
        item.command = command;
        const exitCodeRaw = criterion.expectedExitCode?.trim();
        if (exitCodeRaw) {
          const exitCode = Number(exitCodeRaw);
          if (!Number.isInteger(exitCode)) {
            setActionError('预期退出码必须是整数');
            return;
          }
          item.expectedExitCode = exitCode;
        }
      }
      if (type === 'json_field') {
        const field = criterion.field?.trim();
        if (field) item.field = field;
        if (criterion.equals && criterion.equals.trim()) {
          // Accept typed JSON values (true/1/{"a":1}); fall back to a string.
          try {
            item.equals = JSON.parse(criterion.equals);
          } catch {
            item.equals = criterion.equals;
          }
        }
      }
      acceptancePayload.push(item);
    }

    const budget: Record<string, number> = {};
    const callsRaw = draftBudgetCalls.trim();
    if (callsRaw) {
      const calls = Number(callsRaw);
      if (!Number.isFinite(calls) || calls <= 0) {
        setActionError('模型调用上限必须是正整数');
        return;
      }
      budget.maxModelCalls = calls;
    }
    const minutesRaw = draftBudgetMinutes.trim();
    if (minutesRaw) {
      const minutes = Number(minutesRaw);
      if (!Number.isFinite(minutes) || minutes <= 0) {
        setActionError('时间预算必须是正整数（分钟）');
        return;
      }
      budget.maxWallClockMs = Math.round(minutes * 60000);
    }
    const failuresRaw = draftBudgetFailures.trim();
    if (failuresRaw) {
      const failures = Number(failuresRaw);
      if (!Number.isFinite(failures) || failures <= 0) {
        setActionError('连续失败上限必须是正整数');
        return;
      }
      budget.maxConsecutiveFailures = failures;
    }

    const scope = captureProfileScope();
    if ((targetRun.profileId || DEFAULT_PROFILE_ID) !== scope.profileId) return;
    if (useChatStore.getState().activeSessionId !== runSessionId) return;
    beginMutation();
    setBusy('save-plan');
    setActionError(null);
    try {
      await request(scope, targetRunId, 'PATCH', '/plan', {
        summary: draftSummary.trim(),
        tasks: payloadTasks,
        goalDescription: draftGoalDescription.trim(),
        expectedOutcome: draftExpectedOutcome.trim(),
        acceptance: acceptancePayload,
        ...(Object.keys(budget).length > 0 ? { budget } : {}),
      });
      if (
        !isProfileScopeCurrent(scope) ||
        useChatStore.getState().activeSessionId !== runSessionId
      ) {
        return;
      }
      editingRunIdRef.current = null;
      setEditingRunId(null);
      setEditing(false);
      await refresh();
    } catch (error: any) {
      if (isProfileScopeCurrent(scope)) {
        setActionError(error?.message || '保存计划失败');
      }
    } finally {
      if (isProfileScopeCurrent(scope)) setBusy(null);
    }
  };

  const resetFailedSteps = async (targetRun: ExecutionRun | null = run) => {
    if (!targetRun) return;
    const scope = captureProfileScope();
    if ((targetRun.profileId || DEFAULT_PROFILE_ID) !== scope.profileId) return;
    const runId = targetRun.id;
    const runSessionId = targetRun.sessionId;
    if (useChatStore.getState().activeSessionId !== runSessionId) return;
    beginMutation();
    setBusy('reset-failed');
    setActionError(null);
    try {
      await request(scope, runId, 'PATCH', '/plan', { resetFailedTasks: true });
      if (
        !isProfileScopeCurrent(scope) ||
        useChatStore.getState().activeSessionId !== runSessionId
      ) {
        return;
      }
      await refresh();
    } catch (error: any) {
      if (isProfileScopeCurrent(scope)) {
        setActionError(error?.message || '重置失败步骤失败');
      }
    } finally {
      if (isProfileScopeCurrent(scope)) setBusy(null);
    }
  };

  /** Leave a focused historical Goal and return to the newest run. */
  const showLatestRun = () => {
    if (!focusedRun) return;
    if (editingRunIdRef.current && editingRunIdRef.current !== latestRun?.id) {
      editingRunIdRef.current = null;
      setEditingRunId(null);
      setEditing(false);
      setActionError('运行已切换，编辑草稿已取消');
    }
    focusedRunIdRef.current = null;
    setFocusedRun(null);
    setRunDetailsExpanded(latestRun?.id ?? null, true);
    const nextDisplayedId = latestRun?.id ?? null;
    if (displayedRunIdRef.current !== nextDisplayedId) {
      displayedRunIdRef.current = nextDisplayedId;
      setReviewNote('');
      setPendingFullApproval((current) =>
        current && current.runId !== nextDisplayedId ? null : current
      );
    }
  };

  /**
   * Consume an open-details request from the strip/message actions. Scope is
   * re-checked against live stores before and after the forced refresh. If the
   * target id is absent from the current scoped list, fetch once and retry;
   * a missing historical target is harmless.
   */
  const handleFocusRequest = async (request: GoalRunFocusRequest) => {
    if (!mountedRef.current) return;
    const liveProfile =
      useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID;
    const liveSession = useChatStore.getState().activeSessionId;
    if (
      liveProfile !== request.profileId ||
      liveSession !== request.sessionId ||
      currentProfileId !== request.profileId ||
      sessionId !== request.sessionId
    ) {
      return;
    }
    // The store nonce makes a re-delivered request harmless.
    if (request.nonce <= lastFocusNonceRef.current) return;
    lastFocusNonceRef.current = request.nonce;
    const findTarget = () =>
      runsRef.current.find(
        (item) =>
          item.id === request.id &&
          item.sessionId === request.sessionId &&
          (item.profileId || DEFAULT_PROFILE_ID) === request.profileId
      ) || null;
    let target = findTarget();
    if (!target) {
      await refresh();
      const profileAfter =
        useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID;
      if (
        profileAfter !== request.profileId ||
        useChatStore.getState().activeSessionId !== request.sessionId
      ) {
        return;
      }
      target = findTarget();
    }
    // A newer focus request (higher nonce) wins if it arrived while we were
    // refreshing.
    if (request.nonce !== lastFocusNonceRef.current) return;
    if (!target) return;
    if ((target.profileId || DEFAULT_PROFILE_ID) !== request.profileId) return;
    setCriteriaNotice(null);
    if (target.mode === 'goal') {
      return;
    }

    setRunDetailsExpanded(target.id, true);
    focusedRunIdRef.current = target.id;
    setFocusedRun(target);
    if (displayedRunIdRef.current !== target.id) {
      displayedRunIdRef.current = target.id;
      setReviewNote('');
      setPendingFullApproval((current) =>
        current && current.runId !== target.id ? null : current
      );
    }
    // Pending drafts never move onto a different run.
    if (editingRunIdRef.current && editingRunIdRef.current !== target.id) {
      editingRunIdRef.current = null;
      setEditingRunId(null);
      setEditing(false);
      setActionError('运行已切换，编辑草稿已取消');
    }
    // Only an explicit edit request enters the existing real editor, and only
    // when the existing safe rules allow editing this plan. Otherwise keep the
    // details open and explain the actionable reason instead of silently
    // ignoring the request.
    if (request.editCriteria) {
      if (runPlanEditable(target)) {
        beginEditing(target);
      } else {
        setRunDetailsExpanded(target.id, true);
        setCriteriaNotice(criteriaEditBlockedReason(target));
      }
    }
    requestAnimationFrame(() => {
      document
        .getElementById('cortex-run-panel')
        ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  };

  const focusRequestRef = useRef(handleFocusRequest);
  focusRequestRef.current = handleFocusRequest;

  // Stable registration: the store signals this panel for immediate refresh
  // and for focus/close requests. RunPanel stays the only list GET authority.
  useEffect(() => {
    const unregisterRefresh = registerGoalRunRefreshHandler({
      refresh: () => {
        void refreshRef.current();
      },
      invalidate: () => {
        // A mutation started: discard any list GET that raced ahead of it.
        refreshSeqRef.current += 1;
        fetchAbortRef.current?.abort();
      },
    });
    const unregisterFocus = subscribeGoalRunFocus((request) => {
      void focusRequestRef.current(request);
    });
    return () => {
      unregisterRefresh();
      unregisterFocus();
    };
  }, []);

  const scrollToSourceMessage = (messageId: string) => {
    document
      .getElementById(`cortex-user-message-${messageId}`)
      ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  // Render-time guard: never expose another Profile/session run, even for the
  // frame before the scope-change reset effect has run.
  // Goal runs NEVER mount an inline panel or management drawer; only Plan /
  // Normal runs render inline here.
  const scopedInlineRun =
    run &&
    run.mode !== 'goal' &&
    (run.profileId || DEFAULT_PROFILE_ID) === currentProfileId &&
    run.sessionId === sessionId
      ? run
      : null;

  const selectedGoal = goalHistoryRuns.find((item) => !CLOSED_RUN_STATUSES.has(item.status)) || goalHistoryRuns[0];
  const reviewGoal = selectedGoal && selectedGoal.sessionId === sessionId &&
    (selectedGoal.profileId || DEFAULT_PROFILE_ID) === currentProfileId &&
    needsGoalReview(selectedGoal)
      ? selectedGoal : null;
  const goalReview = reviewGoal ? (
    <GoalReview key={`${currentProfileId}:${sessionId}:${reviewGoal.id}`} checks={reviewGoal.verification!.checks!}
      busy={busy !== null} error={actionError}
      onReview={(approved, note) => void act(approved ? 'review-approve' : 'review-reject', { reviewNote: note }, reviewGoal)} />
  ) : null;

  const scopedGoalForEffect = selectedGoal && selectedGoal.sessionId === sessionId &&
    (selectedGoal.profileId || DEFAULT_PROFILE_ID) === currentProfileId ? selectedGoal : null;
  const hasUnknownEffect = (item: ExecutionRun | null) => Boolean(item &&
    (item.plan?.tasks.some((task) => task.action?.effect === 'unknown') ||
     item.verificationActions?.some((action) => action.effect === 'unknown')));
  const effectTarget = hasUnknownEffect(scopedGoalForEffect) ? scopedGoalForEffect : scopedInlineRun;
  const effectReview = effectTarget ? <RunEffectReview key={`${currentProfileId}:${sessionId}:${effectTarget.id}`}
    run={effectTarget} onReview={async (input: EffectReviewInput) => {
      const scope = captureProfileScope();
      if ((effectTarget.profileId || DEFAULT_PROFILE_ID) !== scope.profileId ||
          useChatStore.getState().activeSessionId !== effectTarget.sessionId) throw new Error('会话已切换，请刷新后核对。');
      beginMutation();
      await request(scope, effectTarget.id, 'POST', '/effects/review', input);
      if (isProfileScopeCurrent(scope) && useChatStore.getState().activeSessionId === effectTarget.sessionId) {
        await refreshRef.current();
      }
    }} /> : null;

  if (!scopedInlineRun || !run) {
    return <>{goalReview}{effectReview}</>;
  }

  const renderPlanEditor = (targetRun: ExecutionRun) => (
    <div className="rounded-xl border border-blue-200 bg-blue-50/40 p-2.5 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[10px] font-semibold text-slate-600">
          {targetRun.mode === 'goal' ? '编辑目标与计划' : '编辑计划'}
        </span>
        <span className="text-[9px] text-slate-400">仅非执行状态可保存</span>
      </div>
      <textarea
        value={draftSummary}
        onChange={(event) => setDraftSummary(event.target.value)}
        rows={2}
        placeholder="计划摘要"
        className="w-full rounded-lg border border-slate-200 bg-white/90 px-2 py-1.5 text-[11px] text-slate-700 outline-none focus:ring-2 focus:ring-blue-500/20 resize-none"
      />

      <details open className="rounded-lg border border-slate-200 bg-white/80 px-2 py-1.5">
        <summary className="flex list-none cursor-pointer items-center justify-between gap-2 [&::-webkit-details-marker]:hidden">
          <span className="flex items-center gap-1 text-[10px] font-semibold text-slate-600">
            <span className="material-symbols-outlined text-[13px] text-amber-600">flag</span>
            目标信息
          </span>
          <span className="material-symbols-outlined text-[14px] text-slate-400">expand_more</span>
        </summary>
        <div className="mt-1.5 space-y-1.5">
          <label className="block">
            <span className="mb-0.5 block text-[9px] text-slate-400">
              目标描述（留空保持原值）
            </span>
            <textarea
              value={draftGoalDescription}
              onChange={(event) => setDraftGoalDescription(event.target.value)}
              rows={2}
              placeholder="目标描述"
              className="w-full rounded-md border border-slate-200 px-2 py-1 text-[10px] text-slate-700 outline-none focus:ring-2 focus:ring-blue-500/20 resize-none"
            />
          </label>
          <label className="block">
            <span className="mb-0.5 block text-[9px] text-slate-400">预期成果</span>
            <textarea
              value={draftExpectedOutcome}
              onChange={(event) => setDraftExpectedOutcome(event.target.value)}
              rows={2}
              placeholder="预期成果"
              className="w-full rounded-md border border-slate-200 px-2 py-1 text-[10px] text-slate-700 outline-none focus:ring-2 focus:ring-blue-500/20 resize-none"
            />
          </label>
          <div className="mb-1 text-[9px] text-slate-400">
            预算（留空保持原值）
          </div>
          <div className="grid grid-cols-3 gap-1.5">
            <label className="block">
              <span className="mb-0.5 block text-[9px] text-slate-400">调用上限</span>
              <input
                type="number"
                min={1}
                value={draftBudgetCalls}
                onChange={(event) => setDraftBudgetCalls(event.target.value)}
                placeholder="40"
                className="w-full rounded-md border border-slate-200 px-2 py-1 text-[10px] text-slate-700 outline-none focus:ring-2 focus:ring-blue-500/20"
              />
            </label>
            <label className="block">
              <span className="mb-0.5 block text-[9px] text-slate-400">时间(分钟)</span>
              <input
                type="number"
                min={1}
                value={draftBudgetMinutes}
                onChange={(event) => setDraftBudgetMinutes(event.target.value)}
                placeholder="45"
                className="w-full rounded-md border border-slate-200 px-2 py-1 text-[10px] text-slate-700 outline-none focus:ring-2 focus:ring-blue-500/20"
              />
            </label>
            <label className="block">
              <span className="mb-0.5 block text-[9px] text-slate-400">连续失败上限</span>
              <input
                type="number"
                min={1}
                value={draftBudgetFailures}
                onChange={(event) => setDraftBudgetFailures(event.target.value)}
                placeholder="3"
                className="w-full rounded-md border border-slate-200 px-2 py-1 text-[10px] text-slate-700 outline-none focus:ring-2 focus:ring-blue-500/20"
              />
            </label>
          </div>
        </div>
      </details>

      <details open className="rounded-lg border border-slate-200 bg-white/80 px-2 py-1.5">
        <summary className="flex list-none cursor-pointer items-center justify-between gap-2 [&::-webkit-details-marker]:hidden">
          <span className="flex items-center gap-1 text-[10px] font-semibold text-slate-600">
            <span className="material-symbols-outlined text-[13px] text-emerald-600">fact_check</span>
            验收条件
          </span>
          <span className="flex items-center gap-1 shrink-0">
            <span className="text-[9px] font-mono text-slate-400">{draftCriteria.length}</span>
            <span className="material-symbols-outlined text-[14px] text-slate-400">expand_more</span>
          </span>
        </summary>
        <div className="mt-1.5 space-y-1.5">
          {draftCriteria.map((criterion, index) => {
            const type = criterion.type || 'manual';
            return (
              <div
                key={criterion.id}
                className="rounded-lg border border-slate-200 bg-white/90 p-2 space-y-1.5"
              >
                <div className="flex items-center gap-1.5">
                  <span className="w-4 shrink-0 text-[9px] font-mono text-slate-400">
                    {index + 1}
                  </span>
                  <input
                    value={criterion.description}
                    onChange={(event) =>
                      updateDraftCriterion(criterion.id, { description: event.target.value })
                    }
                    placeholder="验收条件描述"
                    className="min-w-0 flex-1 rounded-md border border-slate-200 px-2 py-1 text-[11px] text-slate-700 outline-none focus:ring-2 focus:ring-blue-500/20"
                  />
                  <button
                    type="button"
                    onClick={() => removeDraftCriterion(criterion.id)}
                    className="w-6 h-6 shrink-0 rounded-md hover:bg-rose-50 text-slate-400 hover:text-rose-500 flex items-center justify-center"
                    title="删除验收条件"
                  >
                    <span className="material-symbols-outlined text-[14px]">delete</span>
                  </button>
                </div>
                <SelectMenu
                  value={type}
                  options={[
                    ...(CRITERION_TYPES.every((option) => option.value !== type)
                      ? [{ value: type, label: type }]
                      : []),
                    ...CRITERION_TYPES,
                  ]}
                  onChange={(value) =>
                    updateDraftCriterion(criterion.id, { type: value })
                  }
                  ariaLabel="验收条件类型"
                  className="w-full rounded-md border border-slate-200 bg-white px-2 py-1 text-[10px] text-slate-700 focus-visible:ring-2 focus-visible:ring-blue-500/20"
                />
                {(type === 'file_exists' ||
                  type === 'file_not_exists' ||
                  type === 'file_contains' ||
                  type === 'json_field') && (
                  <input
                    value={criterion.path || ''}
                    onChange={(event) =>
                      updateDraftCriterion(criterion.id, { path: event.target.value })
                    }
                    placeholder="文件路径"
                    className="w-full rounded-md border border-slate-200 px-2 py-1 text-[10px] text-slate-700 outline-none focus:ring-2 focus:ring-blue-500/20"
                  />
                )}
                {type === 'file_contains' && (
                  <input
                    value={criterion.contains || ''}
                    onChange={(event) =>
                      updateDraftCriterion(criterion.id, { contains: event.target.value })
                    }
                    placeholder="文件需包含的文本"
                    className="w-full rounded-md border border-slate-200 px-2 py-1 text-[10px] text-slate-700 outline-none focus:ring-2 focus:ring-blue-500/20"
                  />
                )}
                {type === 'command' && (
                  <div className="grid grid-cols-[1fr_96px] gap-1.5">
                    <input
                      value={criterion.command || ''}
                      onChange={(event) =>
                        updateDraftCriterion(criterion.id, { command: event.target.value })
                      }
                      placeholder="要执行的命令"
                      className="min-w-0 rounded-md border border-slate-200 px-2 py-1 text-[10px] text-slate-700 outline-none focus:ring-2 focus:ring-blue-500/20"
                    />
                    <input
                      type="number"
                      value={criterion.expectedExitCode || ''}
                      onChange={(event) =>
                        updateDraftCriterion(criterion.id, {
                          expectedExitCode: event.target.value,
                        })
                      }
                      placeholder="退出码"
                      className="min-w-0 rounded-md border border-slate-200 px-2 py-1 text-[10px] text-slate-700 outline-none focus:ring-2 focus:ring-blue-500/20"
                    />
                  </div>
                )}
                {type === 'json_field' && (
                  <div className="grid grid-cols-2 gap-1.5">
                    <input
                      value={criterion.field || ''}
                      onChange={(event) =>
                        updateDraftCriterion(criterion.id, { field: event.target.value })
                      }
                      placeholder="字段路径"
                      className="min-w-0 rounded-md border border-slate-200 px-2 py-1 text-[10px] text-slate-700 outline-none focus:ring-2 focus:ring-blue-500/20"
                    />
                    <input
                      value={criterion.equals || ''}
                      onChange={(event) =>
                        updateDraftCriterion(criterion.id, { equals: event.target.value })
                      }
                      placeholder='期望值（JSON，如 true / 123 / "文本"）'
                      className="min-w-0 rounded-md border border-slate-200 px-2 py-1 text-[10px] text-slate-700 outline-none focus:ring-2 focus:ring-blue-500/20"
                    />
                  </div>
                )}
              </div>
            );
          })}
          {draftCriteria.length === 0 && (
            <p className="text-[10px] text-slate-400">尚未添加验收条件</p>
          )}
          <button
            type="button"
            onClick={addDraftCriterion}
            className="w-full py-1 rounded-lg border border-dashed border-emerald-300 text-emerald-600 text-[10px] font-semibold hover:bg-emerald-50 flex items-center justify-center gap-1"
          >
            <span className="material-symbols-outlined text-[14px]">add</span>
            添加验收条件
          </button>
        </div>
      </details>

      <details open className="rounded-lg border border-slate-200 bg-white/80 px-2 py-1.5">
        <summary className="flex list-none cursor-pointer items-center justify-between gap-2 [&::-webkit-details-marker]:hidden">
          <span className="flex items-center gap-1 text-[10px] font-semibold text-slate-600">
            <span className="material-symbols-outlined text-[13px] text-indigo-600">checklist</span>
            任务列表
          </span>
          <span className="flex items-center gap-1 shrink-0">
            <span className="text-[9px] font-mono text-slate-400">{draftTasks.length}</span>
            <span className="material-symbols-outlined text-[14px] text-slate-400">expand_more</span>
          </span>
        </summary>
        <div className="mt-1.5 space-y-2">
          {draftTasks.map((draft, index) => (
            <div
              key={draft.id}
              className="rounded-lg border border-slate-200 bg-white/90 p-2 space-y-1.5"
            >
              <div className="flex items-center gap-1.5">
                <span className="w-4 shrink-0 text-[9px] font-mono text-slate-400">
                  {index + 1}
                </span>
                <input
                  value={draft.title}
                  onChange={(event) =>
                    updateDraftTask(draft.id, { title: event.target.value })
                  }
                  placeholder="任务标题"
                  className="min-w-0 flex-1 rounded-md border border-slate-200 px-2 py-1 text-[11px] text-slate-700 outline-none focus:ring-2 focus:ring-blue-500/20"
                />
                <button
                  type="button"
                  onClick={() => removeDraftTask(draft.id)}
                  className="w-6 h-6 shrink-0 rounded-md hover:bg-rose-50 text-slate-400 hover:text-rose-500 flex items-center justify-center"
                  title="删除任务"
                >
                  <span className="material-symbols-outlined text-[14px]">delete</span>
                </button>
              </div>
              <textarea
                value={draft.description}
                onChange={(event) =>
                  updateDraftTask(draft.id, { description: event.target.value })
                }
                rows={2}
                placeholder="描述（可选）"
                className="w-full rounded-md border border-slate-200 px-2 py-1 text-[10px] text-slate-700 outline-none focus:ring-2 focus:ring-blue-500/20 resize-none"
              />
              <div className="grid grid-cols-2 gap-1.5">
                <input
                  value={draft.agentRole}
                  onChange={(event) =>
                    updateDraftTask(draft.id, { agentRole: event.target.value })
                  }
                  placeholder="角色（如 coder）"
                  className="min-w-0 rounded-md border border-slate-200 px-2 py-1 text-[10px] text-slate-700 outline-none focus:ring-2 focus:ring-blue-500/20"
                />
                <input
                  type="number"
                  min={0}
                  value={draft.maxRetries}
                  onChange={(event) =>
                    updateDraftTask(draft.id, { maxRetries: event.target.value })
                  }
                  placeholder="最大重试次数"
                  className="min-w-0 rounded-md border border-slate-200 px-2 py-1 text-[10px] text-slate-700 outline-none focus:ring-2 focus:ring-blue-500/20"
                />
              </div>
              <input
                value={draft.dependsOn}
                onChange={(event) =>
                  updateDraftTask(draft.id, { dependsOn: event.target.value })
                }
                placeholder="依赖序号（从 1 开始）或任务 ID，逗号分隔"
                className="w-full rounded-md border border-slate-200 px-2 py-1 text-[10px] text-slate-700 outline-none focus:ring-2 focus:ring-blue-500/20"
              />
            </div>
          ))}
        </div>

        <button
          type="button"
          onClick={addDraftTask}
          className="mt-1.5 w-full py-1 rounded-lg border border-dashed border-blue-300 text-blue-600 text-[10px] font-semibold hover:bg-blue-50 flex items-center justify-center gap-1"
        >
          <span className="material-symbols-outlined text-[14px]">add</span>
          添加任务
        </button>
      </details>

      <div className="flex items-center gap-1.5 pt-0.5">
        <button
          type="button"
          onClick={() => void savePlan(targetRun)}
          disabled={busy !== null}
          className="px-2.5 py-1 rounded-lg bg-blue-600 text-white text-[10px] font-semibold disabled:opacity-40 cursor-pointer"
        >
          {busy === 'save-plan' ? '保存中...' : '保存修改'}
        </button>
        <button
          type="button"
          onClick={cancelEditing}
          disabled={busy !== null}
          className="px-2.5 py-1 rounded-lg bg-slate-100 text-slate-600 text-[10px] font-semibold disabled:opacity-40 cursor-pointer"
        >
          取消
        </button>
      </div>
    </div>
  );

  const inlineRun = scopedInlineRun;
  const detailsExpanded =
    detailsState && detailsState.runId === inlineRun.id
      ? detailsState.expanded
      : true;
  const resumeBlockedByPlanMode = false;
  const heldByPlanMode = planMode && heldRun?.status === 'paused';

  const plan = inlineRun.plan || null;
  const tasks = plan?.tasks || [];
  const completedTasks = tasks.filter((task) => task.status === 'completed').length;
  const statusMeta =
    inlineRun.mode === 'plan' && inlineRun.planState && PLAN_STATE_META[inlineRun.planState]
      ? PLAN_STATE_META[inlineRun.planState]
      : STATUS_META[inlineRun.status] || { label: inlineRun.status, cls: 'bg-slate-100 text-slate-500' };
  const modeLabel =
    inlineRun.mode === 'plan' ? '计划模式' : '普通模式';
  const modeIcon = inlineRun.mode === 'plan' ? 'checklist' : 'task_alt';
  const goalName = inlineRun.goal?.name || inlineRun.goal?.description || '未命名计划';
  const contract = inlineRun.contract || inlineRun.goal?.contract || null;
  const contractRows = (contract
    ? [
        ['结果', contract.outcome || ''],
        ['验证', contract.verification || ''],
        ['约束', contract.constraints || ''],
        ['边界', contract.boundaries || ''],
        ['停止', contract.stopWhen || ''],
      ].filter(([, value]) => Boolean(value))
    : []) as Array<[string, string]>;
  const subgoals = inlineRun.subgoals || inlineRun.goal?.subgoals || [];
  const authorization = inlineRun.authorization || null;
  const versionApproved = runVersionApproved(inlineRun);
  const approvedMatches = runApprovedMatches(inlineRun);

  const checks = inlineRun.verification?.checks || [];
  const passedChecks =
    inlineRun.verification?.passed ??
    checks.filter((check) => check.status === 'passed').length;
  const passPercent =
    inlineRun.verification && checks.length > 0
      ? Math.round((passedChecks / checks.length) * 100)
      : null;
  const criteria = inlineRun.goal?.successCriteria || [];
  const reflections = inlineRun.reflections || [];
  const sourceMessageId = inlineRun.sourceMessageId;
  const titleForTask = (id: string) => tasks.find((task) => task.id === id)?.title || id;

  const canEditPlan = runPlanEditable(inlineRun);

  const hasFailedTask = runHasFailedTask(inlineRun);
  const canResume = runCanResume(inlineRun);
  const canApproveCurrentPlan =
    Boolean(plan) && !hasFailedTask && !approvedMatches;

  const hasActions = runHasActions(inlineRun);

  return (
    <>
    {goalReview}
    {effectReview}
    <div
      id="cortex-run-panel"
      className="my-2 rounded-2xl border border-slate-200/80 bg-white shadow-sm overflow-hidden text-xs"
    >
      <div
        className={`px-3.5 py-2.5 flex items-center justify-between gap-3 ${
          detailsExpanded ? 'border-b border-slate-100' : ''
        }`}
      >
        <div className="flex items-center gap-2 min-w-0">
          <span className="material-symbols-outlined text-[17px] text-blue-600">{modeIcon}</span>
          <div className="min-w-0">
            <span className="block text-[9px] font-semibold uppercase tracking-wider text-slate-400">
              {modeLabel}
            </span>
            <span className="block font-semibold text-slate-800 truncate">{goalName}</span>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <span className={`text-[10px] px-2 py-0.5 rounded-full font-medium ${statusMeta.cls}`}>
            {statusMeta.label}
          </span>
          <button
            type="button"
            aria-expanded={detailsExpanded}
            aria-controls={detailsExpanded ? 'cortex-run-panel-details' : undefined}
            aria-label={detailsExpanded ? '收起目标详情' : '展开目标详情'}
            title={detailsExpanded ? '收起目标详情' : '展开目标详情'}
            onClick={() => setRunDetailsExpanded(run.id, !detailsExpanded)}
            className="flex h-6 shrink-0 items-center gap-0.5 rounded-md px-1.5 text-[10px] font-semibold text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40"
          >
            <span>{detailsExpanded ? '收起' : '详情'}</span>
            <span aria-hidden="true" className="material-symbols-outlined text-[15px]">
              {detailsExpanded ? 'expand_less' : 'expand_more'}
            </span>
          </button>
        </div>
      </div>

      {criteriaNotice && (
        <p
          role="status"
          className="mx-3.5 mt-2 rounded-lg border border-indigo-200 bg-indigo-50/80 px-2.5 py-1.5 text-[10px] leading-relaxed text-indigo-700 break-words"
        >
          {criteriaNotice}
        </p>
      )}

      {resumeBlockedByPlanMode && (
        <p
          role="status"
          className="mx-3.5 mt-2 flex items-start gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50/80 px-2.5 py-1.5 text-[10px] leading-relaxed text-indigo-700"
        >
          <span
            aria-hidden="true"
            className="material-symbols-outlined mt-px shrink-0 text-[13px]"
          >
            visibility
          </span>
          <span className="min-w-0 flex-1 break-words">
            请先退出只读计划模式，再显式恢复目标
          </span>
        </p>
      )}

      {focusedRun && latestRun && focusedRun.id !== latestRun.id && (
        <div className="mx-3.5 mt-2 flex items-center justify-between gap-2 rounded-lg border border-blue-200 bg-blue-50 px-2.5 py-1.5">
          <p className="min-w-0 truncate text-[10px] font-semibold text-blue-800">
            正在查看历史目标：{goalName}
          </p>
          <button
            type="button"
            onClick={showLatestRun}
            className="shrink-0 rounded-lg bg-white border border-blue-200 px-2.5 py-1 text-[10px] font-semibold text-blue-700 hover:bg-blue-100"
          >
            返回最新运行
          </button>
        </div>
      )}

      {heldRun && (
        <div className="mx-3.5 mt-2 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="truncate text-[10px] font-semibold text-amber-800">
                原目标已暂停：{heldRun.goal?.description || heldRun.goal?.name || heldRun.id}
              </p>
              <p className="text-[9px] text-amber-600">进入计划模式时暂停，需显式恢复。</p>
            </div>
            <button
              onClick={() => void restoreHeldRun()}
              disabled={busy !== null || heldByPlanMode}
              title={heldByPlanMode ? '请先退出只读计划模式' : undefined}
              className="shrink-0 rounded-lg bg-amber-600 px-2.5 py-1 text-[10px] font-semibold text-white disabled:opacity-40"
            >
              {busy === 'restore-held' ? '恢复中...' : '恢复原目标'}
            </button>
          </div>
          {heldByPlanMode && (
            <p role="status" className="mt-1 text-[9px] leading-relaxed text-indigo-700">
              请先退出只读计划模式，再显式恢复目标
            </p>
          )}
        </div>
      )}

      {detailsExpanded && (
        <div className="px-3.5 py-2.5 space-y-2.5 max-h-[calc(100vh-240px)] overflow-y-auto no-scrollbar">
          <div id="cortex-run-panel-details" className="space-y-2.5">
            {run.mode === 'plan' && plan && !editing && (
              <div className="space-y-2">
                {plan.understanding && (
                  <div className="rounded-xl border border-slate-200/80 bg-slate-50/70 px-2.5 py-2 space-y-1 text-[10px]">
                    <div className="font-semibold text-slate-700">需求理解</div>
                    {plan.understanding.problem && (
                      <p className="text-slate-600"><span className="text-slate-400">核心问题：</span>{plan.understanding.problem}</p>
                    )}
                    {plan.understanding.expectedResult && (
                      <p className="text-slate-600"><span className="text-slate-400">预期结果：</span>{plan.understanding.expectedResult}</p>
                    )}
                    {plan.understanding.constraints && plan.understanding.constraints.length > 0 && (
                      <p className="text-slate-600"><span className="text-slate-400">约束条件：</span>{plan.understanding.constraints.join('；')}</p>
                    )}
                    {plan.understanding.conflicts && plan.understanding.conflicts.length > 0 && (
                      <p className="text-amber-700"><span className="font-semibold">发现冲突/前提问题：</span>{plan.understanding.conflicts.join('；')}</p>
                    )}
                  </div>
                )}

                {plan.investigation && (
                  <div className="rounded-xl border border-blue-100 bg-blue-50/30 px-2.5 py-2 space-y-1 text-[10px]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-slate-700">项目调查结果</span>
                      {plan.investigation.checkedModules && plan.investigation.checkedModules.length > 0 && (
                        <span className="text-[9px] text-slate-400">
                          已查 {plan.investigation.checkedModules.length} 个模块
                        </span>
                      )}
                    </div>
                    {plan.investigation.confirmedFacts && plan.investigation.confirmedFacts.length > 0 && (
                      <div>
                        <span className="inline-block rounded bg-emerald-50 border border-emerald-200 px-1 py-0 text-[9px] font-semibold text-emerald-700">
                          已确认事实
                        </span>
                        <ul className="mt-0.5 space-y-0.5 text-slate-600">
                          {plan.investigation.confirmedFacts.map((fact, idx) => (
                            <li key={`fact-${idx}`} className="break-words">· {fact}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {plan.investigation.inferredConclusions && plan.investigation.inferredConclusions.length > 0 && (
                      <div>
                        <span className="inline-block rounded bg-sky-50 border border-sky-200 px-1 py-0 text-[9px] font-semibold text-sky-700">
                          推导结论
                        </span>
                        <ul className="mt-0.5 space-y-0.5 text-slate-600">
                          {plan.investigation.inferredConclusions.map((item, idx) => (
                            <li key={`inf-${idx}`} className="break-words">· {item}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {plan.investigation.unverifiedAssumptions && plan.investigation.unverifiedAssumptions.length > 0 && (
                      <div>
                        <span className="inline-block rounded bg-amber-50 border border-amber-200 px-1 py-0 text-[9px] font-semibold text-amber-700">
                          未验证假设
                        </span>
                        <ul className="mt-0.5 space-y-0.5 text-slate-600">
                          {plan.investigation.unverifiedAssumptions.map((item, idx) => (
                            <li key={`unv-${idx}`} className="break-words">· {item}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                )}

                {(plan.design || plan.scope || (plan.outOfScope && plan.outOfScope.length > 0)) && (
                  <div className="rounded-xl border border-slate-200/80 bg-white px-2.5 py-2 space-y-1 text-[10px]">
                    <div className="font-semibold text-slate-700">实施方案与范围</div>
                    {plan.design?.approach && (
                      <p className="text-slate-700"><span className="text-slate-400">技术路线：</span>{plan.design.approach}</p>
                    )}
                    {plan.design?.rationale && (
                      <p className="text-slate-600"><span className="text-slate-400">选型依据：</span>{plan.design.rationale}</p>
                    )}
                    {plan.design?.reusedCapabilities && plan.design.reusedCapabilities.length > 0 && (
                      <p className="text-slate-600"><span className="text-slate-400">复用能力：</span>{plan.design.reusedCapabilities.join('；')}</p>
                    )}
                    {plan.scope && (
                      <p className="text-slate-600"><span className="text-slate-400">实施范围：</span>{plan.scope}</p>
                    )}
                    {plan.outOfScope && plan.outOfScope.length > 0 && (
                      <p className="text-slate-500"><span className="text-slate-400">不修改范围：</span>{plan.outOfScope.join('；')}</p>
                    )}
                    {plan.tradeoffs && plan.tradeoffs.length > 0 && (
                      <p className="text-slate-600"><span className="text-slate-400">重要取舍：</span>{plan.tradeoffs.join('；')}</p>
                    )}
                  </div>
                )}

                {plan.risks && plan.risks.length > 0 && (
                  <div className="rounded-xl border border-amber-200/70 bg-amber-50/40 px-2.5 py-2 space-y-1 text-[10px]">
                    <div className="font-semibold text-amber-800">风险分析</div>
                    <ul className="space-y-0.5 text-amber-900">
                      {plan.risks.map((risk, idx) => (
                        <li key={`risk-${idx}`} className="break-words">
                          <span className="mr-1 rounded bg-amber-100 px-1 py-0 text-[9px] font-semibold text-amber-800">
                            {RISK_CATEGORY_LABELS[risk.category || 'technical'] || risk.category || '风险'}
                          </span>
                          {risk.description}
                          {risk.mitigation ? `（缓解：${risk.mitigation}）` : ''}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {run.status === 'pending_approval' && run.planState !== 'HANDED_OFF' && (
                  <div className="rounded-xl border border-slate-200/80 bg-slate-50/70 px-2.5 py-2 space-y-1.5">
                    <div className="text-[10px] font-semibold text-slate-600">
                      {run.planState === 'CLARIFYING' ? '回复澄清问题并更新计划' : '提出修订意见 / 重新规划'}
                    </div>
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        value={planReviseInput}
                        onChange={(event) => setPlanReviseInput(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' && planReviseInput.trim() && busy === null) {
                            event.preventDefault();
                            void submitPlanRevision(run.planState === 'CLARIFYING' ? 'clarify' : 'revise');
                          }
                        }}
                        placeholder={
                          run.planState === 'CLARIFYING'
                            ? '输入你对上述待确认问题的回答...'
                            : '输入需要调整的范围、步骤或技术方案...'
                        }
                        className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[10px] text-slate-700 outline-none focus:ring-2 focus:ring-blue-500/20"
                      />
                      <button
                        type="button"
                        disabled={busy !== null || !planReviseInput.trim()}
                        onClick={() =>
                          void submitPlanRevision(run.planState === 'CLARIFYING' ? 'clarify' : 'revise')
                        }
                        className="shrink-0 rounded-lg bg-indigo-600 px-2.5 py-1 text-[10px] font-semibold text-white hover:bg-indigo-500 disabled:opacity-40 cursor-pointer"
                      >
                        {busy === 'revise' || busy === 'clarify'
                          ? '重新规划中...'
                          : run.planState === 'CLARIFYING'
                            ? '提交澄清'
                            : '重新规划'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
            {run.mode === 'goal' && (
              <div className="rounded-xl border border-slate-200/80 bg-slate-50/70 px-2.5 py-2 space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[10px]">
                  <span className="font-semibold text-slate-700">
                    任务进度：{completedTasks}/{tasks.length} 步
                    <span className="ml-1.5 font-normal text-slate-400">
                      （进行中 {tasks.filter((t) => t.status === 'running').length} · 待执行 {tasks.filter((t) => t.status === 'pending').length}）
                    </span>
                  </span>
                  <span className="font-semibold text-blue-700">
                    验收进度：{run.verification ? `${passedChecks}/${checks.length} 通过` : `0/${criteria.length} 待验收`}
                  </span>
                </div>
                <p className="text-[9px] text-slate-400">
                  目标完成度 ≠ 任务执行进度：仅当所有验收条件核验通过后，目标才会标记完成。
                </p>
                {(run.goal?.scope || (run.goal?.constraints && run.goal.constraints.length > 0)) && (
                  <div className="pt-1 border-t border-slate-200/60 space-y-0.5 text-[10px] text-slate-600">
                    {run.goal?.scope && (
                      <div className="flex gap-1.5">
                        <span className="shrink-0 text-slate-400">范围</span>
                        <span className="break-words">{run.goal.scope}</span>
                      </div>
                    )}
                    {run.goal?.constraints && run.goal.constraints.length > 0 && (
                      <div className="flex gap-1.5">
                        <span className="shrink-0 text-slate-400">约束</span>
                        <span className="break-words">{run.goal.constraints.join('；')}</span>
                      </div>
                    )}
                  </div>
                )}
                {run.goal?.analysis && (
                  <details className="pt-1 border-t border-slate-200/60">
                    <summary className="cursor-pointer list-none text-[10px] font-semibold text-slate-600 flex items-center justify-between [&::-webkit-details-marker]:hidden">
                      <span>现状分析与差距</span>
                      <span className="text-[9px] font-normal text-slate-400">展开</span>
                    </summary>
                    <div className="mt-1 space-y-0.5 text-[10px] text-slate-600">
                      {run.goal.analysis.currentCompletion && (
                        <p><span className="text-slate-400">现状：</span>{run.goal.analysis.currentCompletion}</p>
                      )}
                      {run.goal.analysis.existingItems && run.goal.analysis.existingItems.length > 0 && (
                        <p><span className="text-slate-400">已有：</span>{run.goal.analysis.existingItems.join('；')}</p>
                      )}
                      {run.goal.analysis.missingItems && run.goal.analysis.missingItems.length > 0 && (
                        <p><span className="text-slate-400">缺失：</span>{run.goal.analysis.missingItems.join('；')}</p>
                      )}
                      {run.goal.analysis.knownIssues && run.goal.analysis.knownIssues.length > 0 && (
                        <p><span className="text-slate-400">问题：</span>{run.goal.analysis.knownIssues.join('；')}</p>
                      )}
                      {run.goal.analysis.blockers && run.goal.analysis.blockers.length > 0 && (
                        <p><span className="text-slate-400">阻塞：</span>{run.goal.analysis.blockers.join('；')}</p>
                      )}
                    </div>
                  </details>
                )}
              </div>
            )}
            {(contractRows.length > 0 || subgoals.length > 0) && (
              <div className="rounded-xl border border-slate-200/80 bg-slate-50/80 px-2.5 py-2 space-y-1.5">
                {contractRows.length > 0 && (
                  <div>
                    <div className="flex items-center gap-1 text-[10px] font-semibold text-slate-600">
                      <span className="material-symbols-outlined text-[13px] text-blue-600">contract</span>
                      完成契约
                    </div>
                    <div className="mt-1 space-y-0.5 text-[10px] leading-relaxed text-slate-600">
                      {contractRows.map(([label, value]) => (
                        <div key={label} className="flex gap-1.5">
                          <span className="shrink-0 text-slate-400">{label}</span>
                          <span className="break-words whitespace-pre-wrap">{value}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                {subgoals.length > 0 && (
                  <div>
                    <div className="flex items-center gap-1 text-[10px] font-semibold text-slate-600">
                      <span className="material-symbols-outlined text-[13px] text-violet-600">flag</span>
                      子目标
                      <span className="text-[9px] font-normal text-slate-400">需人工验收</span>
                    </div>
                    <ul className="mt-1 space-y-0.5 text-[10px] leading-relaxed text-slate-600">
                      {subgoals.map((subgoal) => (
                        <li key={subgoal.id} className="flex gap-1.5">
                          <span className="shrink-0 font-mono text-slate-400">[{subgoal.id}]</span>
                          <span className="break-words whitespace-pre-wrap">{subgoal.text}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}
            {sourceMessageId && (
              <button
                type="button"
                onClick={() => scrollToSourceMessage(sourceMessageId)}
                className="flex items-center gap-1 text-[10px] font-semibold text-blue-600 hover:text-blue-700"
              >
                <span className="material-symbols-outlined text-[13px]">link</span>
                查看来源消息
              </button>
            )}
          </div>
        {editing && editingRunId === inlineRun.id ? (
          renderPlanEditor(inlineRun)
        ) : plan ? (
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-slate-100 text-slate-600 font-mono font-semibold">
                v{plan.version}
              </span>
              {approvedMatches ? (
                <span className="text-[9px] px-1.5 py-0.5 rounded-full bg-emerald-50 text-emerald-600 border border-emerald-200">
                  已批准当前版本 · {run.authorization?.permissionMode || permissionMode}
                </span>
              ) : versionApproved ? (
                <span className="text-[9px] px-1.5 py-0.5 rounded-full bg-amber-50 text-amber-600 border border-amber-200">
                  已批准 v{run.approvedPlanVersion} · 授权不完整，需重新批准
                </span>
              ) : run.approvedPlanVersion != null ? (
                <span className="text-[9px] px-1.5 py-0.5 rounded-full bg-amber-50 text-amber-600 border border-amber-200">
                  已批准 v{run.approvedPlanVersion} · 与当前不一致
                </span>
              ) : (
                <span className="text-[9px] px-1.5 py-0.5 rounded-full bg-slate-50 text-slate-400 border border-slate-200">
                  未批准
                </span>
              )}
              <span className="text-[9px] px-1.5 py-0.5 rounded-full bg-slate-50 text-slate-500 border border-slate-200">
                权限 {permissionMode}
              </span>
            </div>
            {plan.summary && (
              <p className="text-slate-500 leading-relaxed break-words">{plan.summary}</p>
            )}
            {plan.assumptions && plan.assumptions.length > 0 && (
              <div>
                <span className="text-[10px] font-semibold text-slate-400">假设</span>
                <ul className="mt-0.5 space-y-0.5">
                  {plan.assumptions.map((item, index) => (
                    <li key={`assumption-${index}`} className="text-[10px] text-slate-600 break-words">
                      · {item}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {plan.openQuestions && plan.openQuestions.length > 0 && (
              <div>
                <span className="text-[10px] font-semibold text-slate-400">待决定问题</span>
                <ul className="mt-0.5 space-y-0.5">
                  {plan.openQuestions.map((item, index) => (
                    <li key={`question-${index}`} className="text-[10px] text-slate-600 break-words">
                      · {item}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        ) : (
          <p className="text-[10px] text-slate-400">
            {run.status === 'planning' ? '正在生成计划...' : '计划尚未生成'}
          </p>
        )}

        {plan?.warning && (
          <p className="rounded-lg bg-amber-50 border border-amber-200 px-2 py-1 text-[10px] text-amber-700 leading-relaxed break-words">
            {plan.warning}
          </p>
        )}

        <div>
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1 text-[10px] font-semibold text-slate-500">
              <span className="material-symbols-outlined text-[13px]">view_list</span>
              步骤
            </span>
            <span className="text-[10px] font-mono text-slate-400">
              已完成 {completedTasks} / 总数 {tasks.length}
            </span>
          </div>
          <div className="mt-1 space-y-1">
            {tasks.length === 0 ? (
              <p className="text-[10px] text-slate-400">暂无步骤</p>
            ) : (
              tasks.map((task) => {
                const icon = taskIcon(task.status);
                return (
                  <div key={task.id} className="flex items-start gap-2 py-0.5 text-slate-600">
                    <span className={`material-symbols-outlined text-[14px] mt-0.5 shrink-0 ${icon.cls}`}>
                      {icon.icon}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {task.phase && (
                          <span className="text-[9px] px-1.5 py-0 rounded bg-slate-100 text-slate-600 border border-slate-200 shrink-0 font-medium">
                            {task.phase}
                          </span>
                        )}
                        <span className="break-words">{task.title}</span>
                        {task.priority === 'high' && (
                          <span className="text-[9px] px-1 py-0 rounded bg-rose-50 text-rose-600 border border-rose-200 shrink-0">
                            高优
                          </span>
                        )}
                        {task.origin === 'self_correction' && (
                          <span className="text-[9px] px-1 py-0 rounded bg-violet-50 text-violet-600 border border-violet-200 shrink-0">
                            自动修正
                          </span>
                        )}
                        {task.origin === 'discovered' && (
                          <span className="text-[9px] px-1 py-0 rounded bg-sky-50 text-sky-600 border border-sky-200 shrink-0">
                            动态补充
                          </span>
                        )}
                        <span className="text-[9px] text-slate-400 shrink-0">
                          {task.agentRole || 'worker'}
                        </span>
                        {task.attempts !== undefined && (
                          <span className="text-[9px] px-1 py-0 rounded bg-slate-100 text-slate-500 shrink-0 font-mono">
                            尝试 {task.attempts}
                            {task.maxRetries !== undefined
                              ? `/${Number(task.maxRetries) + 1}`
                              : ''}
                          </span>
                        )}
                        {task.needsRecheck && (
                          <span className="text-[9px] px-1 py-0 rounded bg-amber-50 text-amber-600 border border-amber-200 shrink-0">
                            需复核
                          </span>
                        )}
                      </div>
                      {task.dependsOn && task.dependsOn.length > 0 && (
                        <span className="block text-[9px] text-slate-400 break-words">
                          依赖 {task.dependsOn.map(titleForTask).join('、')}
                        </span>
                      )}
                      {task.description && (
                        <span className="block text-[9px] text-slate-400 leading-relaxed break-words">
                          {task.description}
                        </span>
                      )}
                      {task.files && task.files.length > 0 && (
                        <FieldLine label="文件" value={task.files.join(', ')} mono />
                      )}
                      {task.expectedArtifact && (
                        <FieldLine label="预期" value={task.expectedArtifact} />
                      )}
                      {task.verificationMethod && (
                        <FieldLine label="验证" value={task.verificationMethod} />
                      )}
                      {task.error && (
                        <span className="block text-[10px] text-rose-500 leading-relaxed break-words">
                          {task.error}
                        </span>
                      )}
                      {task.output && (
                        <details className="group mt-0.5">
                          <summary className="list-none cursor-pointer text-[9px] text-slate-400 hover:text-slate-600 [&::-webkit-details-marker]:hidden">
                            输出（点击展开）
                          </summary>
                          <pre className="mt-1 max-h-48 overflow-auto rounded-lg bg-slate-50 border border-slate-100 p-2 text-[10px] leading-relaxed text-slate-600 whitespace-pre-wrap break-words font-mono">
                            {task.output}
                          </pre>
                        </details>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {(run.verification || criteria.length > 0) && (
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1 text-[10px] font-semibold text-slate-500">
                <span className="material-symbols-outlined text-[13px]">fact_check</span>
                验收
              </span>
              {run.verification ? (
                <span className="text-[10px] font-mono text-slate-400">
                  {passedChecks}/{checks.length} 通过
                  {passPercent !== null ? ` · ${passPercent}%` : ''}
                </span>
              ) : (
                <span className="text-[10px] text-slate-400">待验收</span>
              )}
            </div>

            {run.verification ? (
              checks.length === 0 ? (
                <p className="mt-1 text-[10px] text-slate-400">暂无验收项</p>
              ) : (
                <div className="mt-1 space-y-1">
                  {checks.map((check) => {
                    const meta = checkMeta(check.status);
                    return (
                      <div key={check.id} className="flex items-start gap-2 py-0.5">
                        <span className={`material-symbols-outlined text-[14px] mt-0.5 shrink-0 ${meta.cls}`}>
                          {meta.icon}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-[10px] text-slate-700 break-words">
                              {check.description}
                            </span>
                            <span className={`text-[9px] shrink-0 ${meta.cls}`}>{meta.label}</span>
                            <span className="text-[9px] text-slate-400 shrink-0">{check.type}</span>
                          </div>
                          <FieldLine label="预期" value={check.expected} />
                          <FieldLine label="实际" value={check.actual} />
                          {check.evidence && (
                            <details className="group mt-0.5">
                              <summary className="list-none cursor-pointer text-[9px] text-slate-400 hover:text-slate-600 [&::-webkit-details-marker]:hidden">
                                证据（点击展开）
                              </summary>
                              <pre className="mt-1 max-h-40 overflow-auto rounded-lg bg-slate-50 border border-slate-100 p-2 text-[10px] leading-relaxed text-slate-600 whitespace-pre-wrap break-words font-mono">
                                {check.evidence}
                              </pre>
                            </details>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )
            ) : (
              <div className="mt-1 space-y-1">
                {criteria.map((criterion) => (
                  <div key={criterion.id} className="flex items-start gap-2 py-0.5">
                    <span className="material-symbols-outlined text-[14px] mt-0.5 shrink-0 text-slate-400">
                      radio_button_unchecked
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[10px] text-slate-700 break-words">
                          {criterion.description}
                        </span>
                        <span className="text-[9px] text-slate-400 shrink-0">{criterion.type}</span>
                        <span className="text-[9px] text-slate-400 shrink-0">待验收</span>
                      </div>
                      <FieldLine label="路径" value={criterion.path} mono />
                      <FieldLine label="命令" value={criterion.command} mono />
                      <FieldLine label="包含" value={criterion.contains} mono />
                      <FieldLine label="字段" value={criterion.field} mono />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {run.status === 'verifying' && run.stopReason && (
          <div className="rounded-xl border border-indigo-200/80 bg-indigo-50/60 px-2.5 py-1.5 space-y-1">
            <div className="flex items-center gap-1 text-[10px] font-semibold text-indigo-700">
              <span className="material-symbols-outlined text-[13px]">fact_check</span>
              正在验证
            </div>
            <p className="text-[10px] text-indigo-800 leading-relaxed break-words">
              {run.stopReason.message}
            </p>
          </div>
        )}

        {run.stopReason && run.status !== 'verifying' && (
          <div className="rounded-xl border border-amber-200/80 bg-amber-50/60 px-2.5 py-1.5 space-y-1">
            <div className="flex items-center gap-1 text-[10px] font-semibold text-amber-700">
              <span className="material-symbols-outlined text-[13px]">info</span>
              停止原因
              <span className="text-[9px] font-mono text-amber-500">{run.stopReason.code}</span>
            </div>
            <p className="text-[10px] text-amber-800 leading-relaxed break-words">
              {run.stopReason.message}
            </p>
            <NoticeList label="已完成" items={run.stopReason.completed} />
            <NoticeList label="已通过验收" items={run.stopReason.verified} />
            <NoticeList label="剩余工作" items={run.stopReason.remaining} />
            {run.stopReason.minimalNext && (
              <p className="text-[10px] text-amber-800 leading-relaxed break-words">
                <span className="text-amber-600">继续所需最小条件：</span>
                {run.stopReason.minimalNext}
              </p>
            )}
          </div>
        )}

        <details className="group rounded-xl border border-slate-100 bg-slate-50/60 px-2.5 py-1.5">
          <summary className="flex list-none cursor-pointer items-center justify-between gap-2 [&::-webkit-details-marker]:hidden">
            <span className="flex items-center gap-1 text-[10px] font-semibold text-slate-500">
              <span className="material-symbols-outlined text-[13px]">psychology</span>
              反思记录
            </span>
            <span className="flex items-center gap-1 shrink-0">
              <span className="text-[9px] text-slate-400">
                {reflections.length > 0 ? `${reflections.length} 条` : '无'}
              </span>
              <span className="material-symbols-outlined text-[14px] text-slate-400 transition-transform group-open:rotate-180">
                expand_more
              </span>
            </span>
          </summary>
          <div className="mt-1.5 space-y-1.5 border-t border-slate-200/70 pt-1.5">
            {reflections.length === 0 ? (
              <p className="text-[10px] text-slate-400">无</p>
            ) : (
              reflections.map((reflection, index) => (
                <div
                  key={`reflection-${index}`}
                  className="rounded-lg bg-white/70 border border-slate-200/70 px-2 py-1"
                >
                  <div className="flex items-center justify-between gap-2 text-[9px]">
                    <span className="font-semibold text-slate-600 truncate">
                      {reflection.trigger || '反思'}
                      {reflection.taskId ? ` · ${titleForTask(reflection.taskId)}` : ''}
                    </span>
                    <span className="shrink-0 font-mono text-slate-400">
                      {formatTime(reflection.at)}
                    </span>
                  </div>
                  <div className="mt-0.5">
                    <FieldLine label="实际" value={reflection.actual} />
                    <FieldLine label="假设" value={reflection.hypothesis} />
                    <FieldLine label="纠正" value={reflection.correction} />
                    <FieldLine label="复核" value={reflection.recheck} />
                    <FieldLine label="下一步" value={reflection.next} />
                  </div>
                </div>
              ))
            )}
          </div>
        </details>

        {(run.lastCheckpoint || (run.executionLog && run.executionLog.length > 0)) && (
          <details className="group rounded-xl border border-slate-100 bg-slate-50/60 px-2.5 py-1.5">
            <summary className="flex list-none cursor-pointer items-center justify-between gap-2 [&::-webkit-details-marker]:hidden">
              <span className="flex items-center gap-1 text-[10px] font-semibold text-slate-500">
                <span className="material-symbols-outlined text-[13px]">history</span>
                检查点与最近执行记录
              </span>
              <span className="text-[9px] text-slate-400">
                {(run.executionLog || []).length} 条
              </span>
            </summary>
            <div className="mt-1.5 space-y-1 border-t border-slate-200/70 pt-1.5 text-[10px]">
              {run.lastCheckpoint && (
                <div className="rounded-lg bg-emerald-50/70 border border-emerald-200/70 px-2 py-1 text-emerald-800">
                  最近检查点：{run.lastCheckpoint.taskTitle}（{run.lastCheckpoint.completedCount}/{run.lastCheckpoint.totalCount} 步 · {formatTime(run.lastCheckpoint.at)}）
                </div>
              )}
              {(run.executionLog || []).slice(-10).reverse().map((entry, index) => (
                <div key={entry.id || `log-${index}`} className="flex items-start justify-between gap-2 rounded-lg bg-white/80 border border-slate-200/60 px-2 py-1">
                  <div className="min-w-0 flex-1">
                    <span className="font-semibold text-slate-600">[{entry.phase}]</span>{' '}
                    <span className="text-slate-600 break-words">{entry.summary}</span>
                  </div>
                  <span className="shrink-0 font-mono text-[9px] text-slate-400">
                    {formatTime(entry.at)}
                  </span>
                </div>
              ))}
            </div>
          </details>
        )}

        {run.completionReport && (
          <div className="rounded-xl border border-emerald-200/80 bg-emerald-50/40 px-2.5 py-2 space-y-1.5 text-[10px]">
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1 font-semibold text-emerald-800">
                <span className="material-symbols-outlined text-[14px]">assignment_turned_in</span>
                目标完成报告
              </span>
              <span className="font-mono text-[9px] text-emerald-600">
                {formatTime(run.completionReport.generatedAt)}
              </span>
            </div>
            {run.completionReport.completedWork.length > 0 && (
              <div>
                <span className="font-semibold text-slate-600">已完成内容（{run.completionReport.completedWork.length}）</span>
                <ul className="mt-0.5 space-y-0.5 text-slate-600">
                  {run.completionReport.completedWork.map((item) => (
                    <li key={item.id} className="break-words">· {item.title}：{item.summary}</li>
                  ))}
                </ul>
              </div>
            )}
            {run.completionReport.uncompletedWork.length > 0 && (
              <div>
                <span className="font-semibold text-amber-700">未完成内容（{run.completionReport.uncompletedWork.length}）</span>
                <ul className="mt-0.5 space-y-0.5 text-amber-800">
                  {run.completionReport.uncompletedWork.map((item) => (
                    <li key={item.id} className="break-words">· {item.title}（{item.status}）：{item.reason}</li>
                  ))}
                </ul>
              </div>
            )}
            {run.completionReport.deliverables.length > 0 && (
              <div>
                <span className="font-semibold text-slate-600">交付物</span>
                <p className="mt-0.5 font-mono text-[9px] text-slate-600 break-all">
                  {run.completionReport.deliverables.join(' · ')}
                </p>
              </div>
            )}
            {run.completionReport.remainingRisks.length > 0 && (
              <div>
                <span className="font-semibold text-amber-700">剩余风险</span>
                <ul className="mt-0.5 space-y-0.5 text-amber-800">
                  {run.completionReport.remainingRisks.map((risk, idx) => (
                    <li key={`risk-${idx}`} className="break-words">· {risk}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        {run.mode === 'goal' && goalHistoryRuns.length > 1 && (
          <details className="group rounded-xl border border-slate-100 bg-slate-50/60 px-2.5 py-1.5">
            <summary className="flex list-none cursor-pointer items-center justify-between gap-2 [&::-webkit-details-marker]:hidden">
              <span className="flex items-center gap-1 text-[10px] font-semibold text-slate-500">
                <span className="material-symbols-outlined text-[13px]">inventory_2</span>
                历史目标（{goalHistoryRuns.length}）
              </span>
              <span className="material-symbols-outlined text-[14px] text-slate-400 transition-transform group-open:rotate-180">
                expand_more
              </span>
            </summary>
            <div className="mt-1.5 space-y-1 border-t border-slate-200/70 pt-1.5">
              {goalHistoryRuns.map((hist) => {
                const isCurrent = hist.id === run.id;
                const histMeta = STATUS_META[hist.status] || { label: hist.status, cls: 'bg-slate-100 text-slate-500' };
                return (
                  <button
                    key={hist.id}
                    type="button"
                    onClick={() => {
                      focusedRunIdRef.current = hist.id;
                      setFocusedRun(hist);
                      setRunDetailsExpanded(hist.id, true);
                    }}
                    className={`w-full flex items-center justify-between gap-2 rounded-lg px-2 py-1 text-left text-[10px] transition-colors cursor-pointer ${
                      isCurrent
                        ? 'bg-blue-50 text-blue-700 font-semibold border border-blue-200'
                        : 'bg-white/80 text-slate-600 hover:bg-slate-100 border border-slate-200/60'
                    }`}
                  >
                    <span className="min-w-0 flex-1 truncate">
                      {hist.goal?.name || hist.goal?.description || hist.id}
                    </span>
                    <span className={`shrink-0 rounded-full px-1.5 py-0.5 text-[9px] ${histMeta.cls}`}>
                      {histMeta.label}
                    </span>
                  </button>
                );
              })}
            </div>
          </details>
        )}

        {run.error && (
          <p className="rounded-lg bg-rose-50 border border-rose-200 px-2 py-1 text-[10px] text-rose-600 leading-relaxed break-words">
            {run.error}
          </p>
        )}

        {!editing && hasActions && (
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            {pendingFullApproval && (
              <div className="w-full rounded-lg border border-amber-200 bg-amber-50 px-2 py-1.5 text-[10px] text-amber-800 leading-relaxed">
                <p>
                  将以 <span className="font-mono font-semibold">full</span> 权限批准计划
                  v{pendingFullApproval.planVersion}：不再逐工具询问，但安全策略仍会拦截高危操作。
                </p>
                <div className="mt-1 flex items-center gap-1.5">
                  <button
                    onClick={() => void confirmFullApproval()}
                    disabled={busy !== null}
                    className="px-2 py-0.5 rounded-md bg-amber-600 text-white font-semibold disabled:opacity-40"
                  >
                    确认以 full 批准
                  </button>
                  <button
                    onClick={() => setPendingFullApproval(null)}
                    disabled={busy !== null}
                    className="px-2 py-0.5 rounded-md bg-white border border-amber-200 text-amber-700 font-semibold disabled:opacity-40"
                  >
                    取消
                  </button>
                </div>
              </div>
            )}
            {run.status === 'pending_approval' && (
              <>
                {!hasFailedTask && Boolean(plan) && (
                  <button
                    onClick={() => void act('approve')}
                    disabled={busy !== null}
                    className="px-2.5 py-1 rounded-lg bg-blue-600 text-white text-[10px] font-semibold disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    {busy === 'approve' ? '批准中...' : `批准并执行 · ${permissionMode}`}
                  </button>
                )}
                {canEditPlan && (
                  <button
                    onClick={startEditing}
                    disabled={busy !== null}
                    className="px-2.5 py-1 rounded-lg bg-white border border-slate-200 text-slate-600 text-[10px] font-semibold disabled:opacity-40"
                  >
                    编辑计划
                  </button>
                )}
                {run.mode === 'plan' && (
                  <button
                    onClick={() => void act('promote')}
                    disabled={busy !== null}
                    className="px-2.5 py-1 rounded-lg bg-indigo-50 text-indigo-600 border border-indigo-200 text-[10px] font-semibold disabled:opacity-40"
                  >
                    {busy === 'promote' ? '转换中...' : '转为目标'}
                  </button>
                )}
                {hasFailedTask && (
                  <button
                    onClick={() => void resetFailedSteps()}
                    disabled={busy !== null}
                    className="px-2.5 py-1 rounded-lg bg-amber-50 text-amber-700 border border-amber-200 text-[10px] font-semibold disabled:opacity-40"
                  >
                    {busy === 'reset-failed' ? '重置中...' : '重置失败步骤'}
                  </button>
                )}
              </>
            )}

            {(run.status === 'planning' || run.status === 'pending_approval') && (
              <button
                onClick={() => void act('cancel')}
                disabled={busy !== null}
                className="px-2.5 py-1 rounded-lg bg-rose-50 text-rose-600 text-[10px] font-semibold disabled:opacity-40"
              >
                {busy === 'cancel' ? '终止中...' : '终止'}
              </button>
            )}

            {(run.status === 'running' || run.status === 'verifying') && (
              <>
                <button
                  onClick={() => void act('pause')}
                  disabled={busy !== null}
                  className="px-2.5 py-1 rounded-lg bg-slate-100 text-slate-600 text-[10px] font-semibold disabled:opacity-40"
                >
                  {busy === 'pause' ? '暂停中...' : '暂停'}
                </button>
                <button
                  onClick={() => void act('cancel')}
                  disabled={busy !== null}
                  className="px-2.5 py-1 rounded-lg bg-rose-50 text-rose-600 text-[10px] font-semibold disabled:opacity-40"
                >
                  {busy === 'cancel' ? '终止中...' : '终止'}
                </button>
              </>
            )}

            {(run.status === 'paused' || run.status === 'blocked' || run.status === 'failed') && (
              <>
                {canApproveCurrentPlan && (
                  <button
                    onClick={() => void act('approve')}
                    disabled={busy !== null}
                    className="px-2.5 py-1 rounded-lg bg-blue-600 text-white text-[10px] font-semibold disabled:opacity-40"
                  >
                    {busy === 'approve' ? '批准中...' : `批准当前计划 · ${permissionMode}`}
                  </button>
                )}
                {canResume && !resumeBlockedByPlanMode && (
                  <button
                    onClick={() => void act('resume')}
                    disabled={busy !== null}
                    className="px-2.5 py-1 rounded-lg bg-blue-600 text-white text-[10px] font-semibold disabled:opacity-40"
                  >
                    {busy === 'resume' ? '恢复中...' : '恢复'}
                  </button>
                )}
                {canEditPlan && (
                  <button
                    onClick={startEditing}
                    disabled={busy !== null}
                    className="px-2.5 py-1 rounded-lg bg-white border border-slate-200 text-slate-600 text-[10px] font-semibold disabled:opacity-40"
                  >
                    编辑计划
                  </button>
                )}
                {hasFailedTask && (
                  <button
                    onClick={() => void resetFailedSteps()}
                    disabled={busy !== null}
                    className="px-2.5 py-1 rounded-lg bg-amber-50 text-amber-700 border border-amber-200 text-[10px] font-semibold disabled:opacity-40"
                  >
                    {busy === 'reset-failed' ? '重置中...' : '重置失败步骤'}
                  </button>
                )}
                <button
                  onClick={() => void act('cancel')}
                  disabled={busy !== null}
                  className="px-2.5 py-1 rounded-lg bg-rose-50 text-rose-600 text-[10px] font-semibold disabled:opacity-40"
                >
                  {busy === 'cancel' ? '终止中...' : '终止'}
                </button>
              </>
            )}

            {run.status === 'awaiting_review' && (
              <>
                <input
                  value={reviewNote}
                  onChange={(event) => setReviewNote(event.target.value)}
                  placeholder="验收备注（通过必填，驳回建议填写）"
                  className="min-w-[180px] flex-1 rounded-lg border border-slate-200 px-2 py-1 text-[10px] text-slate-700 outline-none focus:ring-2 focus:ring-blue-500/20"
                />
                <button
                  onClick={() => void act('review-approve')}
                  disabled={busy !== null || !reviewNote.trim()}
                  title={!reviewNote.trim() ? '人工验收通过需要填写说明' : undefined}
                  className="px-2.5 py-1 rounded-lg bg-emerald-600 text-white text-[10px] font-semibold disabled:opacity-40"
                >
                  {busy === 'review-approve' ? '确认中...' : '人工验收通过'}
                </button>
                <button
                  onClick={() => void act('review-reject')}
                  disabled={busy !== null}
                  className="px-2.5 py-1 rounded-lg bg-rose-50 text-rose-600 border border-rose-200 text-[10px] font-semibold disabled:opacity-40"
                >
                  {busy === 'review-reject' ? '提交中...' : '驳回'}
                </button>
                {canEditPlan && (
                  <button
                    onClick={startEditing}
                    disabled={busy !== null}
                    className="px-2.5 py-1 rounded-lg bg-white border border-slate-200 text-slate-600 text-[10px] font-semibold disabled:opacity-40"
                  >
                    编辑计划
                  </button>
                )}
                <button
                  onClick={() => void act('cancel')}
                  disabled={busy !== null}
                  className="px-2.5 py-1 rounded-lg bg-rose-50 text-rose-600 text-[10px] font-semibold disabled:opacity-40"
                >
                  {busy === 'cancel' ? '终止中...' : '终止'}
                </button>
              </>
            )}
          </div>
        )}

        {actionError && (
          <p className="rounded-lg bg-rose-50 border border-rose-200 px-2 py-1 text-[10px] text-rose-600 break-words">
            {actionError}
          </p>
        )}
        </div>
      )}

      {!detailsExpanded && actionError && (
        <p className="mx-3.5 my-2.5 rounded-lg bg-rose-50 border border-rose-200 px-2 py-1 text-[10px] text-rose-600 break-words">
          {actionError}
        </p>
      )}
    </div>
    </>
  );
};

export default RunPanel;
