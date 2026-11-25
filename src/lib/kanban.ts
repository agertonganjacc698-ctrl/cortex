import { coreFetch } from './coreAuth';
// Cortex Kanban API client.
//
// The board is server-side state (SQLite per profile, `/api/kanban/*` in
// server/cortex-core.mjs). Every read carries `?profile=` and every write
// carries `profile` in the JSON body, so a stale window cannot read or mutate
// another profile's board.
//
// Contract: docs/AGENT-REFORM-WIRING.md section 6.

const BRIDGE_BASE = 'http://127.0.0.1:8765';

export const KANBAN_STATUSES = [
  'triage',
  'todo',
  'ready',
  'running',
  'blocked',
  'review',
  'done',
  'archived',
] as const;

export type KanbanStatus = (typeof KANBAN_STATUSES)[number];

/** Main board columns. `archived` is shown through the archived toggle. */
export const BOARD_STATUSES: KanbanStatus[] = [
  'triage',
  'todo',
  'ready',
  'running',
  'blocked',
  'review',
  'done',
];

export const KANBAN_STATUS_LABELS: Record<KanbanStatus, string> = {
  triage: '待分类',
  todo: '待办',
  ready: '就绪',
  running: '运行中',
  blocked: '阻塞',
  review: '评审',
  done: '完成',
  archived: '已归档',
};

export const KANBAN_BLOCK_KINDS = [
  'dependency',
  'needs_input',
  'capability',
  'transient',
] as const;

export type KanbanBlockKind = (typeof KANBAN_BLOCK_KINDS)[number];

export const KANBAN_BLOCK_KIND_LABELS: Record<KanbanBlockKind, string> = {
  dependency: '依赖未满足',
  needs_input: '需要输入',
  capability: '能力不足',
  transient: '临时故障',
};

export const KANBAN_GOAL_STATES = [
  'planning',
  'pending_approval',
  'running',
  'verifying',
  'awaiting_review',
  'blocked',
  'paused',
  'cancelled',
  'failed',
  'completed',
  'reopened',
  'invalid_completion',
] as const;

export type KanbanGoalState = (typeof KANBAN_GOAL_STATES)[number];

export const KANBAN_GOAL_STATE_LABELS: Record<KanbanGoalState, string> = {
  planning: '规划中',
  pending_approval: '待批准计划',
  running: '执行中',
  verifying: '验收中',
  awaiting_review: '待人工验收',
  blocked: '已阻塞',
  paused: '已暂停',
  cancelled: '已取消',
  failed: '执行失败',
  completed: '验收通过',
  reopened: '已重新打开',
  invalid_completion: '完成无效',
};

export function goalStateLabel(
  state: KanbanGoalState | string | null | undefined
): string | null {
  if (!state) return null;
  return KANBAN_GOAL_STATE_LABELS[state as KanbanGoalState] || String(state);
}

export const KANBAN_WORKSPACE_KINDS = ['scratch', 'dir', 'worktree'] as const;

export type KanbanWorkspaceKind = (typeof KANBAN_WORKSPACE_KINDS)[number];

export const KANBAN_WORKSPACE_KIND_LABELS: Record<KanbanWorkspaceKind, string> = {
  scratch: '临时工作区',
  dir: '共享目录',
  worktree: 'Git Worktree',
};

/**
 * Mirrors MANUAL_TRANSITIONS in server/kanban-store.mjs. `running` is
 * intentionally not offered for manual moves: the server requires claim().
 */
export const MANUAL_TRANSITIONS: Record<KanbanStatus, KanbanStatus[]> = {
  triage: ['todo', 'ready', 'archived'],
  todo: ['triage', 'ready', 'blocked', 'archived'],
  ready: ['triage', 'todo', 'blocked', 'review', 'done', 'archived'],
  running: ['triage', 'todo', 'ready', 'blocked', 'review', 'done', 'archived'],
  blocked: ['triage', 'todo', 'ready', 'review', 'done', 'archived'],
  review: ['triage', 'todo', 'ready', 'done', 'archived'],
  done: ['triage', 'todo', 'ready', 'archived'],
  archived: ['triage', 'todo', 'ready'],
};

export function manualMoveTargets(status: KanbanStatus): KanbanStatus[] {
  return (MANUAL_TRANSITIONS[status] || []).filter((target) => target !== 'running');
}

/**
 * One goal acceptance criterion. The server accepts plain strings on create
 * (treated as `manual`) and persists parsed objects; the UI normalizes both
 * shapes into this interface.
 */
