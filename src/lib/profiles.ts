import { coreFetch } from './coreAuth';
import type { SkillConfig } from '../types';

// Cortex agent profile API client.
//
// Profiles are server-side state (GET/POST/DELETE /api/profiles); the frontend
// only keeps presentation data and the selected id. A profile is an identity /
// state-isolation boundary, NOT a sandbox.
//
// Contract: docs/AGENT-REFORM-WIRING.md section 7.1.

const BRIDGE_BASE = 'http://127.0.0.1:8765';

/** Must match server/profiles.mjs PROFILE_ID_RE. */
export const PROFILE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const DEFAULT_PROFILE_ID = 'default';

/**
 * Add the explicit `profile` scope to an API URL while preserving any existing
 * query parameters. Callers must pass the profile captured when the request was
 * launched, so a response cannot be re-scoped after the user switches.
 */
export function withProfileParam(
  url: string,
  profileId: string | null | undefined
): string {
  const id = profileId || DEFAULT_PROFILE_ID;
  const hashIndex = url.indexOf('#');
  const hash = hashIndex >= 0 ? url.slice(hashIndex) : '';
  const withoutHash = hashIndex >= 0 ? url.slice(0, hashIndex) : url;
  const queryIndex = withoutHash.indexOf('?');
  const path = queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash;
  const search = new URLSearchParams(
    queryIndex >= 0 ? withoutHash.slice(queryIndex + 1) : ''
  );
  search.set('profile', id);
  return `${path}?${search.toString()}${hash}`;
}

export interface ProfileInfo {
  id: string;
  name?: string;
  isDefault: boolean;
  home: string;
  description: string;
  model: string | null;
  createdAt: string | null;
}

export interface CreatedProfile {
  id: string;
  name?: string;
  home: string;
  isDefault: boolean;
}

export interface CreateProfileInput {
  id: string;
  name?: string;
  description?: string;
  model?: string | Record<string, unknown>;
}

export interface UpdateProfileInput {
  name?: string;
  description?: string;
}

export class ProfileApiError extends Error {
  code: string;
  status: number;

  constructor(
    message: string,
    options: { code?: string; status?: number } = {}
  ) {
    super(message);
    this.name = 'ProfileApiError';
    this.code = options.code || 'PROFILE_ERROR';
    this.status = options.status || 0;
  }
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
    throw new ProfileApiError(
      `无法连接 Cortex Core：${error?.message || '网络错误'}`,
      { code: 'BRIDGE_UNAVAILABLE' }
    );
  }

  const data = await readJson(response);
  if (!response.ok) {
    throw new ProfileApiError(
      data?.error || `请求失败 (${response.status})`,
      {
        code: data?.code || 'PROFILE_ERROR',
        status: response.status,
      }
    );
  }
  return data as T;
}

function normalizeProfile(raw: any): ProfileInfo {
  return {
    id: String(raw?.id || ''),
    name: typeof raw?.name === 'string' ? raw.name.trim() : '',
    isDefault: Boolean(raw?.isDefault),
    home: String(raw?.home || ''),
    description: typeof raw?.description === 'string' ? raw.description : '',
    model: typeof raw?.model === 'string' && raw.model ? raw.model : null,
    createdAt: typeof raw?.createdAt === 'string' && raw.createdAt ? raw.createdAt : null,
  };
}

export async function listProfiles(): Promise<ProfileInfo[]> {
  const data = await request<{ profiles?: any[] }>('/api/profiles');
  return Array.isArray(data?.profiles)
    ? data.profiles.map(normalizeProfile).filter((profile) => Boolean(profile.id))
    : [];
}

export async function createProfile(input: CreateProfileInput): Promise<CreatedProfile> {
  const body: Record<string, unknown> = { id: input.id };
  if (input.name) body.name = input.name;
  if (input.description) body.description = input.description;
  if (input.model) body.model = input.model;
  const data = await request<{ profile?: any }>('/api/profiles', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const profile = data?.profile;
  if (!profile?.id) {
    throw new ProfileApiError('创建 Agent 失败：服务器未返回配置');
  }
  return {
    id: String(profile.id),
    name: typeof profile.name === 'string' ? profile.name.trim() : '',
    home: String(profile.home || ''),
    isDefault: Boolean(profile.isDefault),
  };
}

export async function updateProfile(id: string, patch: UpdateProfileInput): Promise<ProfileInfo> {
  const data = await request<{ profile?: any }>(`/api/profiles/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  if (!data?.profile?.id) {
    throw new ProfileApiError('更新 Agent 信息失败：服务器未返回配置');
  }
  return normalizeProfile(data.profile);
}

export async function deleteProfile(id: string, confirm: string): Promise<void> {
  await request(`/api/profiles/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm }),
  });
}

export type ProfileBoundaryToolMode = 'full' | 'read_only' | 'no_shell' | 'custom';

export interface ProfileDutyPolicyStatus {
  enabled: boolean;
  status: 'enabled' | 'disabled';
  label: string;
  hasPrimaryDuty: boolean;
  hasAdjacentScope: boolean;
  hasMustHandoffScope: boolean;
}

export interface ProfileBoundary {
  specialty: string;
  dutyEnforcementEnabled?: boolean;
  primaryDuties?: string[];
  allowedAdjacentDuties?: string[];
  mustHandoffScopes?: string[];
  toolMode: ProfileBoundaryToolMode;
  allowedTools: string[];
  disallowedTools: string[];
  blockedCommands: string[];
  maxTurnsPerRun: number | null;
  handoffTargets: string[];
}

export interface ProfileConfig {
  profile: string;
  instructions: string;
  boundary?: ProfileBoundary;
  dutyPolicyStatus?: ProfileDutyPolicyStatus;
  revision: string;
}

export function readProfileConfig(profileId: string, signal: AbortSignal) {
  return request<ProfileConfig>(withProfileParam('/api/profiles/config', profileId), { signal });
}

export function saveProfileConfig(
  profileId: string,
  instructions: string,
  revision: string,
  boundary?: ProfileBoundary
) {
  return request<ProfileConfig>(withProfileParam('/api/profiles/config', profileId), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      instructions,
      revision,
      ...(boundary !== undefined ? { boundary } : {}),
    }),
  });
}

export function listProfileSkills(profileId: string, signal: AbortSignal) {
  return request<{ skills: SkillConfig[] }>(withProfileParam('/api/skills', profileId), { signal });
}

export function setProfileSkillEnabled(profileId: string, id: string, enabled: boolean) {
  return request<{ path: string; enabled: boolean }>(withProfileParam('/api/skills/toggle', profileId), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, enabled }),
  });
}
