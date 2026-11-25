import type { ProjectItem } from '../types';

export const DEFAULT_WORKSPACE_PROFILE_ID = 'default';

// Prototype demo projects to clean up from storage.
const DEMO_PROJECT_IDS = new Set([
  'proj-new-2',
  'proj-new',
  'proj-ai-post',
  'proj-cortex',
]);

export interface PersistedWorkspaceShards {
  activeProfileId?: string;
  projects?: ProjectItem[];
  projectName?: string;
  projectsByProfile?: Record<string, ProjectItem[]>;
  projectNameByProfile?: Record<string, string>;
  isRightPanelOpen?: boolean;
}

export interface NormalizedWorkspaceShards {
  activeProfileId: string;
  projects: ProjectItem[];
  projectName: string;
  projectsByProfile: Record<string, ProjectItem[]>;
  projectNameByProfile: Record<string, string>;
}

export function normalizeProfileKey(profileId: unknown): string {
  const id = typeof profileId === 'string' ? profileId.trim() : '';
  return id || DEFAULT_WORKSPACE_PROFILE_ID;
}

/**
 * Filter prototype placeholders and deduplicate projects by folderPath/name/id.
 */
export function sanitizeProjectList(raw: unknown): ProjectItem[] {
  if (!Array.isArray(raw)) return [];
  const projects: ProjectItem[] = [];
  const seen = new Set<string>();
  for (const proj of raw) {
    if (!proj || typeof proj !== 'object') continue;
    const item = proj as ProjectItem;
    if (!item.id || DEMO_PROJECT_IDS.has(item.id)) continue;
    const key = (item.folderPath || item.name || item.id).toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      projects.push(item);
    }
  }
  return projects;
}

/**
 * Hydrate profile-sharded workspace state from persisted localStorage data.
 *
 * Backward compatibility: legacy v4 snapshots only stored top-level `projects`
 * and `projectName` without `projectsByProfile`. On first load they migrate
 * cleanly into the `default` profile shard without leaking into named profiles.
 */
export function hydrateWorkspaceShards(
  persisted: PersistedWorkspaceShards | null | undefined,
  initialProfileId: string = DEFAULT_WORKSPACE_PROFILE_ID
): NormalizedWorkspaceShards {
  const p = persisted || {};
  const activeProfileId = normalizeProfileKey(initialProfileId || p.activeProfileId);

  const projectsByProfile: Record<string, ProjectItem[]> = {};
  const projectNameByProfile: Record<string, string> = {};

  if (p.projectsByProfile && typeof p.projectsByProfile === 'object') {
    for (const [profileKey, list] of Object.entries(p.projectsByProfile)) {
      const key = normalizeProfileKey(profileKey);
      projectsByProfile[key] = sanitizeProjectList(list);
    }
  } else if (Array.isArray(p.projects)) {
    // Legacy migration: assign pre-sharding projects strictly to `default`.
    projectsByProfile[DEFAULT_WORKSPACE_PROFILE_ID] = sanitizeProjectList(p.projects);
  }

  if (p.projectNameByProfile && typeof p.projectNameByProfile === 'object') {
    for (const [profileKey, name] of Object.entries(p.projectNameByProfile)) {
      const key = normalizeProfileKey(profileKey);
      if (typeof name === 'string') projectNameByProfile[key] = name;
    }
  } else if (typeof p.projectName === 'string' && p.projectName) {
    projectNameByProfile[DEFAULT_WORKSPACE_PROFILE_ID] = p.projectName;
  }

  if (!projectsByProfile[activeProfileId]) {
    projectsByProfile[activeProfileId] = [];
  }

  return {
    activeProfileId,
    projects: projectsByProfile[activeProfileId],
    projectName: projectNameByProfile[activeProfileId] ?? '',
    projectsByProfile,
    projectNameByProfile,
  };
}

/**
 * Switch the active workspace view to another Profile shard without mutating
 * any other Profile's saved projects.
 */
export function selectProfileShard(
  state: Pick<
    NormalizedWorkspaceShards,
    'activeProfileId' | 'projects' | 'projectName' | 'projectsByProfile' | 'projectNameByProfile'
  >,
  nextProfileId: string
): NormalizedWorkspaceShards {
  const prevKey = normalizeProfileKey(state.activeProfileId);
  const nextKey = normalizeProfileKey(nextProfileId);

  const projectsByProfile: Record<string, ProjectItem[]> = {
    ...state.projectsByProfile,
    [prevKey]: state.projects,
  };
  const projectNameByProfile: Record<string, string> = {
    ...state.projectNameByProfile,
    [prevKey]: state.projectName,
  };

  const nextProjects = projectsByProfile[nextKey] ?? [];
  const nextProjectName = projectNameByProfile[nextKey] ?? '';

  return {
    activeProfileId: nextKey,
    projects: nextProjects,
    projectName: nextProjectName,
    projectsByProfile: {
      ...projectsByProfile,
      [nextKey]: nextProjects,
    },
    projectNameByProfile,
  };
}
