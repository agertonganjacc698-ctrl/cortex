import { openExternalLink } from '../../lib/chatLinks';
import { coreFetch } from '../../lib/coreAuth';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { useUIStore } from '../../store/useUIStore';
import { useSettingsStore, formatContextWindow } from '../../store/useSettingsStore';
import { useProfileStore } from '../../store/useProfileStore';
import { withProfileParam } from '../../lib/profiles';
import { ModelConfig } from '../../types';
import { ProfileSettingsPanel } from './ProfileSettingsPanel';
import { SkillEvolutionPanel } from './SkillEvolutionPanel';
import { BotManagementSettings } from './BotManagementSettings';
import { AgentConnectionSettings } from './CapabilitySettings';
import { SettingsSidebarNav, SettingsNavItem } from './SettingsSidebarNav';
import { UsageAnalyticsPanel } from './UsageAnalyticsPanel';
import { SelectMenu } from '../layout/SelectMenu';
import { WorkingDots } from '../chat/TurnStepsCard';

interface FetchedModelOption {
  id: string;
  name?: string;
  contextWindow?: number | null;
  maxTokens?: number | null;
  reasoning?: boolean;
  thinkingLevels?: string[];
  api?: string;
}

const WIRE_API_OPTIONS = [
  { value: 'openai-completions', label: 'OpenAI Chat Completions', short: 'OpenAI' },
  { value: 'openai-responses', label: 'OpenAI Responses', short: 'Responses' },
  { value: 'anthropic-messages', label: 'Anthropic Messages', short: 'Anthropic' },
  { value: 'google-generative-ai', label: 'Google Gemini', short: 'Gemini' },
] as const;

