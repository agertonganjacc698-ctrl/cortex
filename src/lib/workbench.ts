import { coreFetch } from './coreAuth';
export const WORKBENCH_BASE = 'http://127.0.0.1:8765';
export const WORKBENCH_PROTOCOL = 1;
export const WORKBENCH_HEADERS = { 'X-Cortex-Workbench': '1' };

export interface WorkbenchScope {
  profileId: string;
  sessionId: string;
  projectId?: string;
  workspacePath?: string;
}

export interface WorkbenchContext {
  rootDir: string;
  projectName: string;
  gitAvailable: boolean;
  gitBranch: string | null;
  gitError?: string;
  modifiedCount: number;
  modifiedFiles: string[];
  progress: string;
}

export function workbenchQuery({ profileId, sessionId, projectId, workspacePath }: WorkbenchScope) {
  const query = new URLSearchParams({ profile: profileId, sessionId });
  if (projectId) query.set('projectId', projectId);
  if (workspacePath) query.set('workspacePath', workspacePath);
  return query;
}

export function workbenchError(error: unknown) {
  if (error instanceof TypeError) return '无法连接 Cortex 工作区，请重试。';
  return error instanceof Error ? error.message : '工作区请求失败，请重试。';
}

/** An HTTP failure that keeps the server status available to callers that need it. */
export class WorkbenchHttpError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'WorkbenchHttpError';
    this.status = status;
  }
}

export function workbenchStatus(error: unknown) {
  return error instanceof WorkbenchHttpError ? error.status : undefined;
}

export async function workbenchJson<T>(response: Response, fallback: string): Promise<T> {
  const data = await response.json().catch(() => null);
  if (!response.ok || data === null) {
    throw new WorkbenchHttpError(typeof data?.error === 'string' ? data.error : fallback, response.status);
  }
  return data as T;
}

export interface WorkbenchRevisionedPage {
  path: string;
  title: string;
  content: string;
  revision: string;
}

export interface WorkbenchPageConflict {
  /** Latest content on disk, which must not be overwritten without an explicit choice. */
  page: WorkbenchRevisionedPage;
  /** The user's unsaved draft, preserved across the conflicting reload. */
  draft: string;
}

export interface WorkbenchReloadResult {
  page: WorkbenchRevisionedPage;
  text: string;
  conflict?: WorkbenchPageConflict;
}

/** Identity of the exact page being viewed, so responses for another page can be ignored. */
export function workbenchViewKey(scope: WorkbenchScope, file?: string) {
  return JSON.stringify([
    scope.profileId, scope.sessionId, scope.projectId ?? '', scope.workspacePath ?? '', file ?? '',
  ]);
}

export function workbenchResponseCurrent(requestKey: string, currentKey: string) {
  return requestKey === currentKey;
}

/**
 * Merge a freshly read page into the editor state. When the revision changed
 * while an unsaved draft exists, keep both the draft and the latest on-disk
 * content and require an explicit choice before anything can be saved.
 */
export function reconcileWorkbenchReload({ current, next, draft, draftRevision }: {
  current?: WorkbenchRevisionedPage;
  next: WorkbenchRevisionedPage;
  draft?: string;
  draftRevision?: string;
}): WorkbenchReloadResult {
  const revisionChanged = (current !== undefined && current.revision !== next.revision)
    || (draftRevision !== undefined && draftRevision !== next.revision);
  if (revisionChanged && draft !== undefined && draft !== next.content) {
    return { page: next, text: draft, conflict: { page: next, draft } };
  }
  return { page: next, text: draft ?? next.content };
}

export type WorkbenchConflictChoice = 'draft' | 'latest';

/**
 * Explicitly resolve a conflict. Keeping the draft re-targets it at the latest
 * revision; using the latest discards the draft and shows the on-disk content.
 */
export function resolveWorkbenchConflict(conflict: WorkbenchPageConflict, choice: WorkbenchConflictChoice) {
  if (choice === 'latest') {
    return { page: conflict.page, text: conflict.page.content, discardDraft: true };
  }
  return { page: conflict.page, text: conflict.draft, discardDraft: false };
}

export function workbenchSaveBlocked({ page, text, pending, conflict }: {
  page?: WorkbenchRevisionedPage;
  text: string;
  pending?: boolean;
  conflict?: unknown;
}) {
  return !page || Boolean(pending) || Boolean(conflict) || text === page.content;
}

/** Request body for saving a page, always under the revision currently shown. */
export function workbenchPageSaveBody(page: { path: string; revision: string }, content: string) {
  return { path: page.path, content, revision: page.revision };
}

export function readWorkbenchContext(scope: WorkbenchScope, signal: AbortSignal) {
  return coreFetch(`${WORKBENCH_BASE}/api/workbench/context?${workbenchQuery(scope)}`, {
    headers: WORKBENCH_HEADERS,
    cache: 'no-store',
    signal,
  }).then((response) => workbenchJson<WorkbenchContext>(response, '无法读取当前工作区'));
}
