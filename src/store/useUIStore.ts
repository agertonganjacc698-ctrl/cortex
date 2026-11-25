import { create } from 'zustand';
import { persist } from 'zustand/middleware';

interface UserProfile {
  name: string;
  bio: string;
  avatarUrl: string;
}

export interface ApprovalRequest {
  id: string;
  sessionId?: string;
  windowId?: string;
  method?: string;
  title: string;
  message?: string;
  options?: string[];
  /** Optional engine metadata; the current engine does not send these yet. */
  source?: string;
  security?: boolean;
  respond?: (confirmed?: boolean, value?: string, cancelled?: boolean) => void;
}

export type KanbanModalView = 'board' | 'records' | 'pending';

interface UIStore {
  isDrawerOpen: boolean;
  isTasksOpen: boolean;
  isKanbanOpen: boolean;
  kanbanView: KanbanModalView;
  isBotsOpen: boolean;
  isRedTeamOpen: boolean;
  isSettingsOpen: boolean;
  isProfileOpen: boolean;
  isLanguageMenuOpen: boolean;
  settingsActiveTab: string;
  settingsProfileId: string | null;
  language: 'zh-CN' | 'en';
  profile: UserProfile;
  pendingApprovals: ApprovalRequest[];

  setDrawerOpen: (open: boolean) => void;
  setTasksOpen: (open: boolean) => void;
  setKanbanOpen: (open: boolean) => void;
  setKanbanView: (view: KanbanModalView) => void;
  openKanbanView: (view: KanbanModalView) => void;
  setBotsOpen: (open: boolean) => void;
  setRedTeamOpen: (open: boolean) => void;
  toggleDrawer: () => void;
  setSettingsOpen: (open: boolean) => void;
  setProfileOpen: (open: boolean) => void;
  setLanguageMenuOpen: (open: boolean) => void;
  setSettingsActiveTab: (tab: string) => void;
  openProfileSettings: (profileId: string) => void;
  clearSettingsProfile: () => void;
  setLanguage: (lang: 'zh-CN' | 'en') => void;
  updateProfile: (updates: Partial<UserProfile>) => void;
  enqueueApproval: (request: ApprovalRequest) => void;
  resolveApproval: (id: string) => void;
  /**
   * Atomically claim an approval for answering. Returns false for a request
   * that was already answered, which guarantees exactly one response per id
   * across remounts and duplicate UI instances.
   */
  claimApproval: (id: string) => boolean;
}

// Process-wide, deliberately outside the persisted store: a resolved request
// id is never answerable again, even if a duplicate event arrives late.
const claimedApprovals = new Set<string>();

export const useUIStore = create<UIStore>()(
  persist(
    (set) => ({
  isDrawerOpen: false,
  isTasksOpen: false,
  isKanbanOpen: false,
  kanbanView: 'board',
  isBotsOpen: false,
  isRedTeamOpen: false,
  isSettingsOpen: false,
  isProfileOpen: false,
  isLanguageMenuOpen: false,
  settingsActiveTab: 'tab-general',
  settingsProfileId: null,
  language: 'zh-CN',
  pendingApprovals: [],
  profile: {
    name: 'User',
    bio: '',
    avatarUrl: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=200&auto=format&fit=crop&q=80',
  },

  setDrawerOpen: (open) => set({ isDrawerOpen: open }),
  setTasksOpen: (open) => set({ isTasksOpen: open }),
  setKanbanOpen: (open) => set({ isKanbanOpen: open }),
  setKanbanView: (view) => set({ kanbanView: view }),
  openKanbanView: (view) => set({ isKanbanOpen: true, kanbanView: view }),
  setBotsOpen: (open) => set({ isBotsOpen: open }),
  setRedTeamOpen: (open) => set({ isRedTeamOpen: open }),
  toggleDrawer: () => set((s) => ({ isDrawerOpen: !s.isDrawerOpen })),
  setSettingsOpen: (open) => set({ isSettingsOpen: open }),
  setProfileOpen: (open) => set({ isProfileOpen: open }),
  setLanguageMenuOpen: (open) => set({ isLanguageMenuOpen: open }),
  setSettingsActiveTab: (tab) => set({ settingsActiveTab: tab, settingsProfileId: null }),
  openProfileSettings: (profileId) => set({
    isSettingsOpen: true, settingsActiveTab: 'tab-profile', settingsProfileId: profileId,
  }),
  clearSettingsProfile: () => set({ settingsProfileId: null }),
  setLanguage: (lang) => set({ language: lang, isLanguageMenuOpen: false }),
  updateProfile: (updates) =>
    set((s) => ({ profile: { ...s.profile, ...updates } })),
  enqueueApproval: (request) =>
    set((s) =>
      claimedApprovals.has(request.id) ||
      s.pendingApprovals.some((item) => item.id === request.id)
        ? s
        : { pendingApprovals: [...s.pendingApprovals, request] }
    ),
  resolveApproval: (id) => {
    // Resolved means answered or abandoned by the engine/profile switch; a
    // late duplicate event must not resurrect an answerable prompt.
    if (id) claimedApprovals.add(id);
    set((s) => ({
      pendingApprovals: s.pendingApprovals.filter((item) => item.id !== id),
    }));
  },
  claimApproval: (id) => {
    if (!id || claimedApprovals.has(id)) return false;
    claimedApprovals.add(id);
    return true;
  },
    }),
    {
      name: 'cortex-ui-storage',
      partialize: (state) => ({ profile: state.profile, language: state.language }),
    }
  )
);
