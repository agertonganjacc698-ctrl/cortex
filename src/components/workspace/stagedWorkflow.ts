import type { WorkbenchScope } from '../../lib/workbench';

/**
 * Pure parsing and presentation helpers for the read-only staged-workflow
 * status feed. Callers only ever render entries that match the exact metadata
 * contract; a malformed entry rejects the whole feed instead of guessing.
 */

export const STAGED_WORKFLOWS_ROUTE = '/api/workbench/capabilities/workflows';

export const STAGED_WORKFLOW_STATUSES = [
  'RUNNING', 'COMPLETED', 'BLOCKED', 'CANCELLED', 'INTERRUPTED',
] as const;
export type StagedWorkflowStatus = (typeof STAGED_WORKFLOW_STATUSES)[number];

export const STAGED_STAGE_STATUSES = [
  'PENDING', 'RUNNING', 'VERIFIED', 'BLOCKED', 'CANCELLED', 'INTERRUPTED',
] as const;
export type StagedStageStatus = (typeof STAGED_STAGE_STATUSES)[number];

export const STAGED_TASK_STATUSES = [
  'PENDING', 'RUNNING', 'REVIEWING', 'VERIFIED', 'FAILED', 'CANCELLED',
] as const;
export type StagedTaskStatus = (typeof STAGED_TASK_STATUSES)[number];

export interface StagedArtifactRef {
  key: string;
  version: number;
}

export interface StagedTask {
  id: string;
  title: string;
  required: boolean;
  status: StagedTaskStatus;
  attempts: number;
  inputs: StagedArtifactRef[];
  output: StagedArtifactRef;
  note?: string;
  workerProfileId?: string;
  reviewerProfileId?: string;
}

export interface StagedStage {
  id: string;
  label: string;
  status: StagedStageStatus;
  tasks: StagedTask[];
}

export interface StagedWorkflow {
  id: string;
  title: string;
  status: StagedWorkflowStatus;
  stages: StagedStage[];
  artifacts: StagedArtifactRef[];
  updatedAt: string;
}

export interface StagedStatusMeta {
  label: string;
  tone: string;
}

/** Status words are direct translations of the wire values, never inferred. */
export const STAGED_WORKFLOW_STATUS_META: Record<StagedWorkflowStatus, StagedStatusMeta> = {
  RUNNING: { label: '进行中', tone: 'bg-blue-50 text-blue-800' },
  COMPLETED: { label: '已完成', tone: 'bg-emerald-50 text-emerald-800' },
  BLOCKED: { label: '受阻', tone: 'bg-rose-50 text-rose-800' },
  CANCELLED: { label: '已取消', tone: 'bg-slate-100 text-slate-700' },
  INTERRUPTED: { label: '已中断', tone: 'bg-amber-50 text-amber-800' },
};

export const STAGED_STAGE_STATUS_META: Record<StagedStageStatus, StagedStatusMeta> = {
  PENDING: { label: '待开始', tone: 'bg-slate-100 text-slate-700' },
  RUNNING: { label: '进行中', tone: 'bg-blue-50 text-blue-800' },
  VERIFIED: { label: '已验证', tone: 'bg-emerald-50 text-emerald-800' },
  BLOCKED: { label: '受阻', tone: 'bg-rose-50 text-rose-800' },
  CANCELLED: { label: '已取消', tone: 'bg-slate-100 text-slate-700' },
  INTERRUPTED: { label: '已中断', tone: 'bg-amber-50 text-amber-800' },
};

export const STAGED_TASK_STATUS_META: Record<StagedTaskStatus, StagedStatusMeta> = {
  PENDING: { label: '待开始', tone: 'bg-slate-100 text-slate-700' },
  RUNNING: { label: '执行中', tone: 'bg-blue-50 text-blue-800' },
  REVIEWING: { label: '审核中', tone: 'bg-amber-50 text-amber-800' },
  VERIFIED: { label: '已验证', tone: 'bg-emerald-50 text-emerald-800' },
  FAILED: { label: '失败', tone: 'bg-rose-50 text-rose-800' },
  CANCELLED: { label: '已取消', tone: 'bg-slate-100 text-slate-700' },
};

/** Poll only while the activity tab is active and the window is visible. */
export const STAGED_POLL_MS = 4000;
export const STAGED_POLL_MAX_MS = 20000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value);
}

/** Optional metadata fields may be absent, but never empty or non-string. */
function optionalNonEmptyString(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  return isNonEmptyString(value) ? value : null;
}

function normalizeArtifact(value: unknown): StagedArtifactRef | null {
  if (!isRecord(value)) return null;
  const { key, version } = value;
  if (!isNonEmptyString(key)) return null;
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) return null;
  return { key, version };
}

function normalizeArtifacts(value: unknown): StagedArtifactRef[] | null {
  if (!Array.isArray(value)) return null;
  const artifacts: StagedArtifactRef[] = [];
  for (const item of value) {
    const artifact = normalizeArtifact(item);
    if (!artifact) return null;
    artifacts.push(artifact);
  }
  return artifacts;
}