export interface KanbanAcceptanceCriterion {
  id?: string;
  description?: string;
  type?: string;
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

export type KanbanAcceptanceInput = string | KanbanAcceptanceCriterion;

export interface KanbanGoalCheck {
  id: string;
  description: string;
  type: string;
  status: string;
  expected?: unknown;
  actual?: unknown;
  evidence?: string | null;
}

export interface KanbanGoalVerification {
  at?: string | null;
  status: string | null;
  checks: KanbanGoalCheck[];
  passed: number;
  failed: number;
  manual: number;
}

export interface KanbanGoalRunTask {
  id: string;
  title: string;
  status: string;
  error: string | null;
}

export interface KanbanGoalRunPlan {
  version: number;
  summary: string | null;
  tasks: KanbanGoalRunTask[];
  acceptance: KanbanAcceptanceCriterion[];
}

export interface KanbanGoalAuthorization {
  approvedAt: string | null;
  planVersion: number | null;
  approvedBy: string | null;
  /** G2: the explicit permission mode bound to this approval. */
  permissionMode: string | null;
}

/**
 * Permission modes shared with the chat approval UI. A Run approval binds one
 * of these to the approved plan version; `full` must be confirmed explicitly
 * by the user and is never selected automatically.
 */
export const KANBAN_RUN_PERMISSION_MODES = ['ask', 'smart', 'full'] as const;
export type KanbanRunPermissionMode =
  (typeof KANBAN_RUN_PERMISSION_MODES)[number];

export interface KanbanGoalStopReason {
  code: string | null;
  message: string | null;
  completed: string[];
  verified: string[];
  remaining: string[];
  minimalNext: string | null;
}

export interface KanbanGoalReview {
  approved: boolean;
  note: string | null;
  at: string | null;
}

/** Loose, display-oriented view of a plan/goal Run (`/api/runs/:id`). */
export interface KanbanGoalRun {
  id: string;
  status: string;
  profileId: string | null;
  workspacePath: string | null;
  goalVersion: number | null;
  verificationSnapshot: unknown;
  plan: KanbanGoalRunPlan | null;
  approvedPlanVersion: number | null;
  authorization: KanbanGoalAuthorization | null;
  verification: KanbanGoalVerification | null;
  stopReason: KanbanGoalStopReason | null;
  review: KanbanGoalReview | null;
  error: string | null;
  updatedAt: string | null;
}

export interface KanbanTask {
  id: string;
  title: string;
  body: string | null;
  assignee: string | null;
  execution_scope: { profileId: string; permissionMode: KanbanRunPermissionMode } | null;
  status: KanbanStatus;
  priority: number;
  created_by: string | null;
  created_at: number;
  updated_at: number;
  started_at: number | null;
  completed_at: number | null;
  workspace_kind: KanbanWorkspaceKind;
  workspace_path: string | null;
  /** Explicit source Git top-level for a managed worktree; null for legacy cards. */
  workspace_repo_root: string | null;
  /** Optional base ref pinned when the managed worktree is bound. */
  workspace_base_ref: string | null;
  branch: string | null;
  run_id: string | null;
  goal_mode: number;
  goal_max_turns: number | null;
  goal_run_id: string | null;
  goal_run_profile: string | null;
  goal_workspace_path: string | null;
  goal_acceptance: KanbanAcceptanceCriterion[];
  goal_state: KanbanGoalState | null;
  goal_plan_version: number | null;
  goal_verification: KanbanGoalVerification | null;
  goal_generation: number;
  claim_lock: string | null;
  claim_expires: number | null;
  worker_pid: number | null;
  worker_started_at: string | null;
  consecutive_failures: number;
  max_retries: number | null;
  max_runtime_seconds: number | null;
  last_failure_error: string | null;
  last_heartbeat_at: number | null;
  current_run_id: number | null;
  idempotency_key: string | null;
  result: string | null;
  block_kind: KanbanBlockKind | null;
  block_recurrences: number;
  block_sticky: number;
  blocked_from: string | null;
  parents: string[];
  children: string[];
}

export interface KanbanComment {
  id: number;
  task_id: string;
  author: string;
  body: string;
  created_at: number;
}

export interface KanbanRun {
  id: number;
  task_id: string;
  profile: string | null;
  status: string;
  claimed_from: string | null;
  run_id: string | null;
  claim_lock: string | null;
  claim_expires: number | null;
  worker_pid: number | null;
  worker_started_at: string | null;
  max_runtime_seconds: number | null;
  last_heartbeat_at: number | null;
  started_at: number;
  ended_at: number | null;
  outcome: string | null;
  summary: string | null;
  error: string | null;
  metadata: unknown;
}

export interface KanbanEvent {
  id: number;
  taskId: string;
  runId: number | null;
  kind: string;
  payload: unknown;
  createdAt: number;
}

export interface CreateKanbanTaskInput {
  title: string;
  body?: string;
  assignee?: string;
  permissionMode?: KanbanRunPermissionMode;
  priority?: number;
  workspace_kind?: KanbanWorkspaceKind;
  workspace_path?: string;
  /** Worktree only: absolute source Git top-level used for the managed binding. */
  workspace_repo_root?: string;
  workspaceRepoRoot?: string;
  /** Worktree only: optional base ref to pin (defaults to the repo's HEAD). */
  workspace_base_ref?: string;
  workspaceBaseRef?: string;
  branch?: string;
  max_runtime_seconds?: number;
  max_retries?: number;
  parents?: string[];
  goal_mode?: boolean | 0 | 1;
  /** Required by the server when goal_mode is on. Plain strings mean `manual`. */
  goal_acceptance?: KanbanAcceptanceInput[];
  goal_max_turns?: number;
}

export interface ListKanbanTasksOptions {
  status?: KanbanStatus;
  assignee?: string;
  includeArchived?: boolean;
  limit?: number;
}

export interface KanbanLinkResult {
  linked: boolean;
  gated: boolean;
  child: KanbanTask;
}

export interface KanbanGoalSyncResult {
  task: KanbanTask | null;
  run: KanbanGoalRun | null;
}

export interface KanbanGoalRetryResult extends KanbanGoalSyncResult {
  /** e.g. reset_failed | resumed | awaiting_approval | noop */
  action: string | null;
}

export interface KanbanGoalReopenResult extends KanbanGoalSyncResult {
  reopened: boolean;
  previousRunId: string | null;
}

export class KanbanApiError extends Error {
  code: string;
  status: number;

