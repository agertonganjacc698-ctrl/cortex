import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { ProjectItem } from '../types';
import {
  DEFAULT_WORKSPACE_PROFILE_ID,
  hydrateWorkspaceShards,
  normalizeProfileKey,
  selectProfileShard,
  type PersistedWorkspaceShards,
} from '../lib/workspaceProfileIsolation';
import { useProfileStore } from './useProfileStore';

interface WorkspaceStore {
  isRightPanelOpen: boolean;
  toggleRightPanel: () => void;
  setRightPanelOpen: (open: boolean) => void;
  isRightPanelMaximized: boolean;
  toggleRightPanelMaximized: () => void;
  setRightPanelMaximized: (maximized: boolean) => void;

  activeProfileId: string;
  projectsByProfile: Record<string, ProjectItem[]>;
  projectNameByProfile: Record<string, string>;
  switchProfileWorkspace: (profileId: string) => void;

  projectName: string;
  setProjectName: (name: string) => void;

  projects: ProjectItem[];
  addProject: (p: Omit<ProjectItem, 'id'>) => string;
  updateProject: (id: string, updates: Partial<ProjectItem>) => void;
  removeProject: (id: string) => void;
  togglePinProject: (id: string) => void;
  toggleExpandProject: (id: string) => void;
}

export const DEFAULT_PROJECT_ID = 'default';

const defaultProjects: ProjectItem[] = [];

function currentProfileIdSafe(): string {
  try {
    return normalizeProfileKey(useProfileStore.getState().currentProfileId);
  } catch {
    return DEFAULT_WORKSPACE_PROFILE_ID;
  }
}

export const useWorkspaceStore = create<WorkspaceStore>()(
  persist(
    (set) => ({
      isRightPanelOpen: true, // Open by default for the professional 3-column feel
      toggleRightPanel: () => set((s) => ({ isRightPanelOpen: !s.isRightPanelOpen })),
      setRightPanelOpen: (open) => set({ isRightPanelOpen: open }),

      isRightPanelMaximized: false,
      toggleRightPanelMaximized: () =>
        set((s) => ({
          isRightPanelMaximized: !s.isRightPanelMaximized,
          isRightPanelOpen: !s.isRightPanelMaximized ? true : s.isRightPanelOpen,
        })),
      setRightPanelMaximized: (maximized) => set({ isRightPanelMaximized: maximized }),

      activeProfileId: currentProfileIdSafe(),
      projectsByProfile: { [DEFAULT_WORKSPACE_PROFILE_ID]: defaultProjects },
      projectNameByProfile: {},

      switchProfileWorkspace: (profileId) => {
        set((s) => selectProfileShard(s, profileId));
      },

      projectName: '',
      setProjectName: (name) =>
        set((s) => {
          const key = normalizeProfileKey(s.activeProfileId);
          return {
            projectName: name,
            projectNameByProfile: {
              ...s.projectNameByProfile,
              [key]: name,
            },
          };
        }),

      projects: defaultProjects,

      addProject: (p) => {
        const id = `proj-${Date.now()}`;
        const newProj: ProjectItem = { ...p, id, isExpanded: true };
        set((s) => {
          const key = normalizeProfileKey(s.activeProfileId);
          const next = [newProj, ...s.projects];
          return {
            projects: next,
            projectsByProfile: { ...s.projectsByProfile, [key]: next },
          };
        });
        return id;
      },

      updateProject: (id, updates) => {
        set((s) => {
          const key = normalizeProfileKey(s.activeProfileId);
          const next = s.projects.map((p) => (p.id === id ? { ...p, ...updates } : p));
          return {
            projects: next,
            projectsByProfile: { ...s.projectsByProfile, [key]: next },
          };
        });
      },

      removeProject: (id) => {
        if (!id) return;
        // Removes the Cortex registration only. The project's on-disk folder
        // (folderPath) is never deleted or renamed here.
        set((s) => {
          const key = normalizeProfileKey(s.activeProfileId);
          const next = s.projects.filter((p) => p.id !== id);
          return {
            projects: next,
            projectsByProfile: { ...s.projectsByProfile, [key]: next },
          };
        });
      },

      togglePinProject: (id) => {
        set((s) => {
          const key = normalizeProfileKey(s.activeProfileId);
          const next = s.projects.map((p) =>
            p.id === id ? { ...p, isPinned: !p.isPinned } : p
          );
          return {
            projects: next,
            projectsByProfile: { ...s.projectsByProfile, [key]: next },
          };
        });
      },

      toggleExpandProject: (id) => {
        set((s) => {
          const key = normalizeProfileKey(s.activeProfileId);
          const next = s.projects.map((p) =>
            p.id === id ? { ...p, isExpanded: !p.isExpanded } : p
          );
          return {
            projects: next,
            projectsByProfile: { ...s.projectsByProfile, [key]: next },
          };
        });
      },
    }),
    {
      name: 'cortex-workspace-clean-v4',
      partialize: (state) => {
        const key = normalizeProfileKey(state.activeProfileId);
        return {
          activeProfileId: key,
          projects: state.projects,
          projectName: state.projectName,
          projectsByProfile: {
            ...state.projectsByProfile,
            [key]: state.projects,
          },
          projectNameByProfile: {
            ...state.projectNameByProfile,
            [key]: state.projectName,
          },
          isRightPanelOpen: state.isRightPanelOpen,
        };
      },
      merge: (persisted, current) => {
        const p = (persisted || {}) as PersistedWorkspaceShards;
        const shards = hydrateWorkspaceShards(p, currentProfileIdSafe());
        return {
          ...current,
          ...(typeof p.isRightPanelOpen === 'boolean'
            ? { isRightPanelOpen: p.isRightPanelOpen }
            : {}),
          ...shards,
        };
      },
    }
  )
);

// Keep the workspace project list strictly synchronized with Profile switches.
if (typeof window !== 'undefined') {
  window.addEventListener('cortex-profile-changed', (event: Event) => {
    const detail = (event as CustomEvent<{ profileId?: string }>).detail;
    const nextProfileId = detail?.profileId || currentProfileIdSafe();
    useWorkspaceStore.getState().switchProfileWorkspace(nextProfileId);
  });
}
