import { coreFetch } from '../lib/coreAuth';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { ModelConfig, SkillConfig, RagCollection, TokenStats, CoreBridgeConfig, ApprovalMode } from '../types';
import { useProfileStore } from './useProfileStore';
import { DEFAULT_PROFILE_ID, withProfileParam } from '../lib/profiles';

interface SettingsStore {
  // General
  liquidGlass: boolean;
  soundFeedback: boolean;
  globalHotkey: boolean;
  theme: 'light' | 'dark' | 'system';
  approvalMode: ApprovalMode;
  cavemanMode: boolean;
  setCavemanMode: (val: boolean) => void;
  projectMemoryEnabled: boolean;
  setProjectMemoryEnabled: (val: boolean) => void;
  autoThinking: boolean;
  setAutoThinking: (val: boolean) => void;
  reasoningLevel: number;
  thinkingSchemaVersion?: number;
  setReasoningLevel: (level: number) => void;
  setLiquidGlass: (val: boolean) => void;
  setSoundFeedback: (val: boolean) => void;
  setGlobalHotkey: (val: boolean) => void;
  setTheme: (theme: 'light' | 'dark' | 'system') => void;
  setApprovalMode: (mode: ApprovalMode) => void;

  // Backend Core
  coreBridge: CoreBridgeConfig;
  setCoreBridgeConnected: (connected: boolean, latencyMs?: number) => void;

  // Models
  models: ModelConfig[];
  // Persisted model-cache and local-deletion lists keyed by profile. The live
  // fields above always mirror the currently selected profile's entry.
  modelsByProfile: Record<string, ModelConfig[]>;
  hiddenModelIds: string[];
  // Hidden model ids live per profile so a switch never inherits or erases
  // another profile's local deletions.
  hiddenModelIdsByProfile: Record<string, string[]>;
  restoreHiddenModels: () => void;
  addModel: (model: Omit<ModelConfig, 'id'>) => void;
  updateModel: (id: string, updates: Partial<ModelConfig>) => void;
  deleteModel: (id: string) => void;
  setDefaultModel: (id: string) => void;
  toggleModel: (id: string) => void;
  fetchModelStatus: () => Promise<void>;
  saveProviderKey: (provider: string, apiKey: string) => Promise<boolean>;
  probeModelData: (params: {
    modelId: string;
    provider?: string;
    api?: string;
    baseUrl?: string;
    apiKey?: string;
    useSavedKey?: boolean;
  }) => Promise<any>;
  saveCustomModel: (
    model: Omit<Partial<ModelConfig>, 'contextWindow'> & {
      contextWindow?: string | number;
      autoDetect?: boolean;
    }
  ) => Promise<boolean>;

  // Skills (backed by the local Cortex skills directories via the bridge)
  skills: SkillConfig[];
  fetchSkills: () => Promise<void>;
  toggleSkill: (id: string) => Promise<void>;

  // RAG (backed by the local index in ~/.cortex/rag.json)
  ragCollections: RagCollection[];
  fetchRagCollections: () => Promise<void>;
  deleteRagCollection: (id: string) => Promise<void>;
  toggleRagCollection: (id: string, enabled: boolean) => Promise<void>;
  uploadRagDocument: (id: string, name: string, content: string) => Promise<void>;

  // Token Stats
  tokenStats: TokenStats;
  recordTokens: (prompt: number, completion: number, modelId?: string, modelName?: string, cacheRead?: number) => void;
  resetTokenStats: () => void;
}


