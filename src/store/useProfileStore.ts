import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import {
  CreateProfileInput,
  CreatedProfile,
  DEFAULT_PROFILE_ID,
  ProfileApiError,
  ProfileInfo,
  UpdateProfileInput,
  createProfile as createProfileRequest,
  deleteProfile as deleteProfileRequest,
  listProfiles,
  updateProfile as updateProfileRequest,
} from '../lib/profiles';

export { DEFAULT_PROFILE_ID };
export type { CreateProfileInput, ProfileInfo };

const STORAGE_NAME = 'cortex-profile-storage';

/**
 * Rendered before the first successful /api/profiles call so the app always has
 * a usable default. It mirrors the server's default profile without inventing
 * filesystem paths.
 */
const FALLBACK_DEFAULT_PROFILE: ProfileInfo = {
  id: DEFAULT_PROFILE_ID,
  isDefault: true,
  home: '',
  description: '',
  model: null,
  createdAt: null,
};

interface ProfileStore {
  currentProfileId: string;
  profiles: ProfileInfo[];
  loaded: boolean;
  loading: boolean;
  error: string | null;

  fetchProfiles: () => Promise<boolean>;
  createProfile: (input: CreateProfileInput) => Promise<CreatedProfile>;
  updateProfile: (id: string, patch: UpdateProfileInput) => Promise<ProfileInfo>;
  removeProfile: (id: string, confirm: string) => Promise<void>;
  switchProfile: (id: string) => boolean;
  clearError: () => void;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return typeof error === 'string' ? error : '未知错误';
}

function sortedProfiles(profiles: ProfileInfo[]): ProfileInfo[] {
  return [...profiles].sort((a, b) => {
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    return a.id.localeCompare(b.id);
  });
}

/**
 * The engine client listens for these window events instead of importing this
 * store, which keeps the store -> engine dependency direction one-way.
 */
function notifyProfileChanged(profileId: string) {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent('cortex-profile-changed', { detail: { profileId } })
  );
}

