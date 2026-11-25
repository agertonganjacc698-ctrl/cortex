import { coreFetch } from './coreAuth';
import { WORKBENCH_BASE, WORKBENCH_HEADERS, workbenchJson } from './workbench';

const route = `${WORKBENCH_BASE}/api/workbench/capabilities/workflow-access`;

/** Matches server/profiles.mjs PROFILE_ID_RE. Grants carry ids only. */
export const WORKFLOW_PROFILE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const WORKFLOW_ACCESS_LIMIT = 32;

/**
 * Inbound staged-workflow grant for one receiving Profile. The values are
 * local Profile identifiers only; there is no path, command or secret field.
 */
export interface WorkflowAccess {
  inboundProfileIds: string[];
}

/** Keep only well-formed, unique Profile ids; never echo anything else. */
export function normalizeInboundProfileIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !WORKFLOW_PROFILE_ID_PATTERN.test(entry)) continue;
    if (!ids.includes(entry)) ids.push(entry);
    if (ids.length >= WORKFLOW_ACCESS_LIMIT) break;
  }
  return ids;
}

/**
 * The profile selector is captured in the URL at call time. A response can
 * never be re-scoped to another Profile after the user switches selection;
 * callers pass the id they loaded for and abort stale requests.
 */
export function workflowAccessUrl(profileId: string, base = route) {
  return `${base}?${new URLSearchParams({ profile: profileId })}`;
}

function request(
  profileId: string,
  options: RequestInit = {}
): Promise<WorkflowAccess> {
  return coreFetch(workflowAccessUrl(profileId), {
    cache: 'no-store',
    ...options,
    headers: {
      ...WORKBENCH_HEADERS,
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    },
  }).then(async (response) => {
    const data = await workbenchJson<WorkflowAccess>(
      response,
      '无法读取或保存阶段协作授权，请重试。'
    );
    return { inboundProfileIds: normalizeInboundProfileIds(data?.inboundProfileIds) };
  });
}

export function readWorkflowAccess(profileId: string, signal?: AbortSignal) {
  return request(profileId, { signal });
}

/** Explicit opt-in save/revoke; the server validates existence and tombstones. */
export function saveWorkflowAccess(
  profileId: string,
  inboundProfileIds: string[],
  signal?: AbortSignal
) {
  return request(profileId, {
    method: 'PATCH',
    signal,
    body: JSON.stringify({
      inboundProfileIds: normalizeInboundProfileIds(inboundProfileIds),
    }),
  });
}
