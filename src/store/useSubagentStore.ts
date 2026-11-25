import { coreFetch } from '../lib/coreAuth';
import { create } from 'zustand';
import { useChatStore } from './useChatStore';
import { useProfileStore } from './useProfileStore';

export interface SubagentStatus {
  id: string;
  role: string;
  task: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  note?: string;
  updatedAt?: number;
}

interface SubagentStore {
  agents: SubagentStatus[];
  scopeKey: string;
  selectedId: string | null;
  setSelectedId: (id: string | null) => void;
  refresh: () => Promise<void>;
}

let request = 0;

export const useSubagentStore = create<SubagentStore>((set, get) => ({
  agents: [],
  scopeKey: '',
  selectedId: null,
  setSelectedId: (id) => set({ selectedId: id }),
  refresh: async () => {
    const epoch = ++request;
    const sessionId = useChatStore.getState().activeSessionId;
    const profileId = useProfileStore.getState().currentProfileId;
    const scopeKey = JSON.stringify([profileId, sessionId]);
    if (scopeKey !== get().scopeKey) set({ scopeKey, agents: [], selectedId: null });
    if (!sessionId) return;
    try {
      const query = new URLSearchParams({ sessionId, profile: profileId });
      const res = await coreFetch(`http://127.0.0.1:8765/api/subagents?${query}`, { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (epoch === request && sessionId === useChatStore.getState().activeSessionId &&
          profileId === useProfileStore.getState().currentProfileId) set({ agents: data.agents || [] });
    } catch { /* The next refresh will retry. */ }
  },
}));