const PROVIDER_PRESETS: Array<{
  value: string;
  label: string;
  defaultBaseUrl: string;
  defaultApi: string;
}> = [
  { value: 'openai', label: 'OpenAI / 兼容接口', defaultBaseUrl: 'https://api.openai.com/v1', defaultApi: 'openai-completions' },
  { value: 'anthropic', label: 'Anthropic', defaultBaseUrl: 'https://api.anthropic.com', defaultApi: 'anthropic-messages' },
  { value: 'gemini', label: 'Google Gemini', defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta', defaultApi: 'google-generative-ai' },
  { value: 'deepseek', label: 'DeepSeek', defaultBaseUrl: 'https://api.deepseek.com/v1', defaultApi: 'openai-completions' },
  { value: 'ollama', label: 'Ollama (本地)', defaultBaseUrl: 'http://127.0.0.1:11434/v1', defaultApi: 'openai-completions' },
  { value: 'custom', label: '自定义中转 / 代理', defaultBaseUrl: '', defaultApi: 'openai-completions' },
];

const THINKING_LEVEL_LABELS: Record<string, string> = {
  off: '关闭',
  minimal: '极低',
  low: '轻度',
  medium: '中度',
  high: '深度',
  xhigh: 'Max',
  max: 'Ultra',
};

function wireApiShortLabel(api?: string, provider?: string): string {
  const found = WIRE_API_OPTIONS.find((item) => item.value === api);
  if (found) return found.short;
  const root = String(provider || '').toLowerCase().split('__')[0];
  if (root === 'anthropic') return 'Anthropic';
  if (root === 'gemini' || root === 'google') return 'Gemini';
  return 'OpenAI';
}

function settingsCoreHttpBase(): string {
  try {
    const raw = useSettingsStore.getState().coreBridge.serverUrl || 'ws://127.0.0.1:8765/agent';
    return raw
      .replace(/^wss:/i, 'https:')
      .replace(/^ws:/i, 'http:')
      .replace(/\/agent\/?$/i, '');
  } catch {
    return 'http://127.0.0.1:8765';
  }
}

interface ProfileScope {
  profileId: string;
  epoch: number;
}

interface RagTarget {
  collectionId: string;
  scope: ProfileScope;
}

export const SettingsModal: React.FC = () => {
  const { isSettingsOpen, setSettingsOpen, settingsActiveTab, setSettingsActiveTab, settingsProfileId, clearSettingsProfile } = useUIStore();
  const [editingProfileId, setEditingProfileId] = useState<string | null>(null);
  const [profileDrafts, setProfileDrafts] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!settingsProfileId) return;
    setEditingProfileId(settingsProfileId);
    clearSettingsProfile();
  }, [settingsProfileId, clearSettingsProfile]);

  useEffect(() => {
    if (!isSettingsOpen || settingsActiveTab !== 'tab-profile') {
      setEditingProfileId(null);
    }
  }, [isSettingsOpen, settingsActiveTab]);

  const {
    liquidGlass,
    setLiquidGlass,
    soundFeedback,
    setSoundFeedback,
    cavemanMode,
    setCavemanMode,
    projectMemoryEnabled,
    setProjectMemoryEnabled,
    autoThinking,
    setAutoThinking,
    globalHotkey,
    setGlobalHotkey,
    coreBridge,
    models,
    hiddenModelIds,
    restoreHiddenModels,
    deleteModel,
    toggleModel,
    setDefaultModel,
    fetchModelStatus,
    saveProviderKey,
    probeModelData,
    saveCustomModel,
    skills,
    fetchSkills,
    toggleSkill,
    ragCollections,
    fetchRagCollections,
    deleteRagCollection,
    toggleRagCollection,
    uploadRagDocument,
  } = useSettingsStore();

  const currentProfileId = useProfileStore((state) => state.currentProfileId);
  // Incremented on every profile switch (including A -> B -> A) so async UI
  // work launched for an older selection cannot write into the new selection.
  const profileEpochRef = useRef(0);
  // A batched A -> B -> A can leave `currentProfileId` identical between React
  // commits; this revision still forces the reset/rehydrate effects to run.
  const [profileRevision, setProfileRevision] = useState(0);
  const captureProfileScope = (): ProfileScope => ({
    profileId: useProfileStore.getState().currentProfileId,
    epoch: profileEpochRef.current,
  });
  const isProfileScopeCurrent = (scope: ProfileScope) =>
    profileEpochRef.current === scope.epoch &&
    useProfileStore.getState().currentProfileId === scope.profileId;

  const ragFileInputRef = useRef<HTMLInputElement>(null);
  const ragFolderInputRef = useRef<HTMLInputElement>(null);
  const ragAddFolderInputRef = useRef<HTMLInputElement>(null);
  const ragAddFolderScopeRef = useRef<ProfileScope | null>(null);
  const [ragUploadTarget, setRagUploadTarget] = useState<RagTarget | null>(null);
  const [ragFolderTarget, setRagFolderTarget] = useState<RagTarget | null>(null);
  const [ragDeleteConfirm, setRagDeleteConfirm] = useState<string | null>(null);
  const [ragNotice, setRagNotice] = useState<string | null>(null);
  const [skillNotice, setSkillNotice] = useState<string | null>(null);
  const [ragBusy, setRagBusy] = useState(false);
  const [skillDeleteConfirm, setSkillDeleteConfirm] = useState<string | null>(null);

  const [mcpServers, setMcpServers] = useState<
    Array<{ name: string; scope?: string; enabled?: boolean; url?: string; command?: string; source?: string }>
  >([]);
  const [mcpAgentDir, setMcpAgentDir] = useState('');
  const [mcpLoading, setMcpLoading] = useState(false);
  const [reaStatus, setReaStatus] = useState<{
    installed: boolean;
    version?: string | null;
    mcpConfigured?: boolean;
  } | null>(null);
  const [reaInstalling, setReaInstalling] = useState(false);
  const [reaInstallError, setReaInstallError] = useState<string | null>(null);

  // Bump the epoch synchronously on every profile switch so async callbacks
  // launched for the previous profile are invalid even on A -> B -> A.
  useEffect(() => {
    let previousProfileId = useProfileStore.getState().currentProfileId;
    return useProfileStore.subscribe((state) => {
      if (state.currentProfileId === previousProfileId) return;
      previousProfileId = state.currentProfileId;
      profileEpochRef.current += 1;
      setProfileRevision((revision) => revision + 1);
    });
  }, []);

  const loadMcpServers = async () => {
    const scope = captureProfileScope();
    setMcpLoading(true);
    try {
      const [res, reaRes] = await Promise.all([
        coreFetch(`${settingsCoreHttpBase()}${withProfileParam('/api/mcp', scope.profileId)}`, {
          cache: 'no-store',
        }),
        coreFetch(`${settingsCoreHttpBase()}/api/rea/status`).catch(() => null),
      ]);
      if (!isProfileScopeCurrent(scope)) return;
      if (res.ok) {
        const data = await res.json();
        if (!isProfileScopeCurrent(scope)) return;
        // REA is managed by Cortex and shown in its own native card, not as a
        // user-configured MCP server.
        setMcpServers((data.servers || []).filter((server: any) => server.name !== 'rea'));
        setMcpAgentDir(data.agentDir || '');
      }
      if (reaRes?.ok) {
        const reaData = await reaRes.json();
        if (isProfileScopeCurrent(scope)) setReaStatus(reaData);
      }
    } catch {
    } finally {
      if (isProfileScopeCurrent(scope)) setMcpLoading(false);
    }
  };

  useEffect(() => {
    if (!isSettingsOpen) return;
    if (settingsActiveTab === 'tab-skills') void fetchSkills();
    if (settingsActiveTab === 'tab-rag') void fetchRagCollections();
    if (settingsActiveTab === 'tab-mcp') void loadMcpServers();
    // The profile deps make an open tab rehydrate after every switch, including
    // a batched A -> B -> A that leaves the id unchanged.
  }, [isSettingsOpen, settingsActiveTab, currentProfileId, profileRevision, fetchSkills, fetchRagCollections]);

  const handleRagFilePick = (collectionId: string) => {
    // Capture at pick time: the file dialog can outlive a profile switch.
    setRagUploadTarget({ collectionId, scope: captureProfileScope() });
    ragFileInputRef.current?.click();
  };

  const handleRagFolderPick = (collectionId: string) => {
    setRagFolderTarget({ collectionId, scope: captureProfileScope() });
    ragFolderInputRef.current?.click();
  };

  const handleAddRagFolder = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const allFiles = Array.from(e.target.files || []);
    e.target.value = '';
    if (allFiles.length === 0) return;
    const textPattern = /\.(txt|md|markdown|json|jsonl|csv|tsv|yaml|yml|toml|xml|html|css|scss|less|js|jsx|ts|tsx|vue|svelte|py|rb|go|rs|java|kt|swift|c|h|cpp|hpp|cs|php|sh|zsh|sql|log|ini|conf)$/i;
    const files = allFiles
      .filter((file) => {
        const path = (file as any).webkitRelativePath || file.name;
        if (path.split('/').some((part: string) => ['node_modules', '.git', 'dist', 'build', '.next', 'Library'].includes(part))) return false;
        return textPattern.test(file.name) && file.size <= 1024 * 1024;
      })
      .slice(0, 300);
    if (files.length === 0) return;
    const rootName = ((files[0] as any).webkitRelativePath || files[0].name).split('/')[0] || `知识库-${Date.now()}`;
    // Scope was captured when the folder picker opened; the dialog can outlive
    // a profile switch.
    const scope = ragAddFolderScopeRef.current || captureProfileScope();
    ragAddFolderScopeRef.current = null;
    if (!isProfileScopeCurrent(scope)) return;
    setRagBusy(true);
    try {
      let collection = ragCollections.find(
        (item) => item.name.toLowerCase() === rootName.toLowerCase()
      );
      if (!collection) {
        const res = await coreFetch(
          withProfileParam(`${settingsCoreHttpBase()}/api/rag/collections`, scope.profileId),
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: rootName }),
          }
        );
        const data = await res.json();
        if (!isProfileScopeCurrent(scope)) return;
        collection = data.collection;
      }
      if (!collection?.id) return;
      const documents: Array<{ name: string; content: string }> = [];
      for (const file of files) {
        if (!isProfileScopeCurrent(scope)) return;
        documents.push({
          name: (file as any).webkitRelativePath || file.name,
          content: await file.text(),
        });
      }
      for (let i = 0; i < documents.length; i += 40) {
        if (!isProfileScopeCurrent(scope)) return;
        await coreFetch(
          withProfileParam(
            `${settingsCoreHttpBase()}/api/rag/collections/${encodeURIComponent(collection.id)}/documents/bulk`,
            scope.profileId
          ),
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ documents: documents.slice(i, i + 40) }),
          }
        );
      }
      if (!isProfileScopeCurrent(scope)) return;
      await fetchRagCollections();
    } finally {
      // The profile-change effect already cleared busy for a stale workflow.
      if (isProfileScopeCurrent(scope)) setRagBusy(false);
    }
  };

  const handleRagFolderFiles = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const allFiles = Array.from(e.target.files || []);
    const target = ragFolderTarget;
    e.target.value = '';
    if (!target || allFiles.length === 0) return;
    const collectionId = target.collectionId;
    const scope = target.scope;
    const textPattern = /\.(txt|md|markdown|json|jsonl|csv|tsv|yaml|yml|toml|xml|html|css|scss|less|js|jsx|ts|tsx|vue|svelte|py|rb|go|rs|java|kt|swift|c|h|cpp|hpp|cs|php|sh|zsh|sql|log|ini|conf)$/i;
    const files = allFiles
      .filter((file) => {
        const path = (file as any).webkitRelativePath || file.name;
        if (path.split('/').some((part: string) => ['node_modules', '.git', 'dist', 'build', '.next', 'Library'].includes(part))) return false;
        return textPattern.test(file.name) && file.size <= 1024 * 1024;
      })
      .slice(0, 300);
    if (files.length === 0 || !isProfileScopeCurrent(scope)) return;
    setRagBusy(true);
    setRagUploadTarget(target);
    try {
      const documents: Array<{ name: string; content: string }> = [];
      for (const file of files) {
        if (!isProfileScopeCurrent(scope)) return;
        documents.push({
          name: (file as any).webkitRelativePath || file.name,
          content: await file.text(),
        });
      }
      for (let i = 0; i < documents.length; i += 40) {
        if (!isProfileScopeCurrent(scope)) return;
        await coreFetch(
          withProfileParam(
            `${settingsCoreHttpBase()}/api/rag/collections/${encodeURIComponent(collectionId)}/documents/bulk`,
            scope.profileId
          ),
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ documents: documents.slice(i, i + 40) }),
          }
        );
      }
      if (!isProfileScopeCurrent(scope)) return;
      await fetchRagCollections();
    } finally {
      if (isProfileScopeCurrent(scope)) {
        setRagBusy(false);
        setRagUploadTarget(null);
      }
    }
  };

  const handleRagFiles = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    const target = ragUploadTarget;
    e.target.value = '';
    if (!target || files.length === 0) return;
    const collectionId = target.collectionId;
    const scope = target.scope;
    if (!isProfileScopeCurrent(scope)) return;
    setRagBusy(true);
    try {
      for (const file of files) {
        if (!isProfileScopeCurrent(scope)) return;
        if (file.size > 2 * 1024 * 1024) continue;
        const isText =
          file.type.startsWith('text/') ||
          file.type === 'application/json' ||
          /\.(txt|md|markdown|json|js|jsx|ts|tsx|css|html|yml|yaml|toml|ini|cfg|conf|py|rs|go|java|c|h|cpp|cs|rb|php|sh|bash|zsh|sql|csv|log)$/i.test(
            file.name
          );
        if (!isText) continue;
        const content = await file.text();
        if (!isProfileScopeCurrent(scope)) return;
        await uploadRagDocument(collectionId, file.name, content);
      }
    } catch (err) {
      console.warn('RAG upload failed:', err);
    } finally {
      if (isProfileScopeCurrent(scope)) {
        setRagBusy(false);
        setRagUploadTarget(null);
      }
    }
  };

  // Quick Key setup state
  const [keyInputModelId, setKeyInputModelId] = useState<string | null>(null);
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [isSavingKey, setIsSavingKey] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);

  // Add Model Modal state
  const [showAddModel, setShowAddModel] = useState(false);

  // Fulfill the footer's "ESC 退出" contract: close nested model editor first,
  // then close Settings itself on the next Escape.
  useEffect(() => {
    if (!isSettingsOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      if (showAddModel) {
        setShowAddModel(false);
      } else {
        setSettingsOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isSettingsOpen, showAddModel, setSettingsOpen]);
  const [newModelName, setNewModelName] = useState('');
  const [newModelProvider, setNewModelProvider] = useState<ModelConfig['provider']>('openai');
  const [newModelApi, setNewModelApi] = useState<string>('openai-completions');
  const [showProviderMenu, setShowProviderMenu] = useState(false);
  const providerMenuRef = useRef<HTMLDivElement>(null);
  const [newModelId, setNewModelId] = useState('');
  const [newModelBaseUrl, setNewModelBaseUrl] = useState('');
  const [newModelApiKey, setNewModelApiKey] = useState('');
  const [keyStatus, setKeyStatus] = useState<{ hasApiKey: boolean; hasSharedKey: boolean }>({ hasApiKey: false, hasSharedKey: false });
  const [keyStatusError, setKeyStatusError] = useState('');
  const [showApiKey, setShowApiKey] = useState(false);
  const [detectedContext, setDetectedContext] = useState<string | null>(null);
  const [detectedTokens, setDetectedTokens] = useState<number | null>(null);
  const [contextProbeSource, setContextProbeSource] = useState<string | null>(null);
  const [isProbing, setIsProbing] = useState(false);
  const [probeNonce, setProbeNonce] = useState(0);
  const lastAutoFetchKeyRef = useRef<string>('');
  const [editingModelId, setEditingModelId] = useState<string | null>(null);
  const [editingProvider, setEditingProvider] = useState<string | null>(null);
  const [fetchedModels, setFetchedModels] = useState<FetchedModelOption[]>([]);
  const [fetchedModelFilter, setFetchedModelFilter] = useState('');
  const [fetchingModels, setFetchingModels] = useState(false);
  const [fetchNote, setFetchNote] = useState<string | null>(null);
  const [newModelReasoning, setNewModelReasoning] = useState(false);
  const [marketQuery, setMarketQuery] = useState('');
  const [marketResults, setMarketResults] = useState<any[]>([]);
  const [installingSkillKey, setInstallingSkillKey] = useState<string | null>(null);
  const [modelSaveError, setModelSaveError] = useState<string | null>(null);
  const [testingModel, setTestingModel] = useState(false);
  const [modelTestResult, setModelTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [marketSearching, setMarketSearching] = useState(false);
  const [detectedThinkingLevels, setDetectedThinkingLevels] = useState<string[] | null>(null);

  useEffect(() => {
    const query = marketQuery.trim();
    if (!query) {
      setMarketResults([]);
      setMarketSearching(false);
      return;
    }
    const profileId = currentProfileId;
    const controller = new AbortController();
    setMarketSearching(true);
    const timer = setTimeout(async () => {
      try {
        const res = await coreFetch(
          withProfileParam(
            `${settingsCoreHttpBase()}/api/skills/market/search?q=${encodeURIComponent(query)}`,
            profileId
          ),
          { signal: controller.signal }
        );
        const data = await res.json();
        if (
          controller.signal.aborted ||
          useProfileStore.getState().currentProfileId !== profileId
        ) {
          return;
        }
        setMarketResults(data.skills || []);
      } catch (err: any) {
        if (
          err?.name !== 'AbortError' &&
          !controller.signal.aborted &&
          useProfileStore.getState().currentProfileId === profileId
        ) {
          setMarketResults([]);
        }
      } finally {
        if (
          !controller.signal.aborted &&
          useProfileStore.getState().currentProfileId === profileId
        ) {
          setMarketSearching(false);
        }
      }
    }, 280);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [marketQuery, currentProfileId, profileRevision]);

  useEffect(() => {
    setNewModelApiKey('');
    setKeyStatus({ hasApiKey: false, hasSharedKey: false });
    setKeyStatusError('');
    if (!showAddModel || !editingProvider) return;
    const scope = captureProfileScope();
    const controller = new AbortController();
    void coreFetch(withProfileParam(`${settingsCoreHttpBase()}/api/models/key?provider=${encodeURIComponent(editingProvider)}`, scope.profileId), { cache: 'no-store', signal: controller.signal })
      .then((response) => { if (!response.ok) throw new Error('无法读取密钥状态'); return response.json(); })
      .then((data) => { if (!controller.signal.aborted && isProfileScopeCurrent(scope)) setKeyStatus({ hasApiKey: Boolean(data.hasApiKey), hasSharedKey: Boolean(data.hasSharedKey) }); })
      .catch(() => { if (!controller.signal.aborted && isProfileScopeCurrent(scope)) setKeyStatusError('无法读取密钥状态'); });
    return () => controller.abort();
  }, [showAddModel, editingModelId, editingProvider, currentProfileId, profileRevision]);

  const providerOptions = PROVIDER_PRESETS;

  useEffect(() => {
    if (!showProviderMenu) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!providerMenuRef.current?.contains(event.target as Node)) {
        setShowProviderMenu(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [showProviderMenu]);

  const resetModelForm = () => {
    setEditingModelId(null);
    setEditingProvider(null);
    setNewModelName('');
    setNewModelId('');
    setNewModelBaseUrl('');
    setNewModelApiKey('');
    setShowApiKey(false);
    setNewModelProvider('openai');
    setNewModelApi('openai-completions');
    setShowProviderMenu(false);
    setDetectedContext(null);
    setDetectedTokens(null);
    setContextProbeSource(null);
    lastAutoFetchKeyRef.current = '';
    setFetchedModels([]);
    setFetchedModelFilter('');
    setFetchNote(null);
    setDetectedThinkingLevels(null);
    setModelTestResult(null);
    setModelSaveError(null);
    setNewModelReasoning(false);
  };

  // A profile switch is a data boundary: drop half-finished, profile-scoped
  // workflows plus credential/confirm UI before the next profile's rows render.
  useEffect(() => {
    resetModelForm();
    setShowAddModel(false);
    setKeyInputModelId(null);
    setApiKeyInput('');
    setIsSavingKey(false);
    setKeyError(null);
    setRagUploadTarget(null);
    setRagFolderTarget(null);
    ragAddFolderScopeRef.current = null;
    setRagDeleteConfirm(null);
    setRagNotice(null);
    setSkillNotice(null);
    setRagBusy(false);
    setSkillDeleteConfirm(null);
    setMarketResults([]);
    setMarketSearching(false);
    setInstallingSkillKey(null);
    setModelSaveError(null);
    setIsProbing(false);
    setTestingModel(false);
    setFetchingModels(false);
    // marketQuery intentionally survives so the search re-runs under the new
    // profile; results above are dropped immediately.
  }, [currentProfileId, profileRevision]);

  const handleFetchModels = async (silent = false) => {
    const scope = captureProfileScope();
    setFetchingModels(true);
    if (!silent) setFetchNote(null);
    setFetchedModelFilter('');
    try {
      const res = await coreFetch(
        withProfileParam(`${settingsCoreHttpBase()}/api/models/list`, scope.profileId),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: editingProvider || newModelProvider,
            api: newModelApi,
            baseUrl: newModelBaseUrl.trim() || undefined,
            apiKey: newModelApiKey.trim() || undefined,
            useSavedKey: !newModelApiKey.trim() && Boolean(editingProvider),
          }),
        }
      );
      const data = await res.json().catch(() => ({}));
      if (!isProfileScopeCurrent(scope)) return;
      if (!res.ok || data.error) {
        setFetchedModels([]);
        if (!silent) setFetchNote(data.error || `拉取失败 (HTTP ${res.status})`);
        return;
      }
      const list = Array.isArray(data.models) ? (data.models as FetchedModelOption[]) : [];
      setFetchedModels(list);
      if (data.baseUrl && !newModelBaseUrl.trim()) {
        setNewModelBaseUrl(String(data.baseUrl));
      }
      setFetchNote(list.length > 0 ? null : silent ? null : '未返回可用模型');
    } catch (err: any) {
      if (isProfileScopeCurrent(scope)) {
        setFetchedModels([]);
        if (!silent) setFetchNote(`无法连接本地核心服务：${err?.message || '请确认 Cortex Core 已启动'}`);
      }
    } finally {
      if (isProfileScopeCurrent(scope)) setFetchingModels(false);
    }
  };

  // Auto-fetch available models as soon as a valid Base URL (+ Key or Ollama/saved key) is present.
  useEffect(() => {
    if (!showAddModel) return;
    const trimmedUrl = newModelBaseUrl.trim();
    const trimmedKey = newModelApiKey.trim();
    const isOllama = newModelProvider === 'ollama' || /:11434(\/|$)/.test(trimmedUrl);
    if (!/^https?:\/\/[^/\s]+/i.test(trimmedUrl)) return;
    if (!isOllama && trimmedKey.length < 8 && !editingProvider) return;

    const fetchKey = `${editingProvider || newModelProvider}|${newModelApi}|${trimmedUrl}|${trimmedKey}`;
    if (lastAutoFetchKeyRef.current === fetchKey) return;

    const timer = setTimeout(() => {
      lastAutoFetchKeyRef.current = fetchKey;
      void handleFetchModels(true);
    }, 550);

    return () => clearTimeout(timer);
  }, [
    showAddModel,
    editingProvider,
    newModelProvider,
    newModelApi,
    newModelBaseUrl,
    newModelApiKey,
    currentProfileId,
    profileRevision,
  ]);

  // Automatically probe and match context window + reasoning capability + thinking levels
  // whenever Model ID, Base URL, API Key, provider, or wire protocol changes.
  useEffect(() => {
    if (!showAddModel) return;
    const trimmedId = newModelId.trim();
    const trimmedUrl = newModelBaseUrl.trim();
    const trimmedKey = newModelApiKey.trim();
    if (!trimmedId) {
      setDetectedContext(null);
      setDetectedTokens(null);
      setDetectedThinkingLevels(null);
      setNewModelReasoning(false);
      setContextProbeSource(null);
      setIsProbing(false);
      return;
    }

    const scope = captureProfileScope();
    let cancelled = false;
    const timer = setTimeout(async () => {
      if (cancelled || !isProfileScopeCurrent(scope)) return;
      setIsProbing(true);
      try {
        const result = await probeModelData({
          modelId: trimmedId,
          provider: editingProvider || newModelProvider,
          api: newModelApi,
          baseUrl: trimmedUrl || undefined,
          apiKey: trimmedKey || undefined,
          useSavedKey: !trimmedKey && Boolean(editingProvider),
        });
        if (cancelled || !isProfileScopeCurrent(scope)) return;
        if (result && result.contextWindow) {
          const formatted = formatContextWindow(result.contextWindow);
          setDetectedContext(formatted);
          setDetectedTokens(result.contextWindow);
          setContextProbeSource(result.source || null);
          if (!newModelName.trim() && result.name) {
            setNewModelName(result.name);
          }
          if (typeof result.reasoning === 'boolean') {
            setNewModelReasoning(result.reasoning);
          }
          if (Array.isArray(result.thinkingLevels) && result.thinkingLevels.length > 0) {
            setDetectedThinkingLevels(result.thinkingLevels);
          }
        }
      } catch {} finally {
        if (!cancelled && isProfileScopeCurrent(scope)) setIsProbing(false);
      }
    }, 320);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    showAddModel,
    editingProvider,
    newModelId,
    newModelProvider,
    newModelApi,
    newModelBaseUrl,
    newModelApiKey,
    probeNonce,
    currentProfileId,
    profileRevision,
  ]);

  const handleTestModelConnection = async () => {
    const modelId = newModelId.trim();
    const baseUrl = newModelBaseUrl.trim();
    const apiKey = newModelApiKey.trim();
    const isOllama = newModelProvider === 'ollama' || /:11434(\/|$)/.test(baseUrl);
    if (!modelId || !baseUrl) {
      setModelTestResult({ ok: false, message: '请先填写 Model ID 和 Base URL' });
      return;
    }
    if (!apiKey && !editingProvider && !isOllama) {
      setModelTestResult({ ok: false, message: '新模型需要填写 API Key 才能测试连接（Ollama 可留空）' });
      return;
    }
    const scope = captureProfileScope();
    setTestingModel(true);
    setModelTestResult(null);
    try {
      const res = await coreFetch(
        withProfileParam(`${settingsCoreHttpBase()}/api/models/test`, scope.profileId),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: editingProvider || newModelProvider,
            api: newModelApi,
            modelId,
            baseUrl,
            apiKey,
            useSavedKey: !apiKey && Boolean(editingProvider),
          }),
        }
      );
      const data = await res.json();
      if (!isProfileScopeCurrent(scope)) return;
      if (data.ok) {
        setModelTestResult({
          ok: true,
          message: `连接成功 · ${data.latencyMs}ms`,
        });
      } else {
        setModelTestResult({
          ok: false,
          message: `连接失败：${data.error || '未知错误'}${data.httpStatus ? ` (HTTP ${data.httpStatus})` : ''}`,
        });
      }
    } catch (error: any) {
      if (isProfileScopeCurrent(scope)) {
        setModelTestResult({ ok: false, message: `测试失败：${error?.message || '无法访问本地核心'}` });
      }
    } finally {
      if (isProfileScopeCurrent(scope)) setTestingModel(false);
    }
  };

  const handleCreateNewModel = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newModelId.trim()) return;

    const finalName = newModelName.trim() || newModelId.trim();
    const effectiveThinkingLevels =
      detectedThinkingLevels && detectedThinkingLevels.length > 0
        ? detectedThinkingLevels
        : undefined;

    const scope = captureProfileScope();
    setModelSaveError(null);
    const saved = await saveCustomModel({
      id: newModelId.trim(),
      name: finalName,
      provider: editingProvider || newModelProvider,
      api: newModelApi,
      isolated: !editingModelId,
      baseUrl: newModelBaseUrl.trim() || undefined,
      apiKey: newModelApiKey.trim() || undefined,
      contextWindow: detectedTokens || undefined,
      reasoning: detectedThinkingLevels ? newModelReasoning : undefined,
      thinkingLevels: effectiveThinkingLevels,
      autoDetect: true,
    });

    if (!isProfileScopeCurrent(scope)) return;
    if (!saved) {
      setModelSaveError('保存模型失败。请确认 Cortex Core 正在运行，并检查 Base URL / 协议 / API Key。');
      return;
    }

    resetModelForm();
    setShowAddModel(false);
  };

  const contentScrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isSettingsOpen) return;
    if (contentScrollRef.current) {
      contentScrollRef.current.scrollTop = 0;
    }
  }, [isSettingsOpen, settingsActiveTab, editingProfileId]);

  const navGroups: SettingsNavItem[][] = useMemo(
    () => [
      [
        { id: 'tab-general', icon: 'tune', label: '通用' },
        { id: 'tab-models', icon: 'psychology', label: '模型', badge: models.length > 0 ? String(models.length) : undefined },
        { id: 'tab-skills', icon: 'auto_fix_high', label: 'Skills' },
        { id: 'tab-rag', icon: 'source', label: '知识库' },
        { id: 'tab-mcp', icon: 'cable', label: 'MCP' },
      ],
      [
        { id: 'tab-profile', icon: 'badge', label: 'Agent' },
        { id: 'tab-bots', icon: 'smart_toy', label: 'Bot' },
        { id: 'tab-external-agents', icon: 'hub', label: '外部 Agent' },
        { id: 'tab-tokens', icon: 'data_usage', label: '用量' },
      ],
    ],
    [models.length]
  );
  const navItems = useMemo(() => navGroups.flat(), [navGroups]);

  return (
    <AnimatePresence>
      {isSettingsOpen && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center font-body select-none">
          {/* Overlay */}
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
            onClick={() => setSettingsOpen(false)}
            className="absolute inset-0 bg-slate-900/20 backdrop-blur-sm"
          />

          {/* Modal Container */}
          <motion.div
            initial={{ opacity: 0, scale: 0.97, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: 8 }}
            transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
            className="settings-modal-shell rounded-[28px] w-[min(1000px,94vw)] h-[min(680px,88vh)] flex overflow-hidden shadow-[0_28px_80px_rgba(15,23,42,0.18)] relative z-50 border border-white/80"
          >
            {/* Clean solid-frosted backdrop avoids nested WKWebView backdrop-filter blur passes */}
            <div aria-hidden="true" className="settings-modal-glass-bg pointer-events-none absolute inset-0" />

            <div className="relative z-10 flex w-full h-full min-h-0">
              {/* Left Sidebar Navigation (iOS Spring Sliding Pill & Elastic Scroll) */}
              <SettingsSidebarNav
                navGroups={navGroups}
                activeTab={settingsActiveTab}
                onSelectTab={setSettingsActiveTab}
              />

              {/* Right Dynamic Content Region */}
              <main className="flex-1 flex flex-col h-full min-w-0 bg-white/25 overflow-hidden">
                {/* Header Bar */}
                <div className="px-7 py-4 border-b border-white/60 flex items-center justify-between bg-white/35 shrink-0">
                  <h3 className="text-sm font-bold text-slate-800 tracking-tight">
                    {navItems.find((n) => n.id === settingsActiveTab)?.label || '设置'}
                  </h3>
                  <button
                    type="button"
                    aria-label="关闭设置"
                    onClick={() => setSettingsOpen(false)}
                    className="w-7 h-7 rounded-full bg-white/65 hover:bg-white text-slate-600 hover:text-slate-900 shadow-2xs border border-white flex items-center justify-center transition-colors cursor-pointer shrink-0 ios-spring-press"
                  >
                    <span className="material-symbols-outlined text-[16px]">close</span>
                  </button>
                </div>

                {/* Scrollable Tab Panels */}
                <div ref={contentScrollRef} className="flex-1 overflow-y-auto p-6 no-scrollbar overscroll-contain">
                  <div key={settingsActiveTab} className="space-y-5 cortex-reveal">
                    {settingsActiveTab === 'tab-profile' && (
                      <ProfileSettingsPanel
                        editingProfileId={settingsProfileId ?? editingProfileId}
                        setEditingProfileId={(id) => { setEditingProfileId(id); setSettingsActiveTab('tab-profile'); }}
                        drafts={profileDrafts}
                        setDrafts={setProfileDrafts}
                      />
                    )}
                    {settingsActiveTab === 'tab-external-agents' && <AgentConnectionSettings />}
                    {settingsActiveTab === 'tab-bots' && <BotManagementSettings />}
                    {/* 1. TAB: 通用 */}
                {settingsActiveTab === 'tab-general' && (
                  <div className="space-y-3.5">
                    <div className="liquid-glass rounded-2xl px-4 py-3.5 border border-white/90 shadow-2xs flex items-center justify-between gap-4">
                      <div className="flex items-center gap-2.5">
                        <span className="material-symbols-outlined text-blue-600 text-[20px]">neurology</span>
                        <span className="text-xs font-bold text-slate-800">Cortex 核心引擎</span>
                      </div>
                      <span
                        className={`text-[10px] px-2 py-0.5 rounded-full font-semibold shrink-0 ${
                          coreBridge.isConnected
                            ? 'bg-emerald-100 text-emerald-700'
                            : 'bg-amber-100 text-amber-700'
                        }`}
                      >
                        {coreBridge.isConnected ? '已连接' : '未连接'}
                      </span>
                    </div>

                    <div className="liquid-glass rounded-2xl p-4 space-y-3 border border-white/80">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-medium text-slate-800">液态视觉动效</span>
                        <div
                          onClick={() => setLiquidGlass(!liquidGlass)}
                          className={`liquid-toggle shrink-0 ${liquidGlass ? 'toggle-active' : 'toggle-inactive'}`}
                        >
                          <div className="liquid-toggle-knob" />
                        </div>
                      </div>

                      <div className="h-[1px] bg-white/60" />

                      <div className="flex items-center justify-between">
                        <span className="text-xs font-medium text-slate-800">生成提示音</span>
                        <div
                          onClick={() => setSoundFeedback(!soundFeedback)}
                          className={`liquid-toggle shrink-0 ${soundFeedback ? 'toggle-active' : 'toggle-inactive'}`}
                        >
                          <div className="liquid-toggle-knob" />
                        </div>
                      </div>

                      <div className="h-[1px] bg-white/60" />

                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-medium text-slate-800">快捷唤起</span>
                          <kbd className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-200/70">
                            ⌥ Space
                          </kbd>
                        </div>
                        <div
                          onClick={() => setGlobalHotkey(!globalHotkey)}
                          className={`liquid-toggle shrink-0 ${globalHotkey ? 'toggle-active' : 'toggle-inactive'}`}
                        >
                          <div className="liquid-toggle-knob" />
                        </div>
                      </div>
                    </div>

                    <div className="liquid-glass rounded-2xl p-4 space-y-3 border border-white/80">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-medium text-slate-800">自动思考强度</span>
                        <div
                          onClick={() => setAutoThinking(!autoThinking)}
                          className={`liquid-toggle shrink-0 ${autoThinking ? 'toggle-active' : 'toggle-inactive'}`}
                        >
                          <div className="liquid-toggle-knob" />
                        </div>
                      </div>

                      <div className="h-[1px] bg-white/60" />

                      <div className="flex items-center justify-between">
                        <span className="text-xs font-medium text-slate-800">Caveman 智能精简</span>
                        <div
                          onClick={() => setCavemanMode(!cavemanMode)}
                          className={`liquid-toggle shrink-0 ${cavemanMode ? 'toggle-active' : 'toggle-inactive'}`}
                        >
                          <div className="liquid-toggle-knob" />
                        </div>
                      </div>

                      <div className="h-[1px] bg-white/60" />

                      <div className="flex items-center justify-between">
                        <span className="text-xs font-medium text-slate-800">跨对话项目记忆</span>
                        <div
                          onClick={() => setProjectMemoryEnabled(!projectMemoryEnabled)}
                          className={`liquid-toggle shrink-0 ${projectMemoryEnabled ? 'toggle-active' : 'toggle-inactive'}`}
                        >
                          <div className="liquid-toggle-knob" />
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                {/* 2. TAB: 模型 */}
                {settingsActiveTab === 'tab-models' && (
                  <div className="space-y-3">
                    <div className="flex items-center justify-between">
                      {hiddenModelIds.length > 0 ? (
                        <button
                          onClick={() => {
                            restoreHiddenModels();
                            void fetchModelStatus();
                          }}
                          className="text-[11px] text-blue-600 hover:underline cursor-pointer"
                        >
                          已隐藏 {hiddenModelIds.length} 个模型 · 恢复
                        </button>
                      ) : <div />}
                      <button
                        onClick={() => { resetModelForm(); setShowAddModel(true); }}
                        className="px-3.5 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold shadow-2xs flex items-center gap-1.5 transition-all cursor-pointer ios-spring-press-subtle"
                      >
                        <span className="material-symbols-outlined text-[16px]">add</span>
                        <span>添加模型</span>
                      </button>
                    </div>

                    <div className="space-y-2.5">
                      {models.length === 0 ? (
                        <div className="liquid-glass rounded-2xl p-8 text-center border border-white/80 space-y-3">
                          <div className="w-10 h-10 rounded-2xl bg-slate-100 flex items-center justify-center mx-auto text-slate-400">
                            <span className="material-symbols-outlined text-[24px]">psychology</span>
                          </div>
                          <p className="text-xs text-slate-500">暂无已配置模型</p>
                          <button
                            onClick={() => { resetModelForm(); setShowAddModel(true); }}
                            className="px-3.5 py-1.5 rounded-xl bg-blue-600 text-white text-xs font-semibold shadow-2xs transition-all cursor-pointer"
                          >
                            添加模型
                          </button>
                        </div>
                      ) : (
                        models.map((model) => (
                        <div
                          key={model.id}
                          className="liquid-glass rounded-2xl p-3.5 flex flex-col gap-2.5 border border-white/80"
                        >
                          <div className="flex items-center justify-between gap-4">
                            <div className="flex items-center gap-3">
                              <div className={`w-9 h-9 rounded-xl border flex items-center justify-center shrink-0 ${
                                model.isConfigured
                                  ? 'bg-emerald-50 border-emerald-200 text-emerald-600'
                                  : 'bg-slate-50 border-slate-200 text-slate-400'
                              }`}>
                                <span className="material-symbols-outlined text-[18px]">
                                  {model.category === 'multimodal'
                                    ? 'smart_toy'
                                    : model.category === 'local'
                                    ? 'memory'
                                    : 'neurology'}
                                </span>
                              </div>
                              <div>
                                <div className="flex items-center gap-2">
                                  <h4 className="text-xs font-bold text-slate-800">
                                    {model.name}
                                  </h4>
                                  {model.isConfigured ? (
                                    model.isDefault ? (
                                      <span className="px-1.5 py-0.2 rounded text-[10px] font-semibold bg-blue-100 text-blue-700">
                                        默认
                                      </span>
                                    ) : (
                                      <button
                                        onClick={() => setDefaultModel(model.id)}
                                        className="text-[10px] text-slate-400 hover:text-blue-600 transition-colors cursor-pointer"
                                      >
                                        设为默认
                                      </button>
                                    )
                                  ) : (
                                    <span className="px-1.5 py-0.2 rounded text-[10px] font-medium bg-amber-50 text-amber-600 border border-amber-200">
                                      待配置 Key
                                    </span>
                                  )}
                                </div>
                                <div className="flex flex-wrap items-center gap-1.5 mt-0.5 text-[10px] text-slate-500">
                                  <span className="px-1.5 py-0.5 rounded bg-slate-100/90 text-slate-600 font-medium">
                                    {wireApiShortLabel(model.api, model.provider)}
                                  </span>
                                  <span className="font-mono text-slate-500">
                                    {formatContextWindow(model.contextWindowTokens || model.contextWindow) || '—'}
                                  </span>
                                  <span
                                    className={`px-1.5 py-0.5 rounded font-medium ${
                                      model.reasoning
                                        ? 'bg-indigo-50 text-indigo-600'
                                        : 'bg-slate-100 text-slate-400'
                                    }`}
                                  >
                                    {model.reasoning
                                      ? `思考 · ${(model.thinkingLevels?.length || 4)}档`
                                      : '标准模式'}
                                  </span>
                                </div>
                              </div>
                            </div>

                            <div className="flex items-center gap-2">
                              {!model.isConfigured && model.category !== 'local' && (
                                <button
                                  onClick={() => {
                                    setKeyInputModelId(keyInputModelId === model.id ? null : model.id);
                                    setApiKeyInput('');
                                  }}
                                  className="px-2.5 py-1 rounded-xl bg-blue-50 hover:bg-blue-100 text-blue-600 text-xs font-medium transition-colors cursor-pointer ios-spring-press-subtle"
                                >
                                  {keyInputModelId === model.id ? '取消' : '填入 Key'}
                                </button>
                              )}
                              <div
                                onClick={() => toggleModel(model.id)}
                                className={`liquid-toggle ${
                                  model.enabled ? 'toggle-active' : 'toggle-inactive'
                                }`}
                              >
                                <div className="liquid-toggle-knob" />
                              </div>
                              <button
                                onClick={() => {
                                  resetModelForm();
                                  const provRoot = (model.provider || 'openai').split('__')[0];
                                  setEditingModelId(model.id);
                                  setEditingProvider(model.provider);
                                  setNewModelName(model.name);
                                  setNewModelProvider(provRoot);
                                  setNewModelApi(
                                    model.api ||
                                      (provRoot === 'anthropic'
                                        ? 'anthropic-messages'
                                        : provRoot === 'gemini' || provRoot === 'google'
                                          ? 'google-generative-ai'
                                          : 'openai-completions')
                                  );
                                  setNewModelId(model.modelId || model.id);
                                  setNewModelBaseUrl(model.baseUrl || '');
                                  setNewModelApiKey('');
                                  setDetectedContext(
                                    formatContextWindow(model.contextWindowTokens || model.contextWindow) || null
                                  );
                                  setDetectedTokens(model.contextWindowTokens ?? null);
                                  setNewModelReasoning(Boolean(model.reasoning));
                                  setDetectedThinkingLevels(
                                    model.thinkingLevels && model.thinkingLevels.length > 0
                                      ? model.thinkingLevels
                                      : model.reasoning
                                        ? ['low', 'medium', 'high', 'max']
                                        : ['off']
                                  );
                                  setShowAddModel(true);
                                }}
                                className="w-7 h-7 rounded-lg hover:bg-blue-50 text-slate-400 hover:text-blue-600 flex items-center justify-center transition-colors cursor-pointer"
                                title="编辑模型"
                              >
                                <span className="material-symbols-outlined text-[15px]">edit</span>
                              </button>
                              <button
                                  onClick={() => deleteModel(model.id)}
                                  className="w-7 h-7 rounded-lg hover:bg-red-50 text-slate-400 hover:text-red-500 flex items-center justify-center transition-colors cursor-pointer"
                                  title="删除"
                                >
                                  <span className="material-symbols-outlined text-[15px]">
                                    delete
                                  </span>
                                </button>
                            </div>
                          </div>

                          {/* Quick API Key Input Drawer */}
                          {keyInputModelId === model.id && (
                            <div className="p-2.5 bg-white/70 rounded-xl border border-blue-200 animate-in fade-in zoom-in-95 duration-150 flex items-center gap-2">
                              <span className="material-symbols-outlined text-slate-400 text-[16px]">key</span>
                              <input
                                type="password"
                                autoFocus
                                value={apiKeyInput}
                                onChange={(e) => setApiKeyInput(e.target.value)}
                                placeholder="sk-..."
                                className="flex-1 bg-white border border-slate-200 rounded-lg px-2.5 py-1 text-xs text-slate-800 outline-none focus:border-blue-500 font-mono"
                              />
                              <button
                                disabled={!apiKeyInput.trim() || isSavingKey}
                                onClick={async () => {
                                  const scope = captureProfileScope();
                                  setIsSavingKey(true);
                                  const ok = await saveProviderKey(model.provider, apiKeyInput.trim());
                                  if (!isProfileScopeCurrent(scope)) return;
                                  setIsSavingKey(false);
                                  if (!ok) {
                                    setKeyError('保存失败：核心未连接');
                                    return;
                                  }
                                  setKeyError(null);
                                  setKeyInputModelId(null);
                                  setDefaultModel(model.id);
                                }}
                                className={`px-3 py-1 rounded-lg text-xs font-semibold text-white transition-all ${
                                  apiKeyInput.trim() && !isSavingKey
                                    ? 'bg-blue-600 hover:bg-blue-500 cursor-pointer'
                                    : 'bg-slate-300 cursor-not-allowed'
                                }`}
                              >
                                {isSavingKey ? '保存中...' : '绑定'}
                              </button>
                              {keyError && <p className="text-[10px] text-rose-500 px-2">{keyError}</p>}
                            </div>
                          )}
                        </div>
                      ))
                    )}
                    </div>
                  </div>
                )}

                {/* 3. TAB: Skills */}
                {settingsActiveTab === 'tab-skills' && (
                  <div className="space-y-3">
                    {skillNotice && (
                      <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-[11px] text-rose-700 flex items-center justify-between gap-2">
                        <span>{skillNotice}</span>
                        <button onClick={() => setSkillNotice(null)} className="text-rose-400 hover:text-rose-600">
                          <span className="material-symbols-outlined text-[14px]">close</span>
                        </button>
                      </div>
                    )}
                    <div className="liquid-glass rounded-2xl p-4 border border-white/80 space-y-2">
                      <div className="flex items-center gap-2">
                        <span className="material-symbols-outlined text-[18px] text-blue-500">travel_explore</span>
                        <h4 className="text-xs font-bold text-slate-800">发现并安装 Skills</h4>
                      </div>
                      <div className="flex gap-2">
                        <div className="relative flex-1">
                          <input
                            value={marketQuery}
                            onChange={(e) => setMarketQuery(e.target.value)}
                            placeholder="输入关键词，结果会实时更新，比如 react、testing、deploy..."
                            className="w-full bg-white/80 border border-slate-200 rounded-xl pl-3 pr-8 py-1.5 text-xs outline-none focus:ring-2 focus:ring-blue-500/30"
                          />
                          <span className="absolute right-2.5 inset-y-0 flex items-center justify-center pointer-events-none">
                            <span
                              className={`w-3.5 h-3.5 rounded-full border-2 border-blue-200 border-t-blue-600 transition-opacity duration-150 ${
                                marketSearching ? 'opacity-100 animate-spin' : 'opacity-0'
                              }`}
                            />
                          </span>
                        </div>
                      </div>
                      {!marketQuery.trim() && (
                        <p className="text-[10px] text-slate-400 px-1">
                          边输入边搜索 skills.sh；安装后立即出现在下方 Skills 库。
                        </p>
                      )}
                      {marketQuery.trim() && !marketSearching && marketResults.length === 0 && (
                        <p className="text-[10px] text-slate-400 px-1">没有找到匹配的 Skills。</p>
                      )}
                      {marketResults.length > 0 && (
                        <div className="max-h-52 overflow-y-auto no-scrollbar space-y-1.5 pt-1">
                          {marketResults.slice(0, 20).map((item) => (
                            <div key={item.id} className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl bg-white/70 border border-slate-100">
                              <div className="min-w-0">
                                <div className="text-[11px] font-semibold text-slate-800 truncate">{item.name || item.skillId}</div>
                                <div className="text-[9px] text-slate-400 truncate">{item.source} · {Number(item.installs || 0).toLocaleString()} installs</div>
                              </div>
                              <button
                                onClick={async () => {
                                  const key = String(item.id || `${item.source}:${item.skillId || item.name}`);
                                  const scope = captureProfileScope();
                                  setInstallingSkillKey(key);
                                  try {
                                    const res = await coreFetch(
                                      withProfileParam(`${settingsCoreHttpBase()}/api/skills/market/install`, scope.profileId),
                                      {
                                        method: 'POST',
                                        headers: { 'Content-Type': 'application/json' },
                                        body: JSON.stringify({ source: item.source, skillId: item.skillId || item.name }),
                                      }
                                    );
                                    const data = await res.json();
                                    if (!isProfileScopeCurrent(scope)) return;
                                    if (!res.ok || data.error) setSkillNotice(data.error || '安装失败');
                                    await fetchSkills();
                                  } finally {
                                    if (isProfileScopeCurrent(scope)) setInstallingSkillKey(null);
                                  }
                                }}
                                disabled={installingSkillKey !== null}
                                className="px-2.5 py-1 rounded-lg bg-blue-50 text-blue-600 text-[10px] font-semibold shrink-0 disabled:opacity-40 flex items-center gap-1"
                              >
                                {installingSkillKey === String(item.id || `${item.source}:${item.skillId || item.name}`) ? (
                                  <>
                                    <WorkingDots size="sm" />
                                    安装中
                                  </>
                                ) : '安装'}
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                    <div className="flex justify-end px-1">
                      <button
                        onClick={() => fetchSkills()}
                        className="px-3 py-1.5 rounded-lg bg-white/70 hover:bg-white text-xs text-blue-600 font-semibold border border-white shadow-2xs shrink-0 cursor-pointer"
                      >
                        刷新
                      </button>
                    </div>

                    {skills.length === 0 ? (
                      <div className="liquid-glass rounded-2xl p-8 border border-white/80 text-center space-y-2">
                        <div className="w-10 h-10 rounded-2xl bg-slate-100 flex items-center justify-center mx-auto text-slate-400">
                          <span className="material-symbols-outlined text-[24px]">extension</span>
                        </div>
                        <p className="text-xs text-slate-500">暂无 Skills</p>
                      </div>
                    ) : (
                      <div className="grid grid-cols-2 gap-3">
                        {skills.map((skill) => (
                          <div
                            key={skill.id}
                            className="liquid-glass rounded-2xl p-3.5 border border-white/70 flex items-center justify-between gap-3"
                          >
                            <div className="flex items-center gap-2.5 min-w-0">
                              <span className="material-symbols-outlined text-blue-600 text-[22px] shrink-0">
                                {skill.icon}
                              </span>
                              <div className="min-w-0">
                                <h4 className="text-xs font-bold text-slate-800 truncate">
                                  {skill.name}
                                </h4>
                                {skill.description && (
                                  <p className="text-[10px] text-slate-400 truncate mt-0.5">
                                    {skill.description}
                                  </p>
                                )}
                              </div>
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
                              {skillDeleteConfirm === skill.id ? (
                                <>
                                  <button
                                    onClick={async () => {
                                      const scope = captureProfileScope();
                                      setSkillDeleteConfirm(null);
                                      const res = await coreFetch(
                                        withProfileParam(`${settingsCoreHttpBase()}/api/skills/remove`, scope.profileId),
                                        {
                                          method: 'POST',
                                          headers: { 'Content-Type': 'application/json' },
                                          body: JSON.stringify({ id: skill.id }),
                                        }
                                      );
                                      if (!isProfileScopeCurrent(scope)) return;
                                      if (!res.ok) {
                                        const data = await res.json().catch(() => ({}));
                                        if (!isProfileScopeCurrent(scope)) return;
                                        setSkillNotice(data.error || '卸载失败');
                                      }
                                      await fetchSkills();
                                    }}
                                    className="px-2 py-1 rounded-lg bg-rose-600 text-white text-[10px] font-semibold"
                                  >
                                    确认卸载
                                  </button>
                                  <button
                                    onClick={() => setSkillDeleteConfirm(null)}
                                    className="px-2 py-1 rounded-lg bg-white text-slate-500 text-[10px] font-semibold border border-slate-200"
                                  >
                                    取消
                                  </button>
                                </>
                              ) : (
                                <>
                                  <button
                                    onClick={() => setSkillDeleteConfirm(skill.id)}
                                    className="w-7 h-7 rounded-lg hover:bg-rose-50 text-slate-400 hover:text-rose-500 flex items-center justify-center"
                                    title="卸载 Skill"
                                  >
                                    <span className="material-symbols-outlined text-[15px]">delete</span>
                                  </button>
                                  <div
                                    onClick={() => void toggleSkill(skill.id)}
                                    className={`liquid-toggle shrink-0 ${
                                      skill.enabled ? 'toggle-active' : 'toggle-inactive'
                                    }`}
                                  >
                                    <div className="liquid-toggle-knob" />
                                  </div>
                                </>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                    <SkillEvolutionPanel
                      coreHttpBase={settingsCoreHttpBase()}
                      profileId={currentProfileId}
                      onSkillsChanged={() => void fetchSkills()}
                    />
                  </div>
                )}

                {/* 4. TAB: 知识库 */}
                {settingsActiveTab === 'tab-rag' && (
                  <div className="space-y-3">
                    <input
                      type="file"
                      multiple
                      ref={ragFileInputRef}
                      onChange={handleRagFiles}
                      className="hidden"
                    />
                    <input
                      type="file"
                      multiple
                      ref={ragAddFolderInputRef}
                      onChange={handleAddRagFolder}
                      className="hidden"
                      {...({ webkitdirectory: '', directory: '' } as any)}
                    />
                    <input
                      type="file"
                      multiple
                      ref={ragFolderInputRef}
                      onChange={handleRagFolderFiles}
                      className="hidden"
                      {...({ webkitdirectory: '', directory: '' } as any)}
                    />
                    <div className="liquid-glass rounded-2xl p-4 border border-white/80">
                      <div className="flex justify-between items-center gap-3 mb-3">
                        <div>
                          <h4 className="text-xs font-bold text-slate-800">本地知识库</h4>
                          <p className="text-[10px] text-slate-400 mt-0.5">选择已有文件夹直接加入；不需要手动创建</p>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            onClick={() => fetchRagCollections()}
                            className="px-2.5 py-1 rounded-lg bg-white/70 hover:bg-white text-xs text-slate-600 font-semibold border border-white shadow-2xs cursor-pointer"
                          >
                            刷新
                          </button>
                          <button
                            onClick={() => {
                              ragAddFolderScopeRef.current = captureProfileScope();
                              ragAddFolderInputRef.current?.click();
                            }}
                            disabled={ragBusy}
                            className="px-2.5 py-1 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold shadow-2xs flex items-center gap-1 cursor-pointer disabled:opacity-40"
                          >
                            <span className="material-symbols-outlined text-[14px]">create_new_folder</span>
                            {ragBusy ? '导入中...' : '添加知识库'}
                          </button>
                        </div>
                      </div>

                      {ragNotice && (
                        <div className="mb-3 text-[11px] text-slate-600 bg-white/70 border border-slate-100 rounded-xl px-3 py-1.5 flex items-center justify-between">
                          <span>{ragNotice}</span>
                          <button onClick={() => setRagNotice(null)} className="text-slate-400 hover:text-slate-600">
                            <span className="material-symbols-outlined text-[14px]">close</span>
                          </button>
                        </div>
                      )}
                      {ragCollections.length === 0 ? (
                        <div className="py-10 flex flex-col items-center justify-center text-center">
                          <div className="w-12 h-12 rounded-2xl bg-white/70 border border-slate-200/60 flex items-center justify-center mb-2.5 shadow-2xs text-slate-400">
                            <span className="material-symbols-outlined text-[24px]">folder_off</span>
                          </div>
                          <p className="text-xs font-semibold text-slate-700 mb-0.5">暂无知识库</p>
                          <p className="text-[11px] text-slate-400 max-w-xs leading-relaxed">
                            选择已有文件夹即可直接加入，无需手动创建
                          </p>
                        </div>
                      ) : (
                        <div className="space-y-2">
                          {ragCollections.map((col) => (
                            <div
                              key={col.id}
                              className="p-3 bg-white/50 rounded-xl flex items-center justify-between gap-3 text-xs border border-white/60"
                            >
                              <div className="flex items-center gap-3 min-w-0">
                                <span className="material-symbols-outlined text-blue-500 text-[18px] shrink-0">
                                  folder_special
                                </span>
                                <div className="min-w-0">
                                  <span className="font-semibold text-slate-800 block truncate">
                                    {col.name}
                                  </span>
                                  <span className="text-[10px] text-slate-400 block">
                                    {col.fileCount} 份文件 · {col.vectorCount} 切片
                                    {col.lastUpdated
                                      ? ` · ${new Date(col.lastUpdated).toLocaleString()}`
                                      : ''}
                                  </span>
                                </div>
                              </div>
                              <div className="flex flex-wrap items-center justify-end gap-2 shrink-0">
                                <button
                                  onClick={() => handleRagFolderPick(col.id)}
                                  disabled={ragBusy}
                                  className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border border-white shadow-sm ${
                                    ragBusy
                                      ? 'bg-slate-100 text-slate-400'
                                      : 'bg-white/80 hover:bg-white text-slate-700'
                                  }`}
                                >
                                  {ragBusy && ragUploadTarget?.collectionId === col.id ? '导入中...' : '添加文件夹'}
                                </button>
                                <button
                                  onClick={() => handleRagFilePick(col.id)}
                                  disabled={ragBusy}
                                  className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border border-white shadow-sm ${
                                    ragBusy
                                      ? 'bg-slate-100 text-slate-400'
                                      : 'bg-white/80 hover:bg-white text-blue-600'
                                  }`}
                                >
                                  {ragBusy && ragUploadTarget?.collectionId === col.id ? '上传中...' : '上传文件'}
                                </button>
                                <div
                                  onClick={() =>
                                    void toggleRagCollection(col.id, col.enabled === false)
                                  }
                                  className={`liquid-toggle ${
                                    col.enabled === false ? 'toggle-inactive' : 'toggle-active'
                                  }`}
                                  title={col.enabled === false ? '已停用检索' : '参与检索'}
                                >
                                  <div className="liquid-toggle-knob" />
                                </div>
                                {ragDeleteConfirm === col.id ? (
                                  <>
                                    <button
                                      onClick={() => {
                                        const scope = captureProfileScope();
                                        setRagDeleteConfirm(null);
                                        void deleteRagCollection(col.id)
                                          .then(() => {
                                            if (!isProfileScopeCurrent(scope)) return;
                                            setRagNotice(`已删除知识库：${col.name}`);
                                          })
                                          .catch((error) => {
                                            if (!isProfileScopeCurrent(scope)) return;
                                            setRagNotice(`删除失败：${error?.message || '未知错误'}`);
                                          });
                                      }}
                                      className="px-2.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-[11px] font-semibold"
                                    >
                                      确认删除
                                    </button>
                                    <button
                                      onClick={() => setRagDeleteConfirm(null)}
                                      className="px-2.5 py-1 rounded-lg bg-white/70 text-slate-600 text-[11px] font-semibold border border-slate-200"
                                    >
                                      取消
                                    </button>
                                  </>
                                ) : (
                                  <button
                                    onClick={() => setRagDeleteConfirm(col.id)}
                                    className="px-2.5 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-600 text-[11px] font-semibold border border-rose-100 flex items-center gap-1 transition-colors"
                                    title="移除知识库"
                                  >
                                    <span className="material-symbols-outlined text-[14px]">delete</span>
                                    删除
                                  </button>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {/* 5. TAB: MCP */}
                {settingsActiveTab === 'tab-mcp' && (
                  <div className="space-y-3">
                    <div className="liquid-glass rounded-2xl p-4 border border-white/80">
                      <div className="flex justify-between items-center gap-3 mb-3">
                        <h4 className="text-xs font-bold text-slate-800">
                          MCP 服务
                        </h4>
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            onClick={() => void loadMcpServers()}
                            className="px-2.5 py-1 rounded-lg bg-white/70 hover:bg-white text-xs text-slate-600 font-semibold border border-white shadow-2xs cursor-pointer"
                          >
                            {mcpLoading ? '读取中...' : '刷新'}
                          </button>
                          <button
                            onClick={() => {
                              if (!mcpAgentDir) return;
                              void coreFetch(`${settingsCoreHttpBase()}/api/open-finder`, {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ path: mcpAgentDir }),
                              });
                            }}
                            disabled={!mcpAgentDir}
                            className="px-2.5 py-1 rounded-lg bg-white/70 hover:bg-white text-xs text-blue-600 font-semibold border border-white shadow-2xs disabled:opacity-40 cursor-pointer"
                          >
                            打开配置目录
                          </button>
                        </div>
                      </div>

                      {!reaStatus?.installed && (
                        <div className="mb-3 p-4 rounded-2xl bg-slate-50 border border-slate-200">
                          <div className="flex items-start justify-between gap-3">
                            <div>
                              <h5 className="text-xs font-bold text-slate-800">REA 逆向工程</h5>
                              <p className="text-[10px] text-slate-500 mt-0.5 leading-relaxed">
                                一键安装兼容 Node、REA 6.9.0、MCP 配置与 `/reverse-engineer` 命令。仅分析你拥有或获授权的软件。
                              </p>
                              {reaInstallError && (
                                <p className="text-[10px] text-rose-500 mt-1 break-all">{reaInstallError}</p>
                              )}
                            </div>
                            <button
                              disabled={reaInstalling}
                              onClick={async () => {
                                setReaInstalling(true);
                                setReaInstallError(null);
                                try {
                                  const res = await coreFetch(`${settingsCoreHttpBase()}/api/rea/install`, { method: 'POST' });
                                  const data = await res.json();
                                  if (!res.ok || data.error) setReaInstallError(data.error || '安装失败');
                                  else {
                                    const status = await coreFetch(`${settingsCoreHttpBase()}/api/rea/status`).then((r) => r.json());
                                    setReaStatus(status);
                                  }
                                } catch (err: any) {
                                  setReaInstallError(err?.message || '安装失败');
                                } finally {
                                  setReaInstalling(false);
                                }
                              }}
                              className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-[11px] font-semibold shrink-0 disabled:opacity-50"
                            >
                              {reaInstalling ? '安装中...' : '一键安装'}
                            </button>
                          </div>
                        </div>
                      )}

                      {reaStatus?.installed && (
                        <div className="mb-3 p-4 rounded-2xl bg-gradient-to-br from-indigo-50/90 to-blue-50/80 border border-indigo-100">
                          <div className="flex items-start justify-between gap-3">
                            <div className="flex items-start gap-3">
                              <div className="w-9 h-9 rounded-xl bg-indigo-600 text-white flex items-center justify-center shrink-0">
                                <span className="material-symbols-outlined text-[20px]">travel_explore</span>
                              </div>
                              <div>
                                <h5 className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
                                  REA 逆向工程
                                  <span className="text-[9px] px-1.5 py-0.2 rounded-full bg-emerald-100 text-emerald-700 font-semibold">
                                    内置托管
                                  </span>
                                </h5>
                                <p className="text-[10px] text-slate-500 mt-0.5 leading-relaxed">
                                  版本 {reaStatus.version || '—'} · 由 Cortex 托管安装，工具已注入引擎循环，可用 `/reverse-engineer` 命令；不出现在 MCP 列表中。
                                </p>
                                <p className="text-[10px] text-amber-700 mt-1 leading-relaxed">
                                  仅用于你拥有或明确获授权的软件。网页/Electron 静态分析开箱可用；原生二进制分析需本机安装 Hopper / Ghidra / IDA / JADX 之一。
                                </p>
                              </div>
                            </div>
                            <button
                              onClick={() => openExternalLink('https://rea.tools/')}
                              className="text-[10px] text-indigo-600 hover:underline shrink-0"
                            >
                              文档
                            </button>
                          </div>
                        </div>
                      )}

                      {mcpServers.length === 0 ? (
                        <div className="py-10 flex flex-col items-center justify-center text-center">
                          <div className="w-12 h-12 rounded-2xl bg-white/70 border border-slate-200/60 flex items-center justify-center mb-2.5 shadow-2xs text-slate-400">
                            <span className="material-symbols-outlined text-[24px]">hub</span>
                          </div>
                          <p className="text-xs font-semibold text-slate-700 mb-0.5">暂无已配置的 MCP 服务</p>
                          <p className="text-[11px] text-slate-400 max-w-xs leading-relaxed">
                            可在 ~/.cortex/mcp 中配置更多外部协议服务
                          </p>
                        </div>
                      ) : (
                        <div className="space-y-2">
                          {mcpServers.map((server) => (
                            <div
                              key={`${server.scope}:${server.name}`}
                              className="p-3 bg-white/50 rounded-xl flex items-center justify-between gap-3 text-xs border border-white/60"
                            >
                              <div className="flex items-center gap-2.5 min-w-0">
                                <span
                                  className={`w-2 h-2 rounded-full shrink-0 ${
                                    server.enabled === false ? 'bg-slate-300' : 'bg-emerald-500'
                                  }`}
                                />
                                <div className="min-w-0">
                                  <span className="font-semibold text-slate-800 block truncate">
                                    {server.name}
                                  </span>
                                  <span className="text-[10px] text-slate-400 block font-mono truncate">
                                    {server.url || server.command || '—'}
                                  </span>
                                </div>
                              </div>
                              <span className="text-[10px] text-slate-400 shrink-0">
                                {server.enabled === false ? '已停用' : '已启用'}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {/* 6. TAB: 用量 */}
                {settingsActiveTab === 'tab-tokens' && <UsageAnalyticsPanel />}
                </div>
              </div>
            </main>
            </div>
          </motion.div>

          {/* Add / Edit Model Sub-Modal */}
          {showAddModel && (
            <div className="fixed inset-0 z-[120] flex items-center justify-center p-4">
              <div
                onClick={() => { resetModelForm(); setShowAddModel(false); }}
                className="absolute inset-0 bg-slate-900/40 backdrop-blur-sm"
              />
              <div className="liquid-glass-extreme rounded-3xl w-[min(560px,94vw)] max-h-[88vh] flex flex-col overflow-hidden relative z-50 shadow-2xl border border-white/80 animate-in fade-in zoom-in-95 duration-200">
                <div className="px-6 py-4 border-b border-white/60 flex items-center justify-between">
                  <h3 className="text-sm font-bold text-slate-800">
                    {editingModelId ? '编辑模型' : '添加模型'}
                  </h3>
                  <button
                    type="button"
                    onClick={() => { resetModelForm(); setShowAddModel(false); }}
                    aria-label="关闭模型配置"
                    className="w-7 h-7 rounded-full bg-white/70 hover:bg-white text-slate-500 hover:text-slate-800 flex items-center justify-center cursor-pointer"
                  >
                    <span className="material-symbols-outlined text-[16px]">close</span>
                  </button>
                </div>

                <form onSubmit={handleCreateNewModel} className="p-6 overflow-y-auto no-scrollbar space-y-4 text-xs">
                  {/* Step 1: Provider Preset + Wire Protocol */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="font-semibold text-slate-600 block mb-1">服务商预设</label>
                      <div ref={providerMenuRef} className="relative">
                        <button
                          type="button"
                          aria-haspopup="listbox"
                          aria-expanded={showProviderMenu}
                          onClick={() => setShowProviderMenu((open) => !open)}
                          className="w-full bg-white/75 border border-slate-200/80 rounded-xl px-3 py-2 text-slate-800 text-left flex items-center justify-between focus:outline-none focus:ring-2 focus:ring-blue-500/30 cursor-pointer"
                        >
                          <span className="truncate">
                            {providerOptions.find((option) => option.value === newModelProvider)?.label || newModelProvider}
                          </span>
                          <span className={`material-symbols-outlined text-[16px] text-slate-400 transition-transform ${showProviderMenu ? 'rotate-180' : ''}`}>
                            expand_more
                          </span>
                        </button>
                        {showProviderMenu && (
                          <div role="listbox" className="absolute left-0 right-0 top-full z-[130] mt-1.5 rounded-xl border border-slate-200/90 bg-white/95 backdrop-blur-xl shadow-xl p-1 space-y-0.5 origin-top animate-in fade-in zoom-in-95 duration-150">
                            {providerOptions.map((option) => {
                              const selected = option.value === newModelProvider;
                              return (
                                <button
                                  key={option.value}
                                  type="button"
                                  role="option"
                                  aria-selected={selected}
                                  onClick={() => {
                                    setNewModelProvider(option.value as any);
                                    setNewModelApi(option.defaultApi);
                                    if (!editingModelId && option.defaultBaseUrl) {
                                      setNewModelBaseUrl(option.defaultBaseUrl);
                                    }
                                    setShowProviderMenu(false);
                                  }}
                                  className={`w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg text-left text-xs transition-colors cursor-pointer ${
                                    selected ? 'bg-blue-50 text-blue-700 font-semibold' : 'text-slate-700 hover:bg-slate-50'
                                  }`}
                                >
                                  <span>{option.label}</span>
                                  {selected && <span className="material-symbols-outlined text-[14px] text-blue-600">check</span>}
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    </div>

                    <div>
                      <label className="font-semibold text-slate-600 block mb-1">通信协议（API）</label>
                      <SelectMenu
                        value={newModelApi}
                        options={WIRE_API_OPTIONS.map((opt) => ({ value: opt.value, label: opt.label }))}
                        onChange={(value) => setNewModelApi(value)}
                        ariaLabel="通信协议"
                        className="w-full bg-white/75 border border-slate-200/80 rounded-xl px-3 py-2 text-xs text-slate-800"
                      />
                    </div>
                  </div>

                  {/* Step 2: Base URL + API Key + Fetch Models */}
                  <div className="rounded-2xl bg-white/60 border border-slate-200/70 p-3.5 space-y-3">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="font-semibold text-slate-600 block mb-1">Base URL</label>
                        <input
                          type="text"
                          placeholder="https://api.openai.com/v1"
                          value={newModelBaseUrl}
                          onChange={(e) => setNewModelBaseUrl(e.target.value)}
                          className="w-full bg-white border border-slate-200/80 rounded-xl px-3 py-2 text-slate-800 font-mono text-[11px] focus:outline-none focus:ring-2 focus:ring-blue-500/30"
                        />
                      </div>
                      <div>
                        <label className="font-semibold text-slate-600 block mb-1">
                          API Key {newModelProvider === 'ollama' && <span className="font-normal text-slate-400">（本地可留空）</span>}
                        </label>
                        <div className="relative">
                          <input
                            type={showApiKey ? 'text' : 'password'}
                            placeholder={editingProvider ? '留空沿用已保存 Key' : 'sk-...'}
                            value={newModelApiKey}
                            onChange={(e) => setNewModelApiKey(e.target.value)}
                            className="w-full bg-white border border-slate-200/80 rounded-xl px-3 py-2 pr-9 text-slate-800 font-mono text-[11px] focus:outline-none focus:ring-2 focus:ring-blue-500/30"
                          />
                          <button
                            type="button"
                            onClick={() => setShowApiKey((visible) => !visible)}
                            title={showApiKey ? '隐藏 Key' : '显示 Key'}
                            className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
                          >
                            <span className="material-symbols-outlined text-[16px]">
                              {showApiKey ? 'visibility_off' : 'visibility'}
                            </span>
                          </button>
                        </div>
                        {editingProvider && <div className="mt-1 text-xs text-slate-500">
                          {keyStatus.hasApiKey ? '已配置本 Profile 的 Key；留空保留，输入新值可替换。' : keyStatus.hasSharedKey ? '使用共享 Key；输入新值可设置本 Profile 的 Key。' : '尚未配置 Key。'}
                          {keyStatus.hasApiKey && <button type="button" className="ml-2 text-rose-600" onClick={async () => {
                            const scope = captureProfileScope();
                            try {
                              const response = await coreFetch(withProfileParam(`${settingsCoreHttpBase()}/api/models/save-key`, scope.profileId), {
                                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider: editingProvider, clear: true }),
                              });
                              if (!response.ok) throw new Error('清除失败');
                              if (isProfileScopeCurrent(scope)) {
                                setNewModelApiKey('');
                                const statusResponse = await coreFetch(withProfileParam(`${settingsCoreHttpBase()}/api/models/key?provider=${encodeURIComponent(editingProvider)}`, scope.profileId));
                                if (!statusResponse.ok) throw new Error('无法读取密钥状态');
                                const status = await statusResponse.json();
                                if (isProfileScopeCurrent(scope)) setKeyStatus({ hasApiKey: Boolean(status.hasApiKey), hasSharedKey: Boolean(status.hasSharedKey) });
                                void useSettingsStore.getState().fetchModelStatus();
                              }
                            } catch { if (isProfileScopeCurrent(scope)) setKeyStatusError('清除失败，请重试'); }
                          }}>清除本 Profile 的 Key</button>}
                          {keyStatusError && <span className="text-rose-600">{keyStatusError}</span>}
                        </div>}
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => void handleFetchModels(false)}
                        disabled={fetchingModels || !newModelBaseUrl.trim()}
                        className="px-3 py-1.5 rounded-xl bg-blue-50 hover:bg-blue-100 text-blue-700 text-[11px] font-semibold disabled:opacity-40 flex items-center gap-1.5 cursor-pointer transition-colors"
                      >
                        <span className={`material-symbols-outlined text-[15px] ${fetchingModels ? 'animate-spin' : ''}`}>
                          {fetchingModels ? 'progress_activity' : fetchedModels.length > 0 ? 'refresh' : 'cloud_download'}
                        </span>
                        {fetchingModels
                          ? '正在自动拉取...'
                          : fetchedModels.length > 0
                            ? `已自动拉取 ${fetchedModels.length} 个模型`
                            : '拉取模型列表'}
                      </button>
                      {fetchedModels.length > 8 && (
                        <input
                          type="text"
                          value={fetchedModelFilter}
                          onChange={(e) => setFetchedModelFilter(e.target.value)}
                          placeholder="筛选模型..."
                          className="w-40 bg-white border border-slate-200/80 rounded-lg px-2.5 py-1 text-[11px] text-slate-700 outline-none focus:border-blue-400"
                        />
                      )}
                    </div>

                    {fetchNote && (
                      <p className={`text-[11px] leading-relaxed ${fetchedModels.length > 0 ? 'text-emerald-700' : 'text-amber-700'}`}>
                        {fetchNote}
                      </p>
                    )}

                    {fetchedModels.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 max-h-32 overflow-y-auto pt-0.5">
                        {fetchedModels
                          .filter((item) => {
                            const q = fetchedModelFilter.trim().toLowerCase();
                            return !q || item.id.toLowerCase().includes(q) || (item.name || '').toLowerCase().includes(q);
                          })
                          .slice(0, 60)
                          .map((item) => {
                            const selected = newModelId === item.id;
                            return (
                              <button
                                key={item.id}
                                type="button"
                                onClick={() => {
                                  setNewModelId(item.id);
                                  setNewModelName(item.name || item.id);
                                  if (item.contextWindow) {
                                    setDetectedTokens(item.contextWindow);
                                    setDetectedContext(formatContextWindow(item.contextWindow));
                                    setContextProbeSource('provider-api');
                                  }
                                  if (typeof item.reasoning === 'boolean') {
                                    setNewModelReasoning(item.reasoning);
                                  }
                                  if (Array.isArray(item.thinkingLevels) && item.thinkingLevels.length > 0) {
                                    setDetectedThinkingLevels(item.thinkingLevels);
                                  }
                                  if (item.api) {
                                    setNewModelApi(item.api);
                                  }
                                }}
                                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[10px] border transition-colors cursor-pointer ${
                                  selected
                                    ? 'bg-blue-600 text-white border-blue-600'
                                    : 'bg-white text-slate-700 border-slate-200 hover:border-blue-300'
                                }`}
                              >
                                <span className="font-mono">{item.id}</span>
                                {item.contextWindow && (
                                  <span className={`font-mono text-[9px] ${selected ? 'text-blue-100' : 'text-slate-400'}`}>
                                    {formatContextWindow(item.contextWindow)}
                                  </span>
                                )}
                                {item.reasoning && (
                                  <span className={`text-[9px] px-1 rounded ${selected ? 'bg-white/20 text-white' : 'bg-indigo-50 text-indigo-600'}`}>
                                    思考
                                  </span>
                                )}
                              </button>
                            );
                          })}
                      </div>
                    )}
                  </div>

                  {/* Step 3: Model ID + Display Name */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="font-semibold text-slate-600 block mb-1">Model ID</label>
                      <input
                        type="text"
                        placeholder="例如: claude-sonnet-4-5 / gpt-5 / deepseek-reasoner"
                        value={newModelId}
                        onChange={(e) => setNewModelId(e.target.value)}
                        required
                        className="w-full bg-white/75 border border-slate-200/80 rounded-xl px-3 py-2 text-slate-800 font-mono text-[11px] focus:outline-none focus:ring-2 focus:ring-blue-500/30"
                      />
                    </div>
                    <div>
                      <label className="font-semibold text-slate-600 block mb-1">显示名称</label>
                      <input
                        type="text"
                        placeholder="留空默认使用 Model ID"
                        value={newModelName}
                        onChange={(e) => setNewModelName(e.target.value)}
                        className="w-full bg-white/75 border border-slate-200/80 rounded-xl px-3 py-2 text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/30"
                      />
                    </div>
                  </div>

                  {/* Step 4: Auto-Detected Capabilities (Read-Only) */}
                  <div
                    className="rounded-2xl bg-white/60 border border-slate-200/70 px-3.5 py-3 space-y-2.5"
                    data-auto-model-spec="true"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <span className="material-symbols-outlined text-[15px] text-blue-600">auto_awesome</span>
                        <span className="font-semibold text-slate-700">自动识别规格</span>
                      </div>
                      <div className="flex items-center gap-1.5 text-[10px]">
                        {isProbing ? (
                          <span className="inline-flex items-center gap-1.5 text-blue-600">
                            <WorkingDots size="sm" />
                            识别中...
                          </span>
                        ) : detectedContext ? (
                          <span className="inline-flex items-center gap-1 text-emerald-600">
                            <span className="material-symbols-outlined text-[13px]">check_circle</span>
                            {contextProbeSource === 'provider-api' || contextProbeSource === 'ollama-api'
                              ? '接口实测'
                              : '自动匹配'}
                          </span>
                        ) : (
                          <span className="text-slate-400">选择或输入 Model ID 自动匹配</span>
                        )}
                        {newModelId.trim() && !isProbing && (
                          <button
                            type="button"
                            onClick={() => setProbeNonce((n) => n + 1)}
                            title="重新自动识别"
                            aria-label="重新自动识别"
                            className="w-5 h-5 rounded-md hover:bg-slate-200/60 text-slate-400 hover:text-slate-700 flex items-center justify-center cursor-pointer transition-colors"
                          >
                            <span className="material-symbols-outlined text-[13px]">refresh</span>
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <div className="rounded-xl bg-white/80 border border-slate-200/70 px-3 py-2 flex items-center justify-between gap-2">
                        <span className="text-[11px] text-slate-500">上下文</span>
                        <span className="font-mono text-[12px] font-semibold text-slate-800">
                          {isProbing && !detectedContext
                            ? '...'
                            : detectedContext || '—'}
                        </span>
                      </div>
                      <div className="rounded-xl bg-white/80 border border-slate-200/70 px-3 py-2 flex items-center justify-between gap-2 min-w-0">
                        <span className="text-[11px] text-slate-500 shrink-0">思考档位</span>
                        {isProbing && !detectedThinkingLevels ? (
                          <span className="font-mono text-[12px] text-slate-400">...</span>
                        ) : !newModelId.trim() ? (
                          <span className="font-mono text-[12px] text-slate-400">—</span>
                        ) : newModelReasoning && detectedThinkingLevels && detectedThinkingLevels.some((l) => l !== 'off') ? (
                          <div className="flex flex-wrap items-center justify-end gap-1">
                            {detectedThinkingLevels
                              .filter((level) => level !== 'off')
                              .map((level) => (
                                <span
                                  key={level}
                                  className="px-1.5 py-0.5 rounded-md bg-indigo-50 text-indigo-700 text-[10px] font-medium"
                                >
                                  {THINKING_LEVEL_LABELS[level] || level}
                                </span>
                              ))}
                          </div>
                        ) : (
                          <span className="px-1.5 py-0.5 rounded-md bg-slate-100 text-slate-600 text-[10px] font-medium">
                            标准模式
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {modelSaveError && (
                    <p className="text-[11px] text-rose-600 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2">
                      {modelSaveError}
                    </p>
                  )}
                  {modelTestResult && (
                    <div
                      className={`rounded-xl border px-3 py-2 text-[11px] leading-relaxed ${
                        modelTestResult.ok
                          ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                          : 'border-rose-200 bg-rose-50 text-rose-700'
                      }`}
                    >
                      {modelTestResult.message}
                    </div>
                  )}

                  <div className="flex items-center justify-end gap-2 pt-2 border-t border-white/60">
                    <button
                      type="button"
                      onClick={() => void handleTestModelConnection()}
                      disabled={testingModel || !newModelId.trim() || !newModelBaseUrl.trim()}
                      className="px-3.5 py-1.5 rounded-xl border border-slate-200 bg-white text-slate-700 font-semibold hover:bg-slate-50 disabled:opacity-40 flex items-center gap-1.5 cursor-pointer"
                    >
                      <span className={`material-symbols-outlined text-[15px] ${testingModel ? 'animate-spin' : ''}`}>
                        {testingModel ? 'progress_activity' : 'wifi_tethering'}
                      </span>
                      {testingModel ? '测试中...' : '测试连接'}
                    </button>
                    <button
                      type="button"
                      onClick={() => { resetModelForm(); setShowAddModel(false); }}
                      className="px-3.5 py-1.5 rounded-xl text-slate-600 hover:bg-white/60 cursor-pointer"
                    >
                      取消
                    </button>
                    <button
                      type="submit"
                      className="px-4 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white font-semibold cursor-pointer"
                    >
                      保存模型
                    </button>
                  </div>
                </form>
              </div>
            </div>
          )}
        </div>
      )}
    </AnimatePresence>
  );
};