/** Ask the engine to drop sockets/engines without changing the selected id. */
function notifyProfileRuntimeRelease(profileId: string) {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent('cortex-profile-runtime-release', { detail: { profileId } })
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// App startup and the switcher mount can race; share one in-flight request.
let inFlightFetch: Promise<boolean> | null = null;

export const useProfileStore = create<ProfileStore>()(
  persist(
    (set, get) => ({
      currentProfileId: DEFAULT_PROFILE_ID,
      profiles: [FALLBACK_DEFAULT_PROFILE],
      loaded: false,
      loading: false,
      error: null,

      fetchProfiles: () => {
        if (inFlightFetch) return inFlightFetch;
        set({ loading: true, error: null });
        inFlightFetch = (async () => {
          try {
            const profiles = await listProfiles();
            const list = profiles.length ? profiles : [FALLBACK_DEFAULT_PROFILE];
            const previous = get();
            const current = previous.currentProfileId || DEFAULT_PROFILE_ID;
            const stillExists = list.some((profile) => profile.id === current);
            set({
              profiles: sortedProfiles(list),
              currentProfileId: stillExists ? current : DEFAULT_PROFILE_ID,
              loaded: true,
              loading: false,
              error: null,
            });
            // A profile deleted from another window must also rebuild the
            // engine and reload conversations here. On first hydration this
            // is a no-op for the engine and makes App/initChatPersistence pick
            // up the reconciled default id.
            if (previous.currentProfileId !== DEFAULT_PROFILE_ID && !stillExists) {
              notifyProfileChanged(DEFAULT_PROFILE_ID);
            }
            return true;
          } catch (error) {
            set((state) => ({
              loading: false,
              error: errorMessage(error),
              profiles: state.profiles.length
                ? state.profiles
                : [FALLBACK_DEFAULT_PROFILE],
            }));
            return false;
          } finally {
            inFlightFetch = null;
          }
        })();
        return inFlightFetch;
      },

      createProfile: async (input) => {
        set({ error: null });
        try {
          const created = await createProfileRequest(input);
          const optimistic: ProfileInfo = {
            id: created.id,
            name: created.name || input.name || '',
            isDefault: created.isDefault,
            home: created.home,
            description: input.description || '',
            model: null,
            createdAt: new Date().toISOString(),
          };
          set((state) => ({
            profiles: sortedProfiles([
              ...state.profiles.filter((profile) => profile.id !== created.id),
              optimistic,
            ]),
            error: null,
          }));
          // Reconcile with the server list; keep the optimistic entry if the
          // refresh fails so the newly created profile is still selectable.
          await get().fetchProfiles();
          return created;
        } catch (error) {
          const message = errorMessage(error);
          set({ error: message });
          throw error instanceof Error ? error : new Error(message);
        }
      },

      updateProfile: async (id, patch) => {
        set({ error: null });
        try {
          const updated = await updateProfileRequest(id, patch);
          set((state) => ({
            profiles: sortedProfiles(
              state.profiles.map((profile) =>
                profile.id === id ? { ...profile, ...updated } : profile
              )
            ),
            error: null,
          }));
          return updated;
        } catch (error) {
          const message = errorMessage(error);
          set({ error: message });
          throw error instanceof Error ? error : new Error(message);
        }
      },

      removeProfile: async (id, confirm) => {
        if (id === DEFAULT_PROFILE_ID) {
          const message = '默认 Profile 不可删除';
          set({ error: message });
          throw new Error(message);
        }
        if (confirm !== id) {
          const message = `请输入 ${id} 以确认删除`;
          set({ error: message });
          throw new Error(message);
        }

        set({ error: null });
        const wasActive = get().currentProfileId === id;

        // A live engine holds the profile's engine.lock. Releasing our sockets
        // first lets the same profile be removed from this window.
        if (wasActive) {
          notifyProfileRuntimeRelease(id);
          await delay(400);
        }

        const attemptDelete = () =>
          deleteProfileRequest(id, confirm).catch(async (error) => {
            const lockError =
              error instanceof ProfileApiError &&
              (error.code === 'PROFILE_LOCKED' ||
                error.code === 'PROFILE_LOCK_OWNED_BY_OTHER');
            if (!lockError) throw error;
            // Give the core process a moment to die and release the lock, then
            // retry exactly once. Another window owning the lock still fails
            // with the server's diagnostic message.
            notifyProfileRuntimeRelease(id);
            await delay(700);
            await deleteProfileRequest(id, confirm);
          });

        try {
          await attemptDelete();
        } catch (error) {
          const message = errorMessage(error);
          set({ error: message });
          throw error instanceof Error ? error : new Error(message);
        }

        // The user may have switched profiles while DELETE was in flight. The
        // acknowledgement must not steal a selection made after the request
        // started: only fall back when this profile is still the active one.
        const stillActive = get().currentProfileId === id;
        set((state) => ({
          profiles: state.profiles.filter((profile) => profile.id !== id),
          ...(stillActive
            ? { currentProfileId: DEFAULT_PROFILE_ID }
            : {}),
          error: null,
        }));

        // Keep the engine's profile notification aligned with the selection
        // that actually changed. A later switch already notified for its own
        // target, and overriding it here would interrupt that profile.
        if (stillActive) {
          notifyProfileChanged(DEFAULT_PROFILE_ID);
        }

        // Refresh in the background; the optimistic removal above already
        // reflects the successful DELETE.
        await get().fetchProfiles();
      },

      switchProfile: (id) => {
        const target = id || DEFAULT_PROFILE_ID;
        const state = get();
        const exists =
          target === DEFAULT_PROFILE_ID ||
          state.profiles.some((profile) => profile.id === target);
        if (!exists) {
          set({ error: `Profile '${target}' 不存在` });
          return false;
        }
        if (state.currentProfileId === target) return true;
        set({ currentProfileId: target, error: null });
        notifyProfileChanged(target);
        return true;
      },

      clearError: () => set({ error: null }),
    }),
    {
      name: STORAGE_NAME,
      partialize: (state) => ({ currentProfileId: state.currentProfileId }),
    }
  )
);
