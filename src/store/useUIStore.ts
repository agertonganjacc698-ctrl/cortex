import { create } from 'zustand';
import { persist } from 'zustand/middleware';

interface UserProfile {
  name: string;
  bio: string;
  avatarUrl: string;
}

export interface ApprovalRequest {
  id: string;
  method?: string;
  title: string;
  message?: string;
  options?: string[];
}

interface UIStore {
  isDrawerOpen: boolean;
  isSettingsOpen: boolean;
  isProfileOpen: boolean;
  isLanguageMenuOpen: boolean;
  settingsActiveTab: string;
  language: 'zh-CN' | 'en';
  profile: UserProfile;
  pendingApprovals: ApprovalRequest[];

  setDrawerOpen: (open: boolean) => void;
  toggleDrawer: () => void;
  setSettingsOpen: (open: boolean) => void;
  setProfileOpen: (open: boolean) => void;
  setLanguageMenuOpen: (open: boolean) => void;
  setSettingsActiveTab: (tab: string) => void;
  setLanguage: (lang: 'zh-CN' | 'en') => void;
  updateProfile: (updates: Partial<UserProfile>) => void;
  enqueueApproval: (request: ApprovalRequest) => void;
  resolveApproval: (id: string) => void;
}

export const useUIStore = create<UIStore>()(
  persist(
    (set) => ({
  isDrawerOpen: false,
  isSettingsOpen: false,
  isProfileOpen: false,
  isLanguageMenuOpen: false,
  settingsActiveTab: 'tab-general',
  language: 'zh-CN',
  pendingApprovals: [],
  profile: {
    name: 'User',
    bio: '',
    avatarUrl: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=200&auto=format&fit=crop&q=80',
  },

  setDrawerOpen: (open) => set({ isDrawerOpen: open }),
  toggleDrawer: () => set((s) => ({ isDrawerOpen: !s.isDrawerOpen })),
  setSettingsOpen: (open) => set({ isSettingsOpen: open }),
  setProfileOpen: (open) => set({ isProfileOpen: open }),
  setLanguageMenuOpen: (open) => set({ isLanguageMenuOpen: open }),
  setSettingsActiveTab: (tab) => set({ settingsActiveTab: tab }),
  setLanguage: (lang) => set({ language: lang, isLanguageMenuOpen: false }),
  updateProfile: (updates) =>
    set((s) => ({ profile: { ...s.profile, ...updates } })),
  enqueueApproval: (request) =>
    set((s) =>
      s.pendingApprovals.some((item) => item.id === request.id)
        ? s
        : { pendingApprovals: [...s.pendingApprovals, request] }
    ),
  resolveApproval: (id) =>
    set((s) => ({
      pendingApprovals: s.pendingApprovals.filter((item) => item.id !== id),
    })),
    }),
    {
      name: 'cortex-ui-storage',
      partialize: (state) => ({ profile: state.profile, language: state.language }),
    }
  )
);