// DeepSeek list prices per 1M tokens (USD). Peak/off-peak is determined from
// the API's UTC schedule; Chinese public holidays are not modeled.
function deepSeekRate(modelId: string, cacheRead: number, prompt: number, completion: number) {
  const id = String(modelId || '').toLowerCase();
  let cacheHit = 0;
  let cacheMiss = 0;
  let output = 0;
  if (id.includes('deepseek-flash')) {
    cacheHit = 0.006;
    cacheMiss = 0.30;
    output = 1.20;
  } else if (id.includes('deepseek-v4-pro')) {
    cacheHit = 0.044;
    cacheMiss = 1.32;
    output = 3.96;
  } else {
    return null;
  }
  const now = new Date();
  const day = now.getUTCDay();
  const hour = now.getUTCHours();
  const peak = day !== 0 && day !== 6 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
  const multiplier = peak ? 1 : 0.5;
  const uncached = Math.max(0, prompt - cacheRead);
  return ((uncached * cacheMiss + Math.max(0, cacheRead) * cacheHit + completion * output) / 1_000_000) * multiplier;
}
export function formatContextWindow(tokens?: number | string): string {
  if (typeof tokens === 'string') {
    const trimmed = tokens.trim();
    if (!trimmed) return '';
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && numeric > 0) {
      return formatContextWindow(numeric);
    }
    return trimmed;
  }
  if (!tokens || !Number.isFinite(tokens) || tokens <= 0) return '';
  // Exact binary multiples (e.g., 1048576 -> 1M, 2097152 -> 2M, 131072 -> 128K, 32768 -> 32K)
  if (tokens >= 1_000_000) {
    if (tokens % 1_048_576 === 0) return `${tokens / 1_048_576}M`;
    if (Math.abs(tokens - 1_047_576) <= 2048) return '1M';
    const value = tokens / 1_000_000;
    const rounded = Number(value.toFixed(1));
    return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}M`;
  }
  if (tokens >= 1024 && tokens % 1024 === 0 && [4, 8, 16, 32, 64, 128, 256, 512].includes(tokens / 1024)) {
    return `${tokens / 1024}K`;
  }
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`;
  return String(Math.round(tokens));
}

const defaultModels: ModelConfig[] = [];

// Cortex built-in tools are always available; the prototype's fake skill/RAG
// entries are removed and no longer persisted.
const defaultSkills: SkillConfig[] = [];

const defaultRag: RagCollection[] = [];

const DEMO_SKILL_IDS = new Set(['skill-bash', 'skill-web', 'skill-ast', 'skill-figma']);
const DEMO_RAG_IDS = new Set(['rag-1', 'rag-2']);

const BRIDGE_BASE = 'http://127.0.0.1:8765';

// Accept either a relative path or an already-absolute URL, but never emit two
// origins. TypeScript cannot catch a double-prefixed URL, so normalize here.
function bridgeUrl(path: string): string {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(path) ? path : `${BRIDGE_BASE}${path}`;
}

async function bridgeRequest(path: string, init?: RequestInit) {
  const res = await coreFetch(bridgeUrl(path), { cache: 'no-store', ...(init || {}) });
  if (!res.ok) {
    let detail = '';
    try {
      detail = (await res.json()).error || '';
    } catch {}
    throw new Error(detail || `请求失败 (${res.status})`);
  }
  return res.json();
}

// Profile-scoped reads are guarded by both the profile captured at launch and a
// per-domain request id. A quick A -> B -> A switch therefore cannot let an
// older response overwrite a newer refresh.
let modelsRequestId = 0;
let skillsRequestId = 0;
let ragRequestId = 0;
// Bumped on every selected-profile change (including A -> B -> A) so an old
// mutation's failure/refresh cannot mutate the reselected profile.
let profileEpoch = 0;

function selectedProfileId(): string {
  return useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID;
}

// `/api/...` path with the profile scope attached. It stays relative; callers
// pass it through `bridgeUrl` (direct fetch) or `bridgeRequest`.
function profilePath(path: string, profileId: string): string {
  return withProfileParam(path, profileId);
}

function isProfileCurrent(profileId: string): boolean {
  return selectedProfileId() === profileId;
}

function isSelectionCurrent(profileId: string, epoch: number): boolean {
  return profileEpoch === epoch && isProfileCurrent(profileId);
}

