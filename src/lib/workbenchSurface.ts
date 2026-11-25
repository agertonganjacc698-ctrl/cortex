import { coreFetch } from './coreAuth';
import {
  WORKBENCH_BASE, WORKBENCH_HEADERS, workbenchJson, workbenchPageSaveBody, workbenchQuery, type WorkbenchScope,
} from './workbench';

export interface WorkspaceFile { path: string; name: string }
export interface WorkspacePage { path: string; title: string; content: string; revision: string }
export interface SideMessage { id: string; role: 'user' | 'assistant'; text: string }

export function workspaceUrl(path: string, scope: WorkbenchScope, params: Record<string, string> = {}) {
  const query = workbenchQuery(scope);
  for (const [key, value] of Object.entries(params)) query.set(key, value);
  return `${WORKBENCH_BASE}/api/workbench/surface${path}?${query}`;
}

function read<T>(path: string, scope: WorkbenchScope, params?: Record<string, string>, signal?: AbortSignal) {
  return coreFetch(workspaceUrl(path, scope, params), {
    headers: WORKBENCH_HEADERS, cache: 'no-store', signal,
  }).then((response) => workbenchJson<T>(response, '无法读取工作台内容'));
}

function save<T>(path: string, scope: WorkbenchScope, method: string, body: object) {
  return coreFetch(workspaceUrl(path, scope), {
    method, headers: { 'Content-Type': 'application/json', ...WORKBENCH_HEADERS },
    body: JSON.stringify(body), cache: 'no-store',
  }).then((response) => workbenchJson<T>(response, '无法保存工作台内容'));
}

export const findWorkspaceFiles = (scope: WorkbenchScope, q: string, signal?: AbortSignal) =>
  read<{ files: WorkspaceFile[]; truncated: boolean }>('/files', scope, { q }, signal);

export const createWorkspacePage = (scope: WorkbenchScope, title: string) =>
  save<WorkspacePage>('/pages', scope, 'POST', { title });

export const readWorkspacePage = (scope: WorkbenchScope, path: string, signal?: AbortSignal) =>
  read<WorkspacePage>('/pages', scope, { path }, signal);

export const saveWorkspacePage = (scope: WorkbenchScope, page: WorkspacePage, content: string) =>
  save<WorkspacePage>('/pages', scope, 'PATCH', workbenchPageSaveBody(page, content));

export const readSideChat = (scope: WorkbenchScope, id: string, signal?: AbortSignal) =>
  read<{ messages: SideMessage[] }>('/side-chat', scope, { id }, signal);

export async function sendSideChat(scope: WorkbenchScope, id: string, input: {
  prompt: string; context: string; model?: string;
}, signal: AbortSignal, onDelta: (text: string) => void) {
  const response = await coreFetch(workspaceUrl('/side-chat', scope, { id }), {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...WORKBENCH_HEADERS },
    body: JSON.stringify(input), signal,
  });
  if (!response.ok) await workbenchJson(response, '侧边聊天无法启动');
  if (!response.body) throw new Error('侧边聊天未返回内容');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let tail = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      tail += decoder.decode(value, { stream: true });
      const lines = tail.split('\n');
      tail = lines.pop() || '';
      for (const line of lines) {
        if (!line) continue;
        const event = JSON.parse(line);
        if (event.type === 'delta') onDelta(event.text);
        else if (event.type === 'error') throw new Error(event.message);
        else if (event.type === 'done') return event.messages as SideMessage[];
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  throw new Error('侧边聊天已断开，请重试');
}

export function addressFromInput(value: string, allowBare = true) {
  const input = value.trim();
  if (!input || /\s/.test(input)) return '';
  const explicit = /^https?:\/\//i.test(input);
  const local = /^(?:localhost|127\.0\.0\.1|\[::1\])(?=[:/]|$)/i.test(input);
  const domain = /^(?:[a-z0-9-]+\.)+[a-z]{2,}(?=[:/?#]|$)/i.test(input);
  if (!explicit && (!allowBare || (!local && !domain))) return '';
  try {
    const parsed = new URL(explicit ? input : `${local ? 'http' : 'https'}://${input}`);
    return parsed.username || parsed.password ? '' : parsed.href;
  } catch { return ''; }
}

export const WORKBENCH_SIDE_EVENT = 'cortex:workbench-side';
export function requestWorkbenchSideChat(prompt = '', excerpt = '') {
  window.dispatchEvent(new CustomEvent(WORKBENCH_SIDE_EVENT, { detail: { prompt, excerpt } }));
}

/**
 * Hand-off for a real deliverable card. The event carries the Profile and
 * session that produced it; the mounted Workbench only reacts when those still
 * match and the reported root equals its live workspace root. `path` is
 * workspace-relative with portable separators, never an href or raw file URL.
 */
export interface WorkbenchOpenFileRequest {
  profileId: string;
  sessionId: string;
  projectId?: string;
  workspacePath?: string;
  rootDir: string;
  path: string;
}

export const WORKBENCH_OPEN_FILE_EVENT = 'cortex:workbench-open-file';

export function requestWorkbenchFileOpen(request: WorkbenchOpenFileRequest): boolean {
  if (typeof window === 'undefined' || !request) return false;
  if (!request.profileId || !request.sessionId || !request.rootDir || !request.path) {
    return false;
  }
  window.dispatchEvent(
    new CustomEvent<WorkbenchOpenFileRequest>(WORKBENCH_OPEN_FILE_EVENT, {
      detail: request,
    })
  );
  return true;
}
