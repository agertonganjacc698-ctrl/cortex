import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { ModelConfig, SkillConfig, RagCollection, TokenStats, PiAgentConfig, ApprovalMode } from '../types';

interface SettingsStore {
  // General
  liquidGlass: boolean;
  soundFeedback: boolean;
  globalHotkey: boolean;
  theme: 'light' | 'dark' | 'system';
  approvalMode: ApprovalMode;
  reasoningLevel: number;
  setReasoningLevel: (level: number) => void;
  setLiquidGlass: (val: boolean) => void;
  setSoundFeedback: (val: boolean) => void;
  setGlobalHotkey: (val: boolean) => void;
  setTheme: (theme: 'light' | 'dark' | 'system') => void;
  setApprovalMode: (mode: ApprovalMode) => void;

  // Backend Core
  piAgent: PiAgentConfig;
  setPiAgentMode: (mode: 'live' | 'mock') => void;
  setPiAgentUrl: (url: string) => void;
  setPiAgentConnected: (connected: boolean, latencyMs?: number) => void;
  setAutoReconnect: (auto: boolean) => void;

  // Models
  models: ModelConfig[];
  hiddenModelIds: string[];
  restoreHiddenModels: () => void;
  addModel: (model: Omit<ModelConfig, 'id'>) => void;
  updateModel: (id: string, updates: Partial<ModelConfig>) => void;
  deleteModel: (id: string) => void;
  setDefaultModel: (id: string) => void;
  toggleModel: (id: string) => void;
  fetchModelStatus: () => Promise<void>;
  saveProviderKey: (provider: string, apiKey: string) => Promise<boolean>;

  // Skills (backed by the local Cortex skills directories via the bridge)
  skills: SkillConfig[];
  fetchSkills: () => Promise<void>;
  toggleSkill: (id: string) => Promise<void>;

  // RAG (backed by the local index in ~/.cortex/rag.json)
  ragCollections: RagCollection[];
  fetchRagCollections: () => Promise<void>;
  addRagCollection: (name: string) => Promise<void>;
  deleteRagCollection: (id: string) => Promise<void>;
  toggleRagCollection: (id: string, enabled: boolean) => Promise<void>;
  uploadRagDocument: (id: string, name: string, content: string) => Promise<void>;

  // Token Stats
  tokenStats: TokenStats;
  recordTokens: (prompt: number, completion: number) => void;
}

export const PRESET_MODEL_TEMPLATES: ModelConfig[] = [
  {
    id: 'deepseek-chat',
    name: 'DeepSeek-V3',
    provider: 'deepseek',
    modelId: 'deepseek-chat',
    contextWindow: '64K',
    description: '强大的通用代码与自然语言推理核心',
    isDefault: true,
    enabled: true,
    isConfigured: false,
    category: 'cloud',
  },
  {
    id: 'deepseek-reasoner',
    name: 'DeepSeek-R1',
    provider: 'deepseek',
    modelId: 'deepseek-reasoner',
    contextWindow: '64K',
    description: '全性能深度思考与数学逻辑推理核心',
    isDefault: false,
    enabled: true,
    isConfigured: false,
    category: 'multimodal',
  },
  {
    id: 'claude-3-7-sonnet',
    name: 'Claude 3.7 Sonnet',
    provider: 'anthropic',
    modelId: 'claude-3-7-sonnet-20250219',
    contextWindow: '200K',
    description: '高级代码编写与逻辑深度推理核心 (Thinking Mode)',
    isDefault: false,
    enabled: true,
    isConfigured: false,
    category: 'cloud',
  },
  {
    id: 'gpt-4o',
    name: 'GPT-4o Omnimodal',
    provider: 'openai',
    modelId: 'gpt-4o',
    contextWindow: '128K',
    description: '超高速视觉与多模态复杂任务处理',
    isDefault: false,
    enabled: true,
    isConfigured: false,
    category: 'multimodal',
  },
];

// Initially empty: models come from the engine catalog (/api/models)
const defaultModels: ModelConfig[] = [];

// Cortex built-in tools are always available; the prototype's fake skill/RAG
// entries are removed and no longer persisted.
const defaultSkills: SkillConfig[] = [];