export const useSettingsStore = create<SettingsStore>()(
  persist(
    (set, get) => ({
      liquidGlass: true,
      soundFeedback: true,
      globalHotkey: false,
      theme: 'light',
      approvalMode: 'full',
      cavemanMode: false,
      setCavemanMode: (val) => set({ cavemanMode: val }),
      projectMemoryEnabled: false,
      setProjectMemoryEnabled: (val) => set({ projectMemoryEnabled: val }),
      autoThinking: true,
      setAutoThinking: (val) => set({ autoThinking: val }),
      reasoningLevel: 1,
      thinkingSchemaVersion: 2,
      setReasoningLevel: (level) => set({ reasoningLevel: Math.max(0, Math.min(6, level)) }),
      setLiquidGlass: (val) => set({ liquidGlass: val }),
      setSoundFeedback: (val) => set({ soundFeedback: val }),
      setGlobalHotkey: (val) => set({ globalHotkey: val }),
      setTheme: (theme) => set({ theme }),
      setApprovalMode: (mode) => set({ approvalMode: mode }),

      coreBridge: {
        mode: 'live', // Calibrated to live backend core by default
        serverUrl: 'ws://127.0.0.1:8765/agent',
        isConnected: false,
        autoReconnect: true,
      },
      setCoreBridgeConnected: (connected, latencyMs) =>
        set((s) => ({ coreBridge: { ...s.coreBridge, isConnected: connected, latencyMs } })),

      models: defaultModels,
      modelsByProfile: {},
      hiddenModelIds: [],
      hiddenModelIdsByProfile: {},
      restoreHiddenModels: () =>
        set((s) => {
          const profileId = selectedProfileId();
          return {
            hiddenModelIds: [],
            hiddenModelIdsByProfile: {
              ...s.hiddenModelIdsByProfile,
              [profileId]: [],
            },
          };
        }),
      addModel: (model) =>
        set((s) => ({
          models: [...s.models, { ...model, id: `model-${Date.now()}` }],
        })),
      updateModel: (id, updates) =>
        set((s) => ({
          models: s.models.map((m) => (m.id === id ? { ...m, ...updates } : m)),
        })),
      deleteModel: async (id) => {
        const profileId = selectedProfileId();
        const epoch = profileEpoch;
        const model = get().models.find((m) => m.id === id);
        // The list is cleared synchronously on a profile switch, so a stale row
        // action from the previous profile has no model here and must not hide
        // an id in the newly selected profile.
        if (!model) return;
        try {
          await coreFetch(bridgeUrl(profilePath('/api/models/delete', profileId)), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: model.provider, modelId: model.modelId || model.id }),
          });
        } catch {}
        // A -> B -> A must not let this old delete finish into the reselected
        // profile's model list or hidden ids.
        if (!isSelectionCurrent(profileId, epoch)) return;
        set((s) => {
          const models = s.models.filter((m) => m.id !== id);
          return {
            hiddenModelIds: Array.from(new Set([...s.hiddenModelIds, id])),
            hiddenModelIdsByProfile: {
              ...s.hiddenModelIdsByProfile,
              [profileId]: Array.from(
                new Set([...(s.hiddenModelIdsByProfile[profileId] || []), id])
              ),
            },
            models,
            modelsByProfile: { ...s.modelsByProfile, [profileId]: models },
          };
        });
        await get().fetchModelStatus();
      },
      setDefaultModel: (id) =>
        set((s) => ({
          models: s.models.map((m) => ({ ...m, isDefault: m.id === id })),
        })),
      toggleModel: (id) =>
        set((s) => ({
          models: s.models.map((m) =>
            m.id === id ? { ...m, enabled: !m.enabled } : m
          ),
        })),
      fetchModelStatus: async () => {
        const profileId = selectedProfileId();
        const requestId = ++modelsRequestId;
        try {
          // Use the full catalog: /api/models/custom only reads models.json and
          // returns an empty list while a provider is configured but its model
          // array has not been populated yet (common right after saving a key).
          const modelsRes = await coreFetch(bridgeUrl(profilePath('/api/models', profileId))).catch(
            () => null
          );
          let engineModels: any[] = [];
          if (modelsRes && modelsRes.ok) {
            const data = await modelsRes.json();
            engineModels = (data.models || []) as any[];
          }
          if (engineModels.length === 0) {
            // Do not wipe a working model list on a transient core/engine race.
            return;
          }
          if (requestId !== modelsRequestId || !isProfileCurrent(profileId)) {
            // A newer refresh (possibly after A -> B -> A) already owns state.
            return;
          }

          set((s) => {
            const hidden = new Set(s.hiddenModelIds || []);
            const updated: ModelConfig[] = [];

            // 1. Models dynamically returned by Cortex Core from engine snapshot
            if (engineModels.length > 0) {
              const realModels: ModelConfig[] = engineModels.map((pm: any) => ({
                id: pm.id,
                name: pm.name || pm.id,
                provider: pm.provider,
                modelId: pm.id,
                api: pm.api,
                contextWindow: formatContextWindow(pm.contextWindow),
                contextWindowTokens: Number(pm.contextWindow) || undefined,
                maxTokens: Number(pm.maxTokens) || undefined,
                description: `${pm.provider?.toUpperCase()} 推理端点`,
                isDefault: false,
                enabled: true,
                isConfigured: true,
                reasoning: Boolean(pm.reasoning),
                thinkingLevels: Array.isArray(pm.thinkingLevels) ? pm.thinkingLevels : undefined,
                baseUrl: pm.baseUrl,
                hasApiKey: Boolean(pm.hasApiKey),
                category: pm.reasoning ? 'multimodal' : 'cloud',
              }));
              updated.push(...realModels);
            }

            // Filter out hidden (user explicitly deleted)
            const filtered = updated.filter((m) => !hidden.has(m.id));

            if (filtered.length === 0) {
              return {
                models: [],
                modelsByProfile: { ...s.modelsByProfile, [profileId]: [] },
              };
            }

            // Maintain existing default if still valid, otherwise default to first
            const defaultModelId = s.models.find((m) => m.isDefault)?.id;
            const hasValidDefault = filtered.some((m) => m.id === defaultModelId);

            const finalModels = filtered.map((m) => ({
              ...m,
              isDefault: hasValidDefault ? m.id === defaultModelId : m.id === filtered[0].id,
            }));

            return {
              models: finalModels,
              modelsByProfile: { ...s.modelsByProfile, [profileId]: finalModels },
            };
          });
        } catch {}
      },
      saveProviderKey: async (provider: string, apiKey: string) => {
        const profileId = selectedProfileId();
        const epoch = profileEpoch;
        try {
          const res = await coreFetch(bridgeUrl(profilePath('/api/models/save-key', profileId)), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider, apiKey }),
          });
          if (!res.ok) return false;
          // Refresh model readiness only while the same selection generation is
          // still active (A -> B -> A must not refresh the reselected profile).
          if (isSelectionCurrent(profileId, epoch)) {
            void useSettingsStore.getState().fetchModelStatus();
          }
          return true;
        } catch {
          return false;
        }
      },
      probeModelData: async (params: {
        modelId: string;
        provider?: string;
        api?: string;
        baseUrl?: string;
        apiKey?: string;
        useSavedKey?: boolean;
      }) => {
        const profileId = selectedProfileId();
        try {
          const res = await coreFetch(bridgeUrl(profilePath('/api/models/probe', profileId)), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(params),
          });
          if (!res.ok) return null;
          const data = await res.json();
          return data.model || null;
        } catch {
          return null;
        }
      },
      saveCustomModel: async (
        model: Omit<Partial<ModelConfig>, 'contextWindow'> & {
          contextWindow?: string | number;
          autoDetect?: boolean;
        }
      ) => {
        const profileId = selectedProfileId();
        const epoch = profileEpoch;
        try {
          const res = await coreFetch(bridgeUrl(profilePath('/api/models/save-custom', profileId)), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(model),
          });
          if (!res.ok) return false;
          if (!isSelectionCurrent(profileId, epoch)) return true;
          if (model.id) {
            useSettingsStore.setState((s) => ({
              hiddenModelIds: s.hiddenModelIds.filter((hiddenId) => hiddenId !== model.id),
              hiddenModelIdsByProfile: {
                ...s.hiddenModelIdsByProfile,
                [profileId]: (s.hiddenModelIdsByProfile[profileId] || []).filter(
                  (hiddenId) => hiddenId !== model.id
                ),
              },
            }));
          }
          await useSettingsStore.getState().fetchModelStatus();
          return true;
        } catch {
          return false;
        }
      },

      skills: defaultSkills,
      fetchSkills: async () => {
        const profileId = selectedProfileId();
        const requestId = ++skillsRequestId;
        try {
          const data = await bridgeRequest(profilePath('/api/skills', profileId));
          if (requestId !== skillsRequestId || !isProfileCurrent(profileId)) return;
          set({
            skills: (data.skills || []).map((skill: any) => ({
              id: skill.id,
              name: skill.name,
              description: skill.description || '',
              icon: skill.icon || 'extension',
              enabled: Boolean(skill.enabled),
              category: skill.category || 'system',
              path: skill.path,
              scope: skill.scope,
            })),
          });
        } catch {}
      },
      toggleSkill: async (id) => {
        const profileId = selectedProfileId();
        const epoch = profileEpoch;
        const skill = get().skills.find((item) => item.id === id);
        if (!skill) return;
        const next = !skill.enabled;
        set((s) => ({
          skills: s.skills.map((item) =>
            item.id === id ? { ...item, enabled: next } : item
          ),
        }));
        try {
          await bridgeRequest(profilePath('/api/skills/toggle', profileId), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id, enabled: next }),
          });
        } catch {
          // Do not roll back against a profile the user has already left, even
          // if the same profile id was selected again in the meantime.
          if (!isSelectionCurrent(profileId, epoch)) return;
          set((s) => ({
            skills: s.skills.map((item) =>
              item.id === id ? { ...item, enabled: !next } : item
            ),
          }));
        }
      },

      ragCollections: defaultRag,
      fetchRagCollections: async () => {
        const profileId = selectedProfileId();
        const requestId = ++ragRequestId;
        try {
          const data = await bridgeRequest(profilePath('/api/rag/collections', profileId));
          if (requestId !== ragRequestId || !isProfileCurrent(profileId)) return;
          set({ ragCollections: data.collections || [] });
        } catch {}
      },
      deleteRagCollection: async (id) => {
        const profileId = selectedProfileId();
        const epoch = profileEpoch;
        const previous = get().ragCollections;
        const target = previous.find((collection) => collection.id === id);
        // Remove immediately so the card disappears even if the refresh is slow.
        set({ ragCollections: previous.filter((collection) => collection.id !== id) });
        try {
          const query = target?.name ? `?name=${encodeURIComponent(target.name)}` : '';
          await bridgeRequest(
            profilePath(`/api/rag/collections/${encodeURIComponent(id)}${query}`, profileId),
            { method: 'DELETE' }
          );
          if (!isSelectionCurrent(profileId, epoch)) return;
          await get().fetchRagCollections();
        } catch (error) {
          if (!isSelectionCurrent(profileId, epoch)) return;
          // If the server already removed it, refresh instead of restoring a ghost.
          await get().fetchRagCollections();
          if (!isSelectionCurrent(profileId, epoch)) return;
          const stillThere = get().ragCollections.some((collection) => collection.id === id);
          if (!stillThere) return;
          set({ ragCollections: previous });
          throw error;
        }
      },
      toggleRagCollection: async (id, enabled) => {
        const profileId = selectedProfileId();
        const epoch = profileEpoch;
        await bridgeRequest(profilePath(`/api/rag/collections/${encodeURIComponent(id)}`, profileId), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled }),
        });
        if (!isSelectionCurrent(profileId, epoch)) return;
        await get().fetchRagCollections();
      },
      uploadRagDocument: async (id, name, content) => {
        const profileId = selectedProfileId();
        const epoch = profileEpoch;
        await bridgeRequest(
          profilePath(`/api/rag/collections/${encodeURIComponent(id)}/documents`, profileId),
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name, content }),
          }
        );
        if (!isSelectionCurrent(profileId, epoch)) return;
        await get().fetchRagCollections();
      },

      tokenStats: {
        promptTokens: 0,
        completionTokens: 0,
        totalCostEstimate: 0,
        totalRequests: 0,
        costVersion: 2,
        byModel: {},
      },
      recordTokens: (prompt, completion, modelId, modelName, cacheRead = 0) =>
        set((s) => {
          const key = modelId || 'unknown';
          const prev = s.tokenStats.byModel[key] || {
            promptTokens: 0,
            completionTokens: 0,
            requests: 0,
            costEstimate: 0,
          };
          const estimated = deepSeekRate(modelId || '', cacheRead, prompt, completion);
          const cost = estimated ?? 0;
          return {
            tokenStats: {
              promptTokens: s.tokenStats.promptTokens + prompt,
              completionTokens: s.tokenStats.completionTokens + completion,
              totalCostEstimate: s.tokenStats.totalCostEstimate + cost,
              costVersion: 2,
              totalRequests: s.tokenStats.totalRequests + 1,
              byModel: {
                ...s.tokenStats.byModel,
                [key]: {
                  promptTokens: prev.promptTokens + prompt,
                  completionTokens: prev.completionTokens + completion,
                  requests: prev.requests + 1,
                  costEstimate: prev.costEstimate + cost,
                  name: prev.name || modelName,
                },
              },
            },
          };
        }),
      resetTokenStats: () =>
        set({
          tokenStats: {
            promptTokens: 0,
            completionTokens: 0,
            totalCostEstimate: 0,
            totalRequests: 0,
            byModel: {},
          },
        }),
    }),
    {
      name: 'cortex-settings-storage',
      version: 3,
      // Skills and RAG are backend state and stay out of localStorage. Models
      // and hidden ids are persisted only under the currently selected profile
      // key; the top-level live fields are never hydrated directly.
      partialize: (state) => {
        const copy = { ...state } as Record<string, unknown>;
        const profileId = selectedProfileId();
        copy.modelsByProfile = {
          ...state.modelsByProfile,
          [profileId]: state.models,
        };
        copy.hiddenModelIdsByProfile = {
          ...state.hiddenModelIdsByProfile,
          [profileId]: state.hiddenModelIds,
        };
        delete copy.models;
        delete copy.hiddenModelIds;
        delete copy.skills;
        delete copy.ragCollections;
        return copy;
      },
      migrate: (persisted, version) => {
        const p = (persisted || {}) as Partial<SettingsStore>;
        if (version < 2) {
          // v2 removes the prototype's fake skills/RAG lists and resets the
          // token counters that were inflated by the hardcoded 640-token done event.
          p.skills = [];
          p.ragCollections = [];
          p.tokenStats = {
            promptTokens: 0,
            completionTokens: 0,
            totalCostEstimate: 0,
            totalRequests: 0,
            byModel: {},
          };
        }
        if (version < 3) {
          // v3 moves the cached model list and local model hiding to
          // profile-keyed maps. Both legacy single lists are kept for the
          // default profile for compatibility.
          const legacyHidden = Array.isArray(p.hiddenModelIds)
            ? p.hiddenModelIds
            : [];
          const hiddenByProfile: Record<string, string[]> = {
            ...(p.hiddenModelIdsByProfile || {}),
          };
          if (legacyHidden.length > 0 && !hiddenByProfile[DEFAULT_PROFILE_ID]) {
            hiddenByProfile[DEFAULT_PROFILE_ID] = legacyHidden;
          }
          p.hiddenModelIdsByProfile = hiddenByProfile;

          const legacyModels = Array.isArray(p.models) ? p.models : [];
          const modelsByProfile: Record<string, ModelConfig[]> = {
            ...(p.modelsByProfile || {}),
          };
          if (legacyModels.length > 0 && !modelsByProfile[DEFAULT_PROFILE_ID]) {
            modelsByProfile[DEFAULT_PROFILE_ID] = legacyModels;
          }
          p.modelsByProfile = modelsByProfile;
          delete p.models;
          delete p.hiddenModelIds;
        }
        return p;
      },
      merge: (persisted, current) => {
        const p = (persisted || {}) as Partial<SettingsStore>;
        if (p.tokenStats && !p.tokenStats.byModel) {
          p.tokenStats = { ...p.tokenStats, byModel: {} };
        }
        // Old 4/5-level UIs stored an index that now maps to DeepSeek's max
        // effort. Migrate once to the provider default (high) so updates do
        // not silently start every turn in the slowest thinking mode.
        if (p.thinkingSchemaVersion !== 2) {
          p.thinkingSchemaVersion = 2;
          if (typeof p.reasoningLevel === 'number' && p.reasoningLevel > 1) {
            p.reasoningLevel = 1;
          }
        }
        if (p.tokenStats && p.tokenStats.costVersion !== 2) {
          const byModel = Object.fromEntries(
            Object.entries(p.tokenStats.byModel || {}).map(([id, usage]) => [
              id,
              { ...usage, costEstimate: 0 },
            ])
          );
          p.tokenStats = {
            ...p.tokenStats,
            totalCostEstimate: 0,
            costVersion: 2,
            byModel,
          };
        }
        const hiddenModelIdsByProfile = p.hiddenModelIdsByProfile || {};
        const modelsByProfile = p.modelsByProfile || {};
        const selectedProfile = selectedProfileId();
        return {
          ...current,
          ...p,
          // Hydrate only the selected profile's cache; a fresh /api/models
          // response replaces it once the bridge answers.
          models: modelsByProfile[selectedProfile] || [],
          modelsByProfile,
          hiddenModelIds: hiddenModelIdsByProfile[selectedProfile] || [],
          hiddenModelIdsByProfile,
          skills: (p.skills || []).filter((skill) => !DEMO_SKILL_IDS.has(skill.id)),
          ragCollections: (p.ragCollections || []).filter(
            (collection) => !DEMO_RAG_IDS.has(collection.id)
          ),
        };
      },
      // App.tsx starts/probes the bridge first, then calls fetchModelStatus —
      // no extra hydration-time fetch here (each call spawns an engine process).
    }
  )
);