  constructor(
    message: string,
    options: { code?: string; status?: number } = {}
  ) {
    super(message);
    this.name = 'KanbanApiError';
    this.code = options.code || 'KANBAN_ERROR';
    this.status = options.status || 0;
  }
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

function asFiniteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function asStatus(value: unknown): KanbanStatus {
  return KANBAN_STATUSES.includes(value as KanbanStatus)
    ? (value as KanbanStatus)
    : 'todo';
}

function asWorkspaceKind(value: unknown): KanbanWorkspaceKind {
  return KANBAN_WORKSPACE_KINDS.includes(value as KanbanWorkspaceKind)
    ? (value as KanbanWorkspaceKind)
    : 'scratch';
}

function asBlockKind(value: unknown): KanbanBlockKind | null {
  return KANBAN_BLOCK_KINDS.includes(value as KanbanBlockKind)
    ? (value as KanbanBlockKind)
    : null;
}

function asGoalState(value: unknown): KanbanGoalState | null {
  return KANBAN_GOAL_STATES.includes(value as KanbanGoalState)
    ? (value as KanbanGoalState)
    : null;
}

/**
 * Goal columns may arrive as JSON text from older servers / SQLite. Parse
 * array/object-looking strings, otherwise keep the raw value.
 */
function asJsonValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed) return value;
  if (
    !(
      trimmed.startsWith('[') ||
      trimmed.startsWith('{') ||
      trimmed === 'null'
    )
  ) {
    return value;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function normalizeAcceptanceCriterion(
  raw: unknown,
  index: number
): KanbanAcceptanceCriterion | null {
  if (typeof raw === 'string') {
    const description = raw.trim();
    if (!description) return null;
    return { id: `criterion-${index + 1}`, description, type: 'manual' };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const description = asString(value.description);
  const command = asString(value.command);
  const path = asString(value.path);
  const field = asString(value.field);
  if (!description && !command && !path && !field) return null;
  return {
    id: asString(value.id) ?? `criterion-${index + 1}`,
    description: description ?? undefined,
    type: asString(value.type) ?? 'manual',
    path: path ?? undefined,
    contains: asString(value.contains) ?? undefined,
    command: command ?? undefined,
    expectedExitCode: asFiniteNumber(value.expectedExitCode) ?? undefined,
    field: field ?? undefined,
    equals: value.equals,
    timeoutMs: asFiniteNumber(value.timeoutMs) ?? undefined,
    retries: asFiniteNumber(value.retries) ?? undefined,
    retryDelayMs: asFiniteNumber(value.retryDelayMs) ?? undefined,
  };
}

export function normalizeGoalAcceptance(value: unknown): KanbanAcceptanceCriterion[] {
  const parsed = asJsonValue(value);
  const list = Array.isArray(parsed)
    ? parsed
    : typeof parsed === 'string'
      ? [parsed]
      : parsed && typeof parsed === 'object'
        ? [parsed]
        : [];
  return list
    .map((item, index) => normalizeAcceptanceCriterion(item, index))
    .filter((item): item is KanbanAcceptanceCriterion => item !== null);
}

function normalizeGoalCheck(raw: unknown, index: number): KanbanGoalCheck | null {
  if (typeof raw === 'string') {
    const description = raw.trim();
    if (!description) return null;
    return {
      id: `check-${index + 1}`,
      description,
      type: 'manual',
      status: 'manual',
    };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  return {
    id: asString(value.id) ?? `check-${index + 1}`,
    description: asString(value.description) ?? '',
    type: asString(value.type) ?? 'unknown',
    status: asString(value.status) ?? 'unknown',
    expected: value.expected ?? null,
    actual: value.actual ?? null,
    evidence: asString(value.evidence),
  };
}

function normalizeGoalVerification(raw: unknown): KanbanGoalVerification | null {
  const parsed = asJsonValue(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const value = parsed as Record<string, unknown>;
  const rawChecks = asJsonValue(value.checks);
  const checks = Array.isArray(rawChecks)
    ? rawChecks
        .map((item, index) => normalizeGoalCheck(item, index))
        .filter((item): item is KanbanGoalCheck => item !== null)
    : [];
  return {
    at: asString(value.at),
    status: asString(value.status),
    checks,
    passed:
      asFiniteNumber(value.passed) ??
      checks.filter((check) => check.status === 'passed').length,
    failed:
      asFiniteNumber(value.failed) ??
      checks.filter((check) => check.status === 'failed').length,
    manual:
      asFiniteNumber(value.manual) ??
      checks.filter((check) => check.status === 'manual').length,
  };
}

function normalizeGoalPlan(raw: unknown): KanbanGoalRunPlan | null {
  const parsed = asJsonValue(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const value = parsed as Record<string, unknown>;
  const rawTasks = asJsonValue(value.tasks);
  return {
    version: asFiniteNumber(value.version) ?? 0,
    summary: asString(value.summary),
    tasks: Array.isArray(rawTasks)
      ? rawTasks
          .map((item) => {
            if (!item || typeof item !== 'object') return null;
            const taskValue = item as Record<string, unknown>;
            return {
              id: asString(taskValue.id) ?? '',
              title:
                asString(taskValue.title) ??
                asString(taskValue.description) ??
                '',
              status: asString(taskValue.status) ?? 'pending',
              error: asString(taskValue.error),
            };
          })
          .filter((item): item is KanbanGoalRunTask => item !== null)
      : [],
    acceptance: normalizeGoalAcceptance(value.acceptance),
  };
}

function normalizeGoalAuthorization(raw: unknown): KanbanGoalAuthorization | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  return {
    approvedAt: asString(value.approvedAt ?? value.approved_at),
    planVersion: asFiniteNumber(value.planVersion ?? value.plan_version),
    approvedBy: asString(value.approvedBy ?? value.approved_by),
    permissionMode: asString(
      value.permissionMode ?? value.permission_mode ?? value.mode
    ),
  };
}

function normalizeGoalStopReason(raw: unknown): KanbanGoalStopReason | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  return {
    code: asString(value.code),
    message: asString(value.message),
    completed: asStringArray(value.completed),
    verified: asStringArray(value.verified),
    remaining: asStringArray(value.remaining),
    minimalNext: asString(value.minimalNext ?? value.minimal_next),
  };
}

function normalizeGoalReview(raw: unknown): KanbanGoalReview | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  return {
    approved: Boolean(value.approved),
    note: asString(value.note),
    at: asString(value.at),
  };
}

/** Normalize a Run payload; accepts the `/api/runs` view and goal-run views. */
export function normalizeGoalRun(raw: any): KanbanGoalRun | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!raw.id && !raw.status) return null;
  return {
    id: String(raw.id ?? ''),
    status: String(raw.status || 'unknown'),
    profileId: asString(raw.profileId ?? raw.profile_id ?? raw.profile),
    workspacePath: asString(raw.workspacePath ?? raw.workspace_path),
    goalVersion: asFiniteNumber(raw.goal?.version),
    verificationSnapshot: raw.verification ?? null,
    plan: normalizeGoalPlan(raw.plan),
    approvedPlanVersion: asFiniteNumber(
      raw.approvedPlanVersion ?? raw.approved_plan_version
    ),
    authorization: normalizeGoalAuthorization(raw.authorization),
    verification: normalizeGoalVerification(raw.verification),
    stopReason: normalizeGoalStopReason(raw.stopReason ?? raw.stop_reason),
    review: normalizeGoalReview(raw.review),
    error: asString(raw.error),
    updatedAt: asString(raw.updatedAt ?? raw.updated_at),
  };
}

/** `{ run }` envelopes and bare run objects are both accepted. */
function runFromResponse(data: any): unknown {
  if (!data || typeof data !== 'object') return null;
  if (data.run !== undefined) return data.run;
  return data;
}

function goalSyncResult(data: any): KanbanGoalSyncResult {
  return {
    task: taskFromResponse(data),
    run: normalizeGoalRun(runFromResponse(data)),
  };
}

function requireGoalRun(data: any, actionLabel: string): KanbanGoalRun {
  const run = normalizeGoalRun(runFromResponse(data));
  if (!run || !run.id) {
    throw new KanbanApiError(
      `${actionLabel}未生效：服务器未返回运行信息`,
      { code: 'ACTION_REJECTED' }
    );
  }
  return run;
}

export function normalizeKanbanTask(raw: any): KanbanTask {
  return {
    id: String(raw?.id || ''),
    title: String(raw?.title || ''),
    body: asString(raw?.body),
    assignee: asString(raw?.assignee),
    execution_scope: raw?.execution_scope && KANBAN_RUN_PERMISSION_MODES.includes(raw.execution_scope.permissionMode)
      ? { profileId: String(raw.execution_scope.profileId || ''), permissionMode: raw.execution_scope.permissionMode } : null,
    status: asStatus(raw?.status),
    priority: asFiniteNumber(raw?.priority) ?? 0,
    created_by: asString(raw?.created_by),
    created_at: asFiniteNumber(raw?.created_at) ?? 0,
    updated_at: asFiniteNumber(raw?.updated_at) ?? 0,
    started_at: asFiniteNumber(raw?.started_at),
    completed_at: asFiniteNumber(raw?.completed_at),
    workspace_kind: asWorkspaceKind(raw?.workspace_kind),
    workspace_path: asString(raw?.workspace_path),
    workspace_repo_root: asString(
      raw?.workspace_repo_root ?? raw?.workspaceRepoRoot
    ),
    workspace_base_ref: asString(
      raw?.workspace_base_ref ?? raw?.workspaceBaseRef
    ),
    branch: asString(raw?.branch),
    run_id: asString(raw?.run_id),
    goal_mode: raw?.goal_mode ? 1 : 0,
    goal_max_turns: asFiniteNumber(raw?.goal_max_turns),
    goal_run_id: asString(raw?.goal_run_id ?? raw?.goalRunId),
    goal_run_profile: asString(
      raw?.goal_run_profile ?? raw?.goalRunProfile
    ),
    goal_workspace_path: asString(
      raw?.goal_workspace_path ?? raw?.goalWorkspacePath
    ),
    goal_acceptance: normalizeGoalAcceptance(
      raw?.goal_acceptance ?? raw?.goalAcceptance
    ),
    goal_state: asGoalState(raw?.goal_state ?? raw?.goalState),
    goal_plan_version: asFiniteNumber(
      raw?.goal_plan_version ?? raw?.goalPlanVersion
    ),
    goal_verification: normalizeGoalVerification(
      raw?.goal_verification ?? raw?.goalVerification
    ),
    goal_generation:
      asFiniteNumber(raw?.goal_generation ?? raw?.goalGeneration) ?? 0,
    claim_lock: asString(raw?.claim_lock),
    claim_expires: asFiniteNumber(raw?.claim_expires),
    worker_pid: asFiniteNumber(raw?.worker_pid),
    worker_started_at: asString(raw?.worker_started_at),
    consecutive_failures: asFiniteNumber(raw?.consecutive_failures) ?? 0,
    max_retries: asFiniteNumber(raw?.max_retries),
    max_runtime_seconds: asFiniteNumber(raw?.max_runtime_seconds),
    last_failure_error: asString(raw?.last_failure_error),
    last_heartbeat_at: asFiniteNumber(raw?.last_heartbeat_at),
    current_run_id: asFiniteNumber(raw?.current_run_id),
    idempotency_key: asString(raw?.idempotency_key),
    result: asString(raw?.result),
    block_kind: asBlockKind(raw?.block_kind),
    block_recurrences: asFiniteNumber(raw?.block_recurrences) ?? 0,
    block_sticky: raw?.block_sticky ? 1 : 0,
    blocked_from: asString(raw?.blocked_from),
    parents: asStringArray(raw?.parents),
    children: asStringArray(raw?.children),
  };
}

function normalizeComment(raw: any): KanbanComment {
  return {
    id: asFiniteNumber(raw?.id) ?? 0,
    task_id: String(raw?.task_id || ''),
    author: String(raw?.author || 'user'),
    body: String(raw?.body || ''),
    created_at: asFiniteNumber(raw?.created_at) ?? 0,
  };
}

function normalizeRun(raw: any): KanbanRun {
  return {
    id: asFiniteNumber(raw?.id) ?? 0,
    task_id: String(raw?.task_id || ''),
    profile: asString(raw?.profile),
    status: String(raw?.status || 'unknown'),
    claimed_from: asString(raw?.claimed_from),
    run_id: asString(raw?.run_id),
    claim_lock: asString(raw?.claim_lock),
    claim_expires: asFiniteNumber(raw?.claim_expires),
    worker_pid: asFiniteNumber(raw?.worker_pid),
    worker_started_at: asString(raw?.worker_started_at),
    max_runtime_seconds: asFiniteNumber(raw?.max_runtime_seconds),
    last_heartbeat_at: asFiniteNumber(raw?.last_heartbeat_at),
    started_at: asFiniteNumber(raw?.started_at) ?? 0,
    ended_at: asFiniteNumber(raw?.ended_at),
    outcome: asString(raw?.outcome),
    summary: asString(raw?.summary),
    error: asString(raw?.error),
    metadata: raw?.metadata ?? null,
  };
}

function normalizeEvent(raw: any): KanbanEvent {
  return {
    id: asFiniteNumber(raw?.id) ?? 0,
    taskId: String(raw?.taskId || ''),
    runId: asFiniteNumber(raw?.runId),
    kind: String(raw?.kind || ''),
    payload: raw?.payload ?? null,
    createdAt: asFiniteNumber(raw?.createdAt) ?? 0,
  };
}

async function readJson(response: Response): Promise<any> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await coreFetch(`${BRIDGE_BASE}${path}`, {
      cache: 'no-store',
      ...(init || {}),
    });
  } catch (error: any) {
    throw new KanbanApiError(
      `无法连接 Cortex Core：${error?.message || '网络错误'}`,
      { code: 'BRIDGE_UNAVAILABLE' }
    );
  }

  const data = await readJson(response);
  if (!response.ok || (data && data.error)) {
    throw new KanbanApiError(
      data?.error ? String(data.error) : `请求失败 (${response.status})`,
      {
        code: data?.code ? String(data.code) : 'KANBAN_ERROR',
        status: response.status,
      }
    );
  }
  return data as T;
}

