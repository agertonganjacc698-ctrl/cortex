import { coreFetch } from './coreAuth';
/**
 * Client helpers for Bots-group staged collaboration.
 *
 * The server returns metadata only: stage/task status, participant identity and
 * verified `key@version` receipts. Nothing here ever fetches or renders artifact
 * values, seeds, drafts or reviewer evidence. A malformed payload rejects the
 * whole feed instead of rendering a partial guess.
 */

import { WORKBENCH_BASE, WORKBENCH_HEADERS, workbenchJson } from './workbench';
import type {
  StagedArtifactRef,
  StagedStageStatus,
  StagedTaskStatus,
  StagedWorkflowStatus,
} from '../components/workspace/stagedWorkflow';

/** Must stay in sync with server/room-staged-workflows.mjs. */
export const ROOM_WORKFLOW_GOAL_MAX = 4096;
export const ROOM_WORKFLOW_TOKEN_TTL_MS = 2 * 60 * 1000;
export const ROOM_WORKFLOW_POLL_MS = 1500;
export const ROOM_WORKFLOW_POLL_MAX_MS = 15000;

export interface RoomWorkflowParticipant {
  profileId: string;
  name: string;
  botId?: string;
}

export interface RoomWorkflowTask {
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

export interface RoomWorkflowStage {
  id: string;
  label: string;
  status: StagedStageStatus;
  tasks: RoomWorkflowTask[];
}

export interface RoomWorkflow {
  id: string;
  title: string;
  status: StagedWorkflowStatus;
  stages: RoomWorkflowStage[];
  artifacts: StagedArtifactRef[];
  updatedAt: string;
}

export interface RoomWorkflowFeed {
  workflows: RoomWorkflow[];
  participants: RoomWorkflowParticipant[];
  projectReady: boolean;
  leaderReady: boolean;
  canPropose: boolean;
  notice?: string;
}

export interface RoomWorkflowDraftTask {
  id: string;
  title: string;
  required: boolean;
  inputs: StagedArtifactRef[];
  output: StagedArtifactRef;
  worker: { profileId: string; name: string };
  reviewer: { profileId: string; name: string };
}

export interface RoomWorkflowDraft {
  id: string;
  title: string;
  stages: Array<{ id: string; label: string; tasks: RoomWorkflowDraftTask[] }>;
}

export interface RoomWorkflowProposal {
  token: string;
  expiresAt: number;
  workflow: RoomWorkflowDraft;
  participants: RoomWorkflowParticipant[];
}

const TOKEN_RE = /^[a-f0-9]{64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value);
}

const WORKFLOW_STATUSES: readonly StagedWorkflowStatus[] = [
  'RUNNING', 'COMPLETED', 'BLOCKED', 'CANCELLED', 'INTERRUPTED',
];
const STAGE_STATUSES: readonly StagedStageStatus[] = [
  'PENDING', 'RUNNING', 'VERIFIED', 'BLOCKED', 'CANCELLED', 'INTERRUPTED',
];
const TASK_STATUSES: readonly StagedTaskStatus[] = [
  'PENDING', 'RUNNING', 'REVIEWING', 'VERIFIED', 'FAILED', 'CANCELLED',
];

function normalizeArtifact(value: unknown): StagedArtifactRef | null {
  if (!isRecord(value)) return null;
  const { key, version } = value;
  if (!isNonEmptyString(key)) return null;
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) return null;
  return { key, version };
}

function normalizeRefs(value: unknown): StagedArtifactRef[] | null {
  if (!Array.isArray(value)) return null;
  const refs: StagedArtifactRef[] = [];
  for (const item of value) {
    const ref = normalizeArtifact(item);
    if (!ref) return null;
    refs.push(ref);
  }
  return refs;
}

function optionalId(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  return isNonEmptyString(value) ? value : null;
}

function normalizeTask(value: unknown): RoomWorkflowTask | null {
  if (!isRecord(value)) return null;
  const { id, title, required, status, attempts } = value;
  if (!isNonEmptyString(id) || typeof title !== 'string') return null;
  if (typeof required !== 'boolean') return null;
  if (!oneOf(status, TASK_STATUSES)) return null;
  if (typeof attempts !== 'number' || !Number.isSafeInteger(attempts) || attempts < 0) return null;
  const inputs = normalizeRefs(value.inputs);
  const output = normalizeArtifact(value.output);
  if (!inputs || !output) return null;
  const note = value.note;
  if (note !== undefined && typeof note !== 'string') return null;
  const workerProfileId = optionalId(value.workerProfileId);
  const reviewerProfileId = optionalId(value.reviewerProfileId);
  if (workerProfileId === null || reviewerProfileId === null) return null;
  return {
    id, title, required, status, attempts, inputs, output,
    ...(note === undefined ? {} : { note }),
    ...(workerProfileId === undefined ? {} : { workerProfileId }),
    ...(reviewerProfileId === undefined ? {} : { reviewerProfileId }),
  };
}