function normalizeTask(value: unknown): StagedTask | null {
  if (!isRecord(value)) return null;
  const id = value.id;
  if (!isNonEmptyString(id)) return null;
  const title = value.title;
  if (typeof title !== 'string') return null;
  const required = value.required;
  if (typeof required !== 'boolean') return null;
  const status = value.status;
  if (!oneOf(status, STAGED_TASK_STATUSES)) return null;
  const attempts = value.attempts;
  if (typeof attempts !== 'number' || !Number.isSafeInteger(attempts) || attempts < 0) return null;
  const inputs = normalizeArtifacts(value.inputs);
  if (!inputs) return null;
  const output = normalizeArtifact(value.output);
  if (!output) return null;
  const note = value.note;
  if (note !== undefined && typeof note !== 'string') return null;
  const workerProfileId = optionalNonEmptyString(value.workerProfileId);
  if (workerProfileId === null) return null;
  const reviewerProfileId = optionalNonEmptyString(value.reviewerProfileId);
  if (reviewerProfileId === null) return null;
  return {
    id, title, required, status, attempts, inputs, output,
    ...(note === undefined ? {} : { note }),
    ...(workerProfileId === undefined ? {} : { workerProfileId }),
    ...(reviewerProfileId === undefined ? {} : { reviewerProfileId }),
  };
}

function normalizeStage(value: unknown): StagedStage | null {
  if (!isRecord(value)) return null;
  const id = value.id;
  if (!isNonEmptyString(id)) return null;
  const label = value.label;
  if (typeof label !== 'string') return null;
  const status = value.status;
  if (!oneOf(status, STAGED_STAGE_STATUSES)) return null;
  if (!Array.isArray(value.tasks)) return null;
  const tasks: StagedTask[] = [];
  const taskIds = new Set<string>();
  for (const item of value.tasks) {
    const task = normalizeTask(item);
    if (!task || taskIds.has(task.id)) return null;
    taskIds.add(task.id);
    tasks.push(task);
  }
  return { id, label, status, tasks };
}

function normalizeWorkflow(value: unknown): StagedWorkflow | null {
  if (!isRecord(value)) return null;
  const id = value.id;
  if (!isNonEmptyString(id)) return null;
  const title = value.title;
  if (typeof title !== 'string') return null;
  const status = value.status;
  if (!oneOf(status, STAGED_WORKFLOW_STATUSES)) return null;
  if (!Array.isArray(value.stages)) return null;
  const stages: StagedStage[] = [];
  const stageIds = new Set<string>();
  for (const item of value.stages) {
    const stage = normalizeStage(item);
    if (!stage || stageIds.has(stage.id)) return null;
    stageIds.add(stage.id);
    stages.push(stage);
  }
  const artifacts = normalizeArtifacts(value.artifacts);
  if (!artifacts) return null;
  const updatedAt = value.updatedAt;
  if (!isNonEmptyString(updatedAt)) return null;
  return { id, title, status, stages, artifacts, updatedAt };
}

/**
 * Parse the GET response `{workflows: [...]}`. Returns `null` for the whole
 * payload when the envelope or any entry is malformed, so the UI never shows
 * a partially guessed list.
 */
export function normalizeStagedWorkflows(payload: unknown): StagedWorkflow[] | null {
  if (!isRecord(payload) || !Array.isArray(payload.workflows)) return null;
  const workflows: StagedWorkflow[] = [];
  const workflowIds = new Set<string>();
  for (const item of payload.workflows) {
    const workflow = normalizeWorkflow(item);
    if (!workflow || workflowIds.has(workflow.id)) return null;
    workflowIds.add(workflow.id);
    workflows.push(workflow);
  }
  return workflows;
}

export function stagedWorkflowsUrl(base: string, query: URLSearchParams) {
  return `${base}${STAGED_WORKFLOWS_ROUTE}?${query.toString()}`;
}

/** Identity of the exact scope a request belongs to; stale responses are ignored. */
export function stagedWorkflowScopeKey(scope: WorkbenchScope) {
  return JSON.stringify([
    scope.profileId,
    scope.sessionId,
    scope.projectId ?? '',
    scope.workspacePath ?? '',
  ]);
}

export function stagedVersionLabel(ref: StagedArtifactRef) {
  return `${ref.key}@v${ref.version}`;
}

/** The only stage called "current" is one the server reports as RUNNING. */
export function stagedCurrentStage(workflow: StagedWorkflow) {
  return workflow.stages.find((stage) => stage.status === 'RUNNING');
}

export interface StagedActiveTask {
  stageId: string;
  stageLabel: string;
  taskId: string;
  taskTitle: string;
  status: 'RUNNING' | 'REVIEWING';
}

/** Worker and reviewer calls the server currently reports as in flight. */
export function stagedActiveTasks(workflow: StagedWorkflow): StagedActiveTask[] {
  const active: StagedActiveTask[] = [];
  for (const stage of workflow.stages) {
    for (const task of stage.tasks) {
      if (task.status !== 'RUNNING' && task.status !== 'REVIEWING') continue;
      active.push({
        stageId: stage.id,
        stageLabel: stage.label,
        taskId: task.id,
        taskTitle: task.title,
        status: task.status,
      });
    }
  }
  return active;
}

export function stagedConcurrency(workflow: StagedWorkflow) {
  const active = stagedActiveTasks(workflow);
  return {
    workers: active.filter((task) => task.status === 'RUNNING').length,
    reviewers: active.filter((task) => task.status === 'REVIEWING').length,
  };
}

/** Bounded retry cadence: 4s, doubling up to 20s, only while visible. */
export function stagedPollDelay(failures: number) {
  const count = Number.isFinite(failures) ? Math.max(0, Math.floor(failures)) : 0;
  return Math.min(STAGED_POLL_MS * 2 ** Math.min(count, 8), STAGED_POLL_MAX_MS);
}

/** Show a real timestamp in local time; keep the raw value when unparseable. */
export function stagedUpdatedAtLabel(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const pad = (part: number) => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