function withProfile(
  path: string,
  profile: string,
  params: Record<string, string | number | boolean | undefined | null> = {}
): string {
  const search = new URLSearchParams();
  search.set('profile', profile);
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '' || value === false) continue;
    search.set(key, value === true ? '1' : String(value));
  }
  return `${path}?${search.toString()}`;
}

function taskPath(taskId: string, action = ''): string {
  const base = `/api/kanban/tasks/${encodeURIComponent(taskId)}`;
  return action ? `${base}/${action}` : base;
}

function postJson<T>(path: string, body: Record<string, unknown>): Promise<T> {
  return request<T>(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/**
 * Store mutations return `{ profile, task }`. Review/changes responses nest the
 * task one level deeper; both shapes are accepted. A `null` task means the
 * store rejected the transition without an HTTP error.
 */
function taskFromResponse(data: any): KanbanTask | null {
  const candidates = [data?.task, data?.task?.task, data?.task?.child];
  for (const candidate of candidates) {
    if (candidate && typeof candidate === 'object' && candidate.id && candidate.title) {
      return normalizeKanbanTask(candidate);
    }
  }
  return null;
}

function requireTask(data: any, actionLabel: string): KanbanTask {
  const task = taskFromResponse(data);
  if (!task) {
    throw new KanbanApiError(
      `${actionLabel}未生效：任务状态已变化，请刷新后重试`,
      { code: 'ACTION_REJECTED' }
    );
  }
  return task;
}

export async function listTasks(
  profile: string,
  options: ListKanbanTasksOptions = {}
): Promise<KanbanTask[]> {
  const data = await request<{ tasks?: any[] }>(
    withProfile('/api/kanban/tasks', profile, {
      status: options.status,
      assignee: options.assignee,
      includeArchived: options.includeArchived,
      limit: options.limit,
    })
  );
  return Array.isArray(data?.tasks)
    ? data.tasks.map(normalizeKanbanTask).filter((task) => Boolean(task.id))
    : [];
}

export async function getTask(profile: string, taskId: string): Promise<KanbanTask> {
  const data = await request<{ task?: any }>(
    withProfile(taskPath(taskId), profile)
  );
  if (!data?.task?.id) {
    throw new KanbanApiError('任务不存在或已被删除', {
      code: 'unknown_task',
      status: 404,
    });
  }
  return normalizeKanbanTask(data.task);
}

export async function createTask(
  profile: string,
  input: CreateKanbanTaskInput
): Promise<KanbanTask> {
  const payload: Record<string, unknown> = {
    profile,
    title: input.title,
  };
  if (input.body !== undefined && input.body !== '') payload.body = input.body;
  if (input.assignee) payload.assignee = input.assignee;
  if (input.permissionMode) payload.permissionMode = input.permissionMode;
  if (input.priority !== undefined) payload.priority = input.priority;
  if (input.workspace_kind) payload.workspace_kind = input.workspace_kind;
  if (input.workspace_path) payload.workspace_path = input.workspace_path;
  const workspaceRepoRoot = (
    input.workspace_repo_root ?? input.workspaceRepoRoot
  )?.trim();
  if (workspaceRepoRoot) payload.workspace_repo_root = workspaceRepoRoot;
  const workspaceBaseRef = (
    input.workspace_base_ref ?? input.workspaceBaseRef
  )?.trim();
  if (workspaceBaseRef) payload.workspace_base_ref = workspaceBaseRef;
  if (input.branch) payload.branch = input.branch;
  if (input.max_runtime_seconds !== undefined) {
    payload.max_runtime_seconds = input.max_runtime_seconds;
  }
  if (input.max_retries !== undefined) payload.max_retries = input.max_retries;
  if (input.parents && input.parents.length > 0) payload.parents = input.parents;
  if (input.goal_mode !== undefined) {
    payload.goal_mode =
      input.goal_mode === true || input.goal_mode === 1 ? 1 : 0;
  }
  if (input.goal_acceptance !== undefined) {
    payload.goal_acceptance = input.goal_acceptance
      .map((criterion) =>
        typeof criterion === 'string' ? criterion.trim() : criterion
      )
      .filter(
        (criterion) => typeof criterion !== 'string' || criterion.length > 0
      );
  }
  if (input.goal_max_turns !== undefined) {
    payload.goal_max_turns = input.goal_max_turns;
  }

  const data = await postJson<{ task?: any }>('/api/kanban/tasks', payload);
  if (!data?.task?.id) {
    throw new KanbanApiError('创建任务失败：服务器未返回任务');
  }
  return normalizeKanbanTask(data.task);
}

export async function authorizeTask(profile: string, taskId: string, permissionMode: KanbanRunPermissionMode): Promise<KanbanTask> {
  const data = await postJson<{ task?: any }>(taskPath(taskId, 'authorize'), { profile, permissionMode });
  if (!data?.task?.id) throw new KanbanApiError('任务授权失败');
  return normalizeKanbanTask(data.task);
}

export async function moveTask(
  profile: string,
  taskId: string,
  status: KanbanStatus,
  reason?: string
): Promise<KanbanTask> {
  const body: Record<string, unknown> = { profile, status };
  if (reason) body.reason = reason;
  const data = await postJson<any>(taskPath(taskId, 'move'), body);
  return requireTask(data, '移动任务');
}

export async function comment(
  profile: string,
  taskId: string,
  input: { author?: string; body: string }
): Promise<KanbanComment> {
  const data = await postJson<any>(taskPath(taskId, 'comment'), {
    profile,
    author: input.author || 'user',
    body: input.body,
  });
  if (!data?.task?.id) {
    throw new KanbanApiError('添加评论失败：服务器未返回评论');
  }
  return normalizeComment(data.task);
}

export async function listComments(
  profile: string,
  taskId: string,
  options: { afterId?: number; limit?: number } = {}
): Promise<KanbanComment[]> {
  const data = await request<{ comments?: any[] }>(
    withProfile(taskPath(taskId, 'comments'), profile, {
      afterId: options.afterId ?? 0,
      limit: options.limit ?? 500,
    })
  );
  return Array.isArray(data?.comments)
    ? data.comments.map(normalizeComment).filter((item) => item.id > 0)
    : [];
}

export async function listRuns(
  profile: string,
  taskId: string
): Promise<KanbanRun[]> {
  const data = await request<{ runs?: any[] }>(
    withProfile(taskPath(taskId, 'runs'), profile)
  );
  return Array.isArray(data?.runs)
    ? data.runs.map(normalizeRun).filter((item) => item.id > 0)
    : [];
}

export async function block(
  profile: string,
  taskId: string,
  input: { reason?: string; kind?: KanbanBlockKind | null } = {}
): Promise<KanbanTask> {
  const body: Record<string, unknown> = { profile };
  if (input.reason) body.reason = input.reason;
  if (input.kind) body.kind = input.kind;
  const data = await postJson<any>(taskPath(taskId, 'block'), body);
  return requireTask(data, '阻塞任务');
}

export async function unblock(
  profile: string,
  taskId: string
): Promise<KanbanTask> {
  const data = await postJson<any>(taskPath(taskId, 'unblock'), { profile });
  return requireTask(data, '解除阻塞');
}

export async function requestReview(
  profile: string,
  taskId: string,
  input: { summary?: string; reviewer?: string } = {}
): Promise<KanbanTask> {
  const body: Record<string, unknown> = { profile };
  if (input.summary) body.summary = input.summary;
  if (input.reviewer) body.reviewer = input.reviewer;
  const data = await postJson<any>(taskPath(taskId, 'review'), body);
  return requireTask(data, '请求评审');
}

export async function requestChanges(
  profile: string,
  taskId: string,
  reason: string
): Promise<KanbanTask> {
  const data = await postJson<any>(taskPath(taskId, 'changes'), {
    profile,
    reason,
  });
  return requireTask(data, '请求修改');
}

export async function complete(
  profile: string,
  taskId: string,
  input: { summary?: string; result?: string } = {}
): Promise<KanbanTask> {
  const body: Record<string, unknown> = { profile };
  if (input.summary) body.summary = input.summary;
  if (input.result) body.result = input.result;
  const data = await postJson<any>(taskPath(taskId, 'complete'), body);
  return requireTask(data, '完成任务');
}

/**
 * Link `parentId` -> `childId`. The HTTP route is keyed by the child, with the
 * parent in the body (server/cortex-core.mjs `/tasks/:id/links`).
 */
export async function link(
  profile: string,
  parentId: string,
  childId: string
): Promise<KanbanLinkResult> {
  const data = await postJson<any>(taskPath(childId, 'links'), {
    profile,
    parentId,
  });
  const envelope = data?.task;
  const child = taskFromResponse(data) || (await getTask(profile, childId));
  return {
    linked: typeof envelope?.linked === 'boolean' ? envelope.linked : true,
    gated: Boolean(envelope?.gated),
    child,
  };
}

/** Unlink `parentId` -> `childId` (DELETE /tasks/:childId/links/:parentId). */
export async function unlink(
  profile: string,
  parentId: string,
  childId: string
): Promise<KanbanTask> {
  const data = await request<any>(
    withProfile(
      `${taskPath(childId, 'links')}/${encodeURIComponent(parentId)}`,
      profile
    ),
    { method: 'DELETE' }
  );
  const task = taskFromResponse({ task: data?.task });
  if (task) return task;
  return getTask(profile, childId);
}

export async function events(
  profile: string,
  afterId = 0,
  limit = 200
): Promise<KanbanEvent[]> {
  const data = await request<{ events?: any[] }>(
    withProfile('/api/kanban/events', profile, { afterId, limit })
  );
  return Array.isArray(data?.events)
    ? data.events.map(normalizeEvent).filter((item) => item.id > 0)
    : [];
}

export async function tick(profile: string): Promise<Record<string, unknown>> {
  const data = await postJson<Record<string, unknown>>('/api/kanban/tick', {
    profile,
  });
  return data || {};
}

// ---------------------------------------------------------------------------
// Goal cards: acceptance Runs
// ---------------------------------------------------------------------------

/**
 * Goal cards must only be completed by an authorized Run whose acceptance
 * passes. Every manual completion / review / move-to-done path checks this.
 */
export function canManuallyComplete(task: KanbanTask): boolean {
  return !task.goal_mode;
}

export function acceptanceCriterionLabel(
  criterion: KanbanAcceptanceCriterion
): string {
  return (
    criterion.description?.trim() ||
    criterion.command?.trim() ||
    criterion.path?.trim() ||
    criterion.field?.trim() ||
    criterion.id?.trim() ||
    criterion.type ||
    '验收项'
  );
}

export async function goalRetry(
  profile: string,
  taskId: string
): Promise<KanbanGoalRetryResult> {
  const data = await postJson<any>(taskPath(taskId, 'goal/retry'), { profile });
  return {
    ...goalSyncResult(data),
    action: asString(data?.action),
  };
}

export async function goalReopen(
  profile: string,
  taskId: string,
  reason?: string
): Promise<KanbanGoalReopenResult> {
  const body: Record<string, unknown> = { profile };
  if (reason) body.reason = reason;
  const data = await postJson<any>(taskPath(taskId, 'goal/reopen'), body);
  const previousRunId =
    data?.previousRunId !== undefined && data?.previousRunId !== null
      ? String(data.previousRunId)
      : null;
  return {
    ...goalSyncResult(data),
    reopened: Boolean(data?.reopened),
    previousRunId,
  };
}

export async function goalSync(
  profile: string,
  taskId: string
): Promise<KanbanGoalSyncResult> {
  const data = await postJson<any>(taskPath(taskId, 'goal/sync'), { profile });
  return goalSyncResult(data);
}

export async function goalRun(
  profile: string,
  taskId: string
): Promise<KanbanGoalSyncResult> {
  const data = await request<any>(
    withProfile(taskPath(taskId, 'goal/run'), profile)
  );
  return goalSyncResult(data);
}

/**
 * P1c: Run reads/mutations are scoped to the executing Profile. The board
 * Profile is not necessarily the Profile that owns the Run, so callers must
 * pass `goal_run_profile` (or the Run's `profileId`), never the board id.
 */
function runPath(runId: string, action = '', profile?: string | null): string {
  const base = `/api/runs/${encodeURIComponent(runId)}${
    action ? `/${encodeURIComponent(action)}` : ''
  }`;
  const scope = typeof profile === 'string' ? profile.trim() : '';
  return scope ? `${base}?profile=${encodeURIComponent(scope)}` : base;
}

export async function getRun(
  runId: string,
  profile?: string | null
): Promise<KanbanGoalRun | null> {
  const data = await request<any>(runPath(runId, '', profile));
  return normalizeGoalRun(runFromResponse(data));
}

export interface ApproveRunInput {
  /** Must be the currently displayed plan version. */
  planVersion: number;
  /** Explicit user permission; `full` requires an explicit UI confirmation. */
  permissionMode: KanbanRunPermissionMode;
}

/**
 * Explicit user permission: approves the current plan version and starts it.
 * G2 requires exactly `{planVersion, permissionMode}`; no other permission is
 * inferred or inherited. A stale displayed version is rejected by the server.
 */
export async function approveRunPlan(
  runId: string,
  input: ApproveRunInput,
  profile?: string | null
): Promise<KanbanGoalRun> {
  const planVersion = Number(input?.planVersion);
  if (!Number.isInteger(planVersion) || planVersion < 1) {
    throw new KanbanApiError('批准计划缺少有效的 planVersion', {
      code: 'invalid_plan_version',
    });
  }
  const permissionMode = input?.permissionMode;
  if (
    !permissionMode ||
    !KANBAN_RUN_PERMISSION_MODES.includes(permissionMode)
  ) {
    throw new KanbanApiError('批准计划缺少明确的 permissionMode', {
      code: 'invalid_permission_mode',
    });
  }
  const data = await postJson<any>(runPath(runId, 'approve', profile), {
    planVersion,
    permissionMode,
  });
  return requireGoalRun(data, '批准计划');
}

export async function pauseRun(
  runId: string,
  profile?: string | null
): Promise<KanbanGoalRun> {
  const data = await postJson<any>(runPath(runId, 'pause', profile), {});
  return requireGoalRun(data, '暂停运行');
}

export async function resumeRun(
  runId: string,
  profile?: string | null
): Promise<KanbanGoalRun> {
  const data = await postJson<any>(runPath(runId, 'resume', profile), {});
  return requireGoalRun(data, '恢复运行');
}

export async function cancelRun(
  runId: string,
  profile?: string | null
): Promise<KanbanGoalRun> {
  const data = await postJson<any>(runPath(runId, 'cancel', profile), {});
  return requireGoalRun(data, '取消运行');
}

export async function reviewRun(
  runId: string,
  input: { approved: boolean; note: string; goalVersion: number | null; planVersion: number | null; verification: unknown; criterionIds?: string[] },
  profile?: string | null
): Promise<KanbanGoalRun> {
  const body: Record<string, unknown> = {
    approved: Boolean(input.approved),
    note: input.note,
    goalVersion: input.goalVersion,
    planVersion: input.planVersion,
    verification: input.verification,
  };
  if (input.criterionIds && input.criterionIds.length > 0) {
    body.criterionIds = input.criterionIds;
  }
  const data = await postJson<any>(runPath(runId, 'review', profile), body);
  return requireGoalRun(data, '人工验收');
}

export function formatKanbanTime(value: number | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatKanbanDuration(startedAt: number, endedAt: number | null): string {
  if (!startedAt) return '—';
  const end = endedAt || Date.now();
  const seconds = Math.max(0, Math.round((end - startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  if (minutes < 60) return `${minutes}m ${remainder}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function shortKanbanId(id: string): string {
  if (!id) return '—';
  return id.length > 12 ? `${id.slice(0, 8)}…${id.slice(-3)}` : id;
}