const defaultRag: RagCollection[] = [];

const DEMO_SKILL_IDS = new Set(['skill-bash', 'skill-web', 'skill-ast', 'skill-figma']);
const DEMO_RAG_IDS = new Set(['rag-1', 'rag-2']);

const BRIDGE_BASE = 'http://127.0.0.1:8765';

async function bridgeRequest(path: string, init?: RequestInit) {
  const res = await fetch(`${BRIDGE_BASE}${path}`, init);
  if (!res.ok) {
    let detail = '';
    try {
      detail = (await res.json()).error || '';
    } catch {}
    throw new Error(detail || `请求失败 (${res.status})`);
  }
  return res.json();
}

export const useSettingsStore = create<SettingsStore>()(
  persist(
    (set, get) => ({
      liquidGlass: true,
      soundFeedback: true,
      globalHotkey: false,
      theme: 'light',
      approvalMode: 'full',
      reasoningLevel: 0,
      setReasoningLevel: (level) => set({ reasoningLevel: Math.max(0, Math.min(4, level)) }),
      setLiquidGlass: (val) => set({ liquidGlass: val }),
      setSoundFeedback: (val) => set({ soundFeedback: val }),
      setGlobalHotkey: (val) => set({ globalHotkey: val }),
      setTheme: (theme) => set({ theme }),
      setApprovalMode: (mode) => set({ approvalMode: mode }),

      piAgent: {
        mode: 'live', // Calibrated to live backend core by default
        serverUrl: 'ws://127.0.0.1:8765/agent',
        isConnected: false,
        autoReconnect: true,
      },
      setPiAgentMode: (mode) =>
        set((s) => ({ piAgent: { ...s.piAgent, mode } })),
      setPiAgentUrl: (url) =>
        set((s) => ({ piAgent: { ...s.piAgent, serverUrl: url } })),
      setPiAgentConnected: (connected, latencyMs) =>
        set((s) => ({ piAgent: { ...s.piAgent, isConnected: connected, latencyMs } })),
      setAutoReconnect: (auto) =>
        set((s) => ({ piAgent: { ...s.piAgent, autoReconnect: auto } })),

      models: defaultModels,
      hiddenModelIds: [],
      restoreHiddenModels: () => set({ hiddenModelIds: [] }),
      addModel: (model) =>
        set((s) => ({
          models: [...s.models, { ...model, id: `model-${Date.now()}` }],
        })),
      updateModel: (id, updates) =>
        set((s) => ({
          models: s.models.map((m) => (m.id === id ? { ...m, ...updates } : m)),
        })),
      deleteModel: (id) =>
        set((s) => ({
          hiddenModelIds: Array.from(new Set([...s.hiddenModelIds, id])),
          models: s.models.filter((m) => m.id !== id),
        })),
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
        try {
          const [statusRes, modelsRes] = await Promise.all([
            fetch('http://127.0.0.1:8765/api/models/status').catch(() => null),
            fetch('http://127.0.0.1:8765/api/models').catch(() => null),
          ]);

          let configured: string[] = [];
          if (statusRes && statusRes.ok) {
            const data = await statusRes.json();
            configured = (data.configuredProviders || []) as string[];
          }

          let piModels: any[] = [];
          if (modelsRes && modelsRes.ok) {
            const data = await modelsRes.json();
            piModels = (data.models || []) as any[];
          }

          set((s) => {
            const hidden = new Set(s.hiddenModelIds || []);
            const updated: ModelConfig[] = [];

            // 1. Models returned by Cortex Core for configured providers
            if (piModels.length > 0) {
              const realModels: ModelConfig[] = piModels.map((pm: any) => ({
                id: pm.id,
                name: pm.name || pm.id,
                provider: pm.provider,
                modelId: pm.id,
                contextWindow: pm.contextWindow ? `${Math.round(pm.contextWindow / 1000)}K` : '128K',
                description: `${pm.provider?.toUpperCase()} 推理端点`,
                isDefault: false,
                enabled: true,
                isConfigured: true,
                category: pm.reasoning ? 'multimodal' : 'cloud',
              }));
              updated.push(...realModels);
            }

            // 2. Keep custom models manually added by user that are configured or local
            const realIds = new Set(updated.map((m) => m.id));
            const customModels = (s.models || []).filter(
              (m) =>
                !realIds.has(m.id) &&
                m.id.startsWith('model-') &&
                (configured.includes(m.provider) || Boolean(m.apiKey) || m.category === 'local')
            );
            updated.push(...customModels);

            // Filter out hidden (user explicitly deleted)
            const filtered = updated.filter((m) => !hidden.has(m.id));

            if (filtered.length === 0) {
              return { models: [] };
            }

            // Maintain existing default if still valid, otherwise default to first
            const defaultModelId = s.models.find((m) => m.isDefault)?.id;
            const hasValidDefault = filtered.some((m) => m.id === defaultModelId);

            const finalModels = filtered.map((m) => ({
              ...m,
              isDefault: hasValidDefault ? m.id === defaultModelId : m.id === filtered[0].id,
            }));

            return { models: finalModels };
          });
        } catch {}
      },
      saveProviderKey: async (provider: string, apiKey: string) => {
        try {
          const res = await fetch('http://127.0.0.1:8765/api/models/save-key', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider, apiKey }),
          });
          if (!res.ok) return false;
          // Refresh model readiness
          useSettingsStore.getState().fetchModelStatus();
          return true;
        } catch {
          return false;
        }
      },

      skills: defaultSkills,
      fetchSkills: async () => {
        try {
          const data = await bridgeRequest('/api/skills');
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
        const skill = get().skills.find((item) => item.id === id);
        if (!skill) return;
        const next = !skill.enabled;
        set((s) => ({
          skills: s.skills.map((item) =>
            item.id === id ? { ...item, enabled: next } : item
          ),
        }));
        try {
          await bridgeRequest('/api/skills/toggle', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id, enabled: next }),
          });
        } catch {
          set((s) => ({
            skills: s.skills.map((item) =>
              item.id === id ? { ...item, enabled: !next } : item
            ),
          }));
        }
      },

      ragCollections: defaultRag,
      fetchRagCollections: async () => {
        try {
          const data = await bridgeRequest('/api/rag/collections');
          set({ ragCollections: data.collections || [] });
        } catch {}
      },
      addRagCollection: async (name) => {
        await bridgeRequest('/api/rag/collections', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name }),
        });
        await get().fetchRagCollections();
      },
      deleteRagCollection: async (id) => {
        await bridgeRequest(`/api/rag/collections/${encodeURIComponent(id)}`, {
          method: 'DELETE',
        });
        await get().fetchRagCollections();
      },
      toggleRagCollection: async (id, enabled) => {
        await bridgeRequest(`/api/rag/collections/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled }),
        });
        await get().fetchRagCollections();
      },
      uploadRagDocument: async (id, name, content) => {
        await bridgeRequest(
          `/api/rag/collections/${encodeURIComponent(id)}/documents`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name, content }),
          }
        );
        await get().fetchRagCollections();
      },

      tokenStats: {
        promptTokens: 0,
        completionTokens: 0,
        totalCostEstimate: 0,
        totalRequests: 0,
      },
      recordTokens: (prompt, completion) =>
        set((s) => ({
          tokenStats: {
            promptTokens: s.tokenStats.promptTokens + prompt,
            completionTokens: s.tokenStats.completionTokens + completion,
            totalCostEstimate:
              s.tokenStats.totalCostEstimate +
              (prompt * 0.000003 + completion * 0.000015),
            totalRequests: s.tokenStats.totalRequests + 1,
          },
        })),
    }),
    {
      name: 'cortex-settings-storage',
      version: 2,
      // Skills/RAG are backend state now; keep them out of localStorage.
      partialize: (state) => {
        const copy = { ...state } as Record<string, unknown>;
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
          };
        }
        return p;
      },
      merge: (persisted, current) => {
        const p = (persisted || {}) as Partial<SettingsStore>;
        return {
          ...current,
          ...p,
          hiddenModelIds: p.hiddenModelIds || [],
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