function normalizeStage(value: unknown): RoomWorkflowStage | null {
  if (!isRecord(value)) return null;
  const { id, label, status } = value;
  if (!isNonEmptyString(id) || typeof label !== 'string') return null;
  if (!oneOf(status, STAGE_STATUSES)) return null;
  if (!Array.isArray(value.tasks)) return null;
  const taskIds = new Set<string>();
  const tasks: RoomWorkflowTask[] = [];
  for (const item of value.tasks) {
    const task = normalizeTask(item);
    if (!task || taskIds.has(task.id)) return null;
    taskIds.add(task.id);
    tasks.push(task);
  }
  return { id, label, status, tasks };
}

function normalizeWorkflow(value: unknown): RoomWorkflow | null {
  if (!isRecord(value)) return null;
  const { id, title, status, updatedAt } = value;
  if (!isNonEmptyString(id) || typeof title !== 'string') return null;
  if (!oneOf(status, WORKFLOW_STATUSES)) return null;
  if (!Array.isArray(value.stages)) return null;
  const stageIds = new Set<string>();
  const stages: RoomWorkflowStage[] = [];
  for (const item of value.stages) {
    const stage = normalizeStage(item);
    if (!stage || stageIds.has(stage.id)) return null;
    stageIds.add(stage.id);
    stages.push(stage);
  }
  const artifacts = normalizeRefs(value.artifacts);
  if (!artifacts || !isNonEmptyString(updatedAt)) return null;
  return { id, title, status, stages, artifacts, updatedAt };
}

function normalizeParticipant(value: unknown): RoomWorkflowParticipant | null {
  if (!isRecord(value)) return null;
  const { profileId, name } = value;
  if (!isNonEmptyString(profileId) || !isNonEmptyString(name)) return null;
  const botId = optionalId(value.botId);
  if (botId === null) return null;
  return { profileId, name, ...(botId === undefined ? {} : { botId }) };
}

function normalizeParticipants(value: unknown): RoomWorkflowParticipant[] | null {
  if (!Array.isArray(value)) return null;
  const seen = new Set<string>();
  const participants: RoomWorkflowParticipant[] = [];
  for (const item of value) {
    const participant = normalizeParticipant(item);
    if (!participant || seen.has(participant.profileId)) return null;
    seen.add(participant.profileId);
    participants.push(participant);
  }
  return participants;
}

/** Parse the GET envelope; any malformed entry rejects the whole feed. */
export function normalizeRoomWorkflowFeed(payload: unknown): RoomWorkflowFeed | null {
  if (!isRecord(payload)) return null;
  if (!Array.isArray(payload.workflows)) return null;
  const workflowIds = new Set<string>();
  const workflows: RoomWorkflow[] = [];
  for (const item of payload.workflows) {
    const workflow = normalizeWorkflow(item);
    if (!workflow || workflowIds.has(workflow.id)) return null;
    workflowIds.add(workflow.id);
    workflows.push(workflow);
  }
  const participants = normalizeParticipants(payload.participants);
  if (!participants) return null;
  if (typeof payload.projectReady !== 'boolean') return null;
  if (typeof payload.leaderReady !== 'boolean') return null;
  if (typeof payload.canPropose !== 'boolean') return null;
  if (payload.notice !== undefined && typeof payload.notice !== 'string') return null;
  return {
    workflows,
    participants,
    projectReady: payload.projectReady,
    leaderReady: payload.leaderReady,
    canPropose: payload.canPropose,
    ...(payload.notice === undefined ? {} : { notice: payload.notice }),
  };
}

function normalizeDraftRef(value: unknown): StagedArtifactRef | null {
  return normalizeArtifact(value);
}

function normalizeDraftPerson(value: unknown): { profileId: string; name: string } | null {
  if (!isRecord(value)) return null;
  if (!isNonEmptyString(value.profileId) || typeof value.name !== 'string') return null;
  return { profileId: value.profileId, name: value.name };
}

function normalizeDraftTask(value: unknown): RoomWorkflowDraftTask | null {
  if (!isRecord(value)) return null;
  const { id, title, required } = value;
  if (!isNonEmptyString(id) || typeof title !== 'string' || typeof required !== 'boolean') return null;
  const inputs = normalizeRefs(value.inputs);
  const output = normalizeDraftRef(value.output);
  const worker = normalizeDraftPerson(value.worker);
  const reviewer = normalizeDraftPerson(value.reviewer);
  if (!inputs || !output || !worker || !reviewer) return null;
  if (worker.profileId === reviewer.profileId) return null;
  return { id, title, required, inputs, output, worker, reviewer };
}

