import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { ProjectItem } from '../types';

export interface ArtifactItem {
  id: string;
  name: string;
  type: 'html' | 'preview' | 'image' | 'code' | 'doc';
  path?: string;
  url?: string;
  timestamp: string;
}

export interface SourceItem {
  id: string;
  title: string;
  type: string;
  path?: string;
}

interface WorkspaceStore {
  isRightPanelOpen: boolean;
  toggleRightPanel: () => void;
  setRightPanelOpen: (open: boolean) => void;

  projectName: string;
  setProjectName: (name: string) => void;

  projects: ProjectItem[];
  addProject: (p: Omit<ProjectItem, 'id'>) => string;
  updateProject: (id: string, updates: Partial<ProjectItem>) => void;
  removeProject: (id: string) => void;
  togglePinProject: (id: string) => void;
  toggleExpandProject: (id: string) => void;

  modifiedCount: number;
  modifiedFiles: string[];
  fetchWorkspaceInfo: (workspacePath?: string) => Promise<void>;

  artifacts: ArtifactItem[];
  sources: SourceItem[];
  addArtifact: (artifact: Omit<ArtifactItem, 'id' | 'timestamp'>) => void;
  removeArtifact: (id: string) => void;
}

export const DEFAULT_PROJECT_ID = 'proj-cortex';

// Prototype projects that used to ship with the UI.
const DEMO_PROJECT_IDS = new Set(['proj-new-2', 'proj-new', 'proj-ai-post']);

const createWorkspaceProject = (name = 'cortex', folderPath = '/Users/zy/Desktop/cortex'): ProjectItem => ({
  id: DEFAULT_PROJECT_ID,
  name,
  folderPath,
  isExpanded: true,
  isPinned: false,
});

const defaultProjects: ProjectItem[] = [createWorkspaceProject()];

export const useWorkspaceStore = create<WorkspaceStore>()(
  persist(
    (set, get) => ({
      isRightPanelOpen: true, // Open by default for the professional 3-column feel
      toggleRightPanel: () => set((s) => ({ isRightPanelOpen: !s.isRightPanelOpen })),
      setRightPanelOpen: (open) => set({ isRightPanelOpen: open }),

      projectName: 'cortex',
      setProjectName: (name) => set({ projectName: name }),

      projects: defaultProjects,

      addProject: (p) => {
        const id = `proj-${Date.now()}`;
        const newProj: ProjectItem = { ...p, id, isExpanded: true };
        set((s) => ({ projects: [newProj, ...s.projects] }));
        return id;
      },

      updateProject: (id, updates) => {
        set((s) => ({
          projects: s.projects.map((p) => (p.id === id ? { ...p, ...updates } : p)),
        }));
      },

      removeProject: (id) => {
        set((s) => ({
          projects: s.projects.filter((p) => p.id !== id),
        }));
      },

      togglePinProject: (id) => {
        set((s) => ({
          projects: s.projects.map((p) =>
            p.id === id ? { ...p, isPinned: !p.isPinned } : p
          ),
        }));
      },

      toggleExpandProject: (id) => {
        set((s) => ({
          projects: s.projects.map((p) =>
            p.id === id ? { ...p, isExpanded: !p.isExpanded } : p
          ),
        }));
      },

  modifiedCount: 0,
  modifiedFiles: [],

  fetchWorkspaceInfo: async (workspacePath?: string) => {
    try {
      const query = workspacePath ? `?path=${encodeURIComponent(workspacePath)}` : '';
      const res = await fetch(`http://127.0.0.1:8765/api/workspace/info${query}`);
      if (res.ok) {
        const data = await res.json();
        const realArtifacts: ArtifactItem[] = (data.recentFiles || []).map((f: any, idx: number) => ({
          id: `art-${idx}`,
          name: f.name,
          type: f.type || 'code',
          path: f.path,
          timestamp: '实时',
        }));

        const realSources: SourceItem[] = [
          {
            id: 'src-workspace',
            title: `工作区: ${data.rootDir || '未连接'}${data.gitBranch ? ` (${data.gitBranch})` : ''}`,
            type: 'workspace',
            path: data.rootDir,
          },
          { id: 'src-bridge', title: 'Cortex 引擎 · 本地运行', type: 'service' },
        ];

        set((s) => ({
          projectName: data.projectName || 'cortex',
          modifiedCount: data.modifiedCount || 0,
          modifiedFiles: data.modifiedFiles || [],
          artifacts: realArtifacts,
          sources: realSources,
          projects: workspacePath
            ? s.projects
            : s.projects.some((p) => p.id === DEFAULT_PROJECT_ID)
              ? s.projects.map((p) =>
                  p.id === DEFAULT_PROJECT_ID
                    ? {
                        ...p,
                        name: data.projectName || p.name,
                        folderPath: data.rootDir || p.folderPath,
                      }
                    : p
                )
              : [
                  createWorkspaceProject(data.projectName, data.rootDir),
                  ...s.projects.filter((p) => !DEMO_PROJECT_IDS.has(p.id)),
                ],
        }));
      }
    } catch {}
  },

  artifacts: [],
  sources: [],

  addArtifact: (art) =>
    set((s) => {
      const filtered = s.artifacts.filter((a) => a.path !== art.path || a.name !== art.name);
      return {
        artifacts: [
          {
            ...art,
            id: `art-${Date.now()}`,
            timestamp: '刚刚',
          },
          ...filtered,
        ],
      };
    }),

  removeArtifact: (id) =>
    set((s) => ({
      artifacts: s.artifacts.filter((a) => a.id !== id),
    })),
  }),
  {
    name: 'cortex-workspace-clean-v4',
    partialize: (state) => ({
      projects: state.projects,
      projectName: state.projectName,
      isRightPanelOpen: state.isRightPanelOpen,
    }),
    merge: (persisted, current) => {
      const p = (persisted || {}) as Partial<WorkspaceStore>;
      const rawProjects = (p.projects || []).filter(
        (project) => project && !DEMO_PROJECT_IDS.has(project.id)
      );
      if (!rawProjects.some((project) => project.id === DEFAULT_PROJECT_ID)) {
        rawProjects.unshift(createWorkspaceProject(p.projectName || '当前工作区'));
      }
      // Deduplicate projects by path or name to prevent duplicate folders
      const projects: ProjectItem[] = [];
      const seen = new Set<string>();
      for (const proj of rawProjects) {
        const key = (proj.folderPath || proj.name || proj.id).toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          projects.push(proj);
        }
      }
      return { ...current, ...p, projects };
    },
  }
)
);
