import { coreFetch } from './coreAuth';
import { WORKBENCH_BASE, WORKBENCH_HEADERS, workbenchJson, workbenchQuery, type WorkbenchScope } from './workbench';
import { ensureDesktopCore, isDesktopCoreUrl } from './desktopCore';

const base = `${WORKBENCH_BASE}/api/workbench/capabilities`;

export type ImageProvider = '' | 'google' | 'openai';
export type AspectRatio = '1:1' | '3:2' | '2:3' | '16:9' | '9:16';
export interface ReferenceImage { mimeType: string; data: string }
export interface GeneratedImage {
  id: string;
  mimeType: string;
  provider: Exclude<ImageProvider, ''>;
  model: string;
  createdAt: number | string;
  prompt: string;
}
export interface AgentChoice { id: string; name: string; transport: string }
export type AgentTransport = 'acp' | 'codex' | 'claude-code';
export interface AgentConnection extends AgentChoice {
  transport: AgentTransport;
  command: string;
  args: string[];
  projects?: string[];
}
export interface DetectedLocalAgent {
  transport: AgentTransport;
  preset?: string;
  name?: string;
  command: string;
  connectionId: string | null;
}
export interface LocalDiskScan {
  state: 'idle' | 'running' | 'done' | 'cancelled' | 'failed';
  directories: number;
  skipped: number;
}
export interface CapabilitySettings {
  delegate: AgentChoice[];
  image: { provider: ImageProvider; model: string; hasKey: { google: boolean; openai: boolean } };
}

function request<T>(url: string, options: RequestInit = {}) {
  return coreFetch(url, {
    cache: 'no-store', ...options,
    headers: { ...WORKBENCH_HEADERS, ...(options.body ? { 'Content-Type': 'application/json' } : {}) },
  }).then((response) => workbenchJson<T>(response, '此功能需要更新 Cortex Core 或重试'));
}

async function connectionRequest<T>(query = '', options: RequestInit = {}) {
  const desktop = isDesktopCoreUrl(WORKBENCH_BASE);
  async function ensureReady(refresh = false) {
    if (!desktop) return;
    const startup = await ensureDesktopCore({ refresh });
    if (startup.state !== 'ready') throw new Error(startup.message);
  }
  const send = () => coreFetch(base + '/connections' + query, {
    cache: 'no-store', ...options,
    headers: { ...WORKBENCH_HEADERS, ...(options.body ? { 'Content-Type': 'application/json' } : {}) },
  });
  await ensureReady();
  let response = await send();
  if (desktop && response.status === 404) {
    await ensureReady(true);
    response = await send();
  }
  if (response.status === 404) throw new Error('当前 Core 缺少外部 Agent 接口，请打开新版 Cortex 后重试。');
  return workbenchJson<T>(response, '无法读取或保存外部 Agent，请重试。');
}

export const listConnections = (signal?: AbortSignal) =>
  connectionRequest<{ connections: AgentConnection[] }>('', { signal });

export async function scanLocalConnections(signal?: AbortSignal) {
  let snapshot = await connectionRequest<{
    connections: AgentConnection[]; detected?: DetectedLocalAgent[]; diskScan?: LocalDiskScan;
  }>('?scan=disk', { signal });
  if (!Array.isArray(snapshot.detected)) snapshot = await connectionRequest('?scan=1', { signal });
  if (!Array.isArray(snapshot.detected)) throw new Error('当前 Core 缺少本机扫描接口，请打开新版 Cortex 后重试。');
  return { connections: snapshot.connections, detected: snapshot.detected, diskScan: snapshot.diskScan };
}

export const connectionAction = (body: object) =>
  connectionRequest<unknown>('', { method: 'POST', body: JSON.stringify(body) });

export const capabilitySettings = (profile: string, signal?: AbortSignal) =>
  request<CapabilitySettings>(base + '/settings?' + new URLSearchParams({ profile }), { signal });

export const saveCapabilitySettings = (profile: string, change: object) =>
  request<CapabilitySettings>(base + '/settings', { method: 'PATCH', body: JSON.stringify({ profile, ...change }) });

export function imageUrl(scope: WorkbenchScope, id: string) {
  const query = workbenchQuery(scope);
  query.set('id', id);
  return base + '/images?' + query;
}

export const generateImage = (scope: WorkbenchScope, input: {
  prompt: string; aspectRatio: AspectRatio; referenceImageId?: string; referenceImage?: ReferenceImage;
}, signal?: AbortSignal) =>
  request<{ image: GeneratedImage }>(base + '/images', {
    method: 'POST', signal,
    body: JSON.stringify({ profile: scope.profileId, sessionId: scope.sessionId, workspacePath: scope.workspacePath, ...input }),
  });

export type TaskStatus = 'pending' | 'running' | 'review' | 'completed' | 'returned' | 'failed' | 'cancelled';
export interface RoomTask {
  id: string;
  title: string;
  prompt: string;
  kind: 'delegate' | 'image';
  projectName: string;
  cwd: string;
  status: TaskStatus;
  botId?: string;
  agentId?: string;
  agentName?: string;
  output?: string;
  error?: string;
  image?: GeneratedImage | null;
  changedFiles?: string[];
  review?: string;
}
export interface TaskMember { id: string; name?: string; agents: AgentChoice[]; imageReady: boolean }

function roomTaskUrl(profile: string, room: string) {
  return `${WORKBENCH_BASE}/api/workbench/bot-rooms/${encodeURIComponent(room)}/tasks?` + new URLSearchParams({ profile });
}
export const roomTaskImageUrl = (profile: string, room: string, id: string) =>
  roomTaskUrl(profile, room) + '&' + new URLSearchParams({ imageTask: id });
export const readRoomTasks = (profile: string, room: string, signal?: AbortSignal) =>
  request<{ tasks: RoomTask[]; members: TaskMember[] }>(roomTaskUrl(profile, room), { signal });
export const changeRoomTask = (profile: string, room: string, body: object) =>
  request<RoomTask>(roomTaskUrl(profile, room), { method: 'POST', body: JSON.stringify(body) });