// A profile switch is a hard data boundary for profile-scoped state. Invalidate
// in-flight reads, swap in only the incoming profile's cached model/hidden
// state, clear fetched skills/RAG, and rehydrate models because the model
// picker is shared app UI. Skills and RAG refetch from SettingsModal when their
// tabs are visible.
let activeProfileId =
  useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID;
useProfileStore.subscribe((state) => {
  const nextProfileId = state.currentProfileId || DEFAULT_PROFILE_ID;
  if (nextProfileId === activeProfileId) return;
  const previousProfileId = activeProfileId;
  activeProfileId = nextProfileId;
  profileEpoch += 1;
  modelsRequestId += 1;
  skillsRequestId += 1;
  ragRequestId += 1;

  const settings = useSettingsStore.getState();
  // Keep the outgoing profile's model cache and hidden ids with that profile
  // and load the incoming profile's entries: nothing is erased and another
  // profile's list is never hydrated.
  const modelsByProfile = {
    ...settings.modelsByProfile,
    [previousProfileId]: settings.models,
  };
  const hiddenModelIdsByProfile = {
    ...settings.hiddenModelIdsByProfile,
    [previousProfileId]: settings.hiddenModelIds,
  };
  useSettingsStore.setState({
    models: modelsByProfile[nextProfileId] || [],
    modelsByProfile,
    hiddenModelIds: hiddenModelIdsByProfile[nextProfileId] || [],
    hiddenModelIdsByProfile,
    skills: [],
    ragCollections: [],
  });
  void useSettingsStore.getState().fetchModelStatus();
});
