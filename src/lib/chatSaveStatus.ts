import { create } from 'zustand';

export type SaveChannelState = 'idle' | 'pending' | 'saved' | 'failed';
export interface ProfileSaveStatus { local: SaveChannelState; core: SaveChannelState; volatile?: boolean }
interface SaveStatusStore {
  profiles: Record<string, ProfileSaveStatus>;
  setChannel: (profile: string, channel: 'local' | 'core', value: SaveChannelState) => void;
  setVolatile: (profile: string, value: boolean) => void;
}
export const useChatSaveStatus = create<SaveStatusStore>((set) => ({
  profiles: {},
  setChannel: (profile, channel, value) => set((state) => {
    const previous = state.profiles[profile] || { local: 'idle', core: 'idle' };
    if (previous[channel] === value || (previous[channel] === 'failed' && value === 'pending')) return state;
    return { profiles: { ...state.profiles, [profile]: { ...previous, [channel]: value } } };
  }),
  setVolatile: (profile, value) => set((state) => {
    const previous = state.profiles[profile] || { local: 'idle', core: 'idle' };
    if (Boolean(previous.volatile) === value) return state;
    return { profiles: { ...state.profiles, [profile]: { ...previous, volatile: value } } };
  }),
}));

// In-memory copy of deletion intents included atomically in the local envelope.
const deletionIntents = new Map<string, string[]>();
export function setChatDeletionIntents(profile: string, ids: string[]) { deletionIntents.set(profile, ids); }
export function getChatDeletionIntents(profile: string) { return deletionIntents.get(profile) || []; }