/** Parse the propose response `{proposal: {...}}`; the token is the only capability. */
export function normalizeRoomWorkflowProposal(payload: unknown): RoomWorkflowProposal | null {
  if (!isRecord(payload) || !isRecord(payload.proposal)) return null;
  const { token, expiresAt } = payload.proposal;
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
  if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= 0) return null;
  const draft = payload.proposal.workflow;
  if (!isRecord(draft)) return null;
  if (!isNonEmptyString(draft.id) || typeof draft.title !== 'string' || !Array.isArray(draft.stages)) {
    return null;
  }
  const stageIds = new Set<string>();
  const stages: RoomWorkflowDraft['stages'] = [];
  for (const item of draft.stages) {
    if (!isRecord(item)) return null;
    if (!isNonEmptyString(item.id) || typeof item.label !== 'string' || !Array.isArray(item.tasks)) {
      return null;
    }
    if (stageIds.has(item.id)) return null;
    stageIds.add(item.id);
    const taskIds = new Set<string>();
    const tasks: RoomWorkflowDraftTask[] = [];
    for (const entry of item.tasks) {
      const task = normalizeDraftTask(entry);
      if (!task || taskIds.has(task.id)) return null;
      taskIds.add(task.id);
      tasks.push(task);
    }
    stages.push({ id: item.id, label: item.label, tasks });
  }
  const participants = normalizeParticipants(payload.proposal.participants);
  if (!participants) return null;
  return {
    token,
    expiresAt,
    workflow: { id: draft.id, title: draft.title, stages },
    participants,
  };
}

export function roomWorkflowsUrl(profile: string, room: string) {
  const query = new URLSearchParams({ profile });
  return `${WORKBENCH_BASE}/api/workbench/bot-rooms/${encodeURIComponent(room)}/workflows?${query.toString()}`;
}

async function requestRoomWorkflows(
  profile: string,
  room: string,
  init: RequestInit = {},
): Promise<unknown> {
  const response = await coreFetch(roomWorkflowsUrl(profile, room), {
    cache: 'no-store',
    ...init,
    headers: {
      ...WORKBENCH_HEADERS,
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  return workbenchJson<unknown>(response, '群阶段协作请求失败，请重试。');
}

export const readRoomWorkflows = (profile: string, room: string, signal?: AbortSignal) =>
  requestRoomWorkflows(profile, room, signal ? { signal } : {});

export const proposeRoomWorkflow = (profile: string, room: string, goal: string) =>
  requestRoomWorkflows(profile, room, {
    method: 'POST',
    body: JSON.stringify({ action: 'propose', goal }),
  });

export const startRoomWorkflow = (profile: string, room: string, token: string) =>
  requestRoomWorkflows(profile, room, {
    method: 'POST',
    body: JSON.stringify({ action: 'start', token }),
  });

export const cancelRoomWorkflow = (profile: string, room: string, id: string) =>
  requestRoomWorkflows(profile, room, {
    method: 'POST',
    body: JSON.stringify({ action: 'cancel', id }),
  });

/** Identity of the exact room a response belongs to; stale responses are ignored. */
export function roomWorkflowScopeKey(profile: string, room: string) {
  return JSON.stringify([profile, room]);
}

export function roomWorkflowParticipantName(
  participants: RoomWorkflowParticipant[],
  profileId: string | undefined,
) {
  if (!profileId) return '';
  return participants.find((entry) => entry.profileId === profileId)?.name || profileId;
}

/** Bounded retry cadence while the panel is visible and unmounted otherwise. */
export function roomWorkflowPollDelay(failures: number) {
  const count = Number.isFinite(failures) ? Math.max(0, Math.floor(failures)) : 0;
  return Math.min(ROOM_WORKFLOW_POLL_MS * 2 ** Math.min(count, 8), ROOM_WORKFLOW_POLL_MAX_MS);
}

/** An older GET must never overwrite a newer mutation response. */
export function roomWorkflowPollApplies(
  startedTicket: number,
  latestTicket: number,
  startedEpoch: number,
  currentEpoch: number,
) {
  return startedTicket === latestTicket && startedEpoch === currentEpoch;
}

export function roomWorkflowExpiresLabel(expiresAt: number, now = Date.now()) {
  if (!Number.isFinite(expiresAt) || !Number.isFinite(now) || expiresAt <= now) return '已过期';
  const seconds = Math.ceil((expiresAt - now) / 1000);
  if (seconds >= 60) return `${Math.ceil(seconds / 60)} 分钟内有效`;
  return `${seconds} 秒内有效`;
}
