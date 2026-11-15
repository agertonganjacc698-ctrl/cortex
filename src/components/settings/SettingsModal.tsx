import React, { useEffect, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { useUIStore } from '../../store/useUIStore';
import { useSettingsStore } from '../../store/useSettingsStore';
import { ModelConfig } from '../../types';

export const SettingsModal: React.FC = () => {
  const { isSettingsOpen, setSettingsOpen, settingsActiveTab, setSettingsActiveTab } = useUIStore();

  const {
    liquidGlass,
    setLiquidGlass,
    soundFeedback,
    setSoundFeedback,
    globalHotkey,
    setGlobalHotkey,
    piAgent: piConfig,
    setPiAgentUrl,
    setPiAgentConnected,
    models,
    hiddenModelIds,
    restoreHiddenModels,
    addModel,
    deleteModel,
    toggleModel,
    setDefaultModel,
    fetchModelStatus,
    saveProviderKey,
    skills,
    fetchSkills,
    toggleSkill,
    ragCollections,
    fetchRagCollections,
    addRagCollection,
    deleteRagCollection,
    toggleRagCollection,
    uploadRagDocument,
    tokenStats,
  } = useSettingsStore();

  const ragFileInputRef = useRef<HTMLInputElement>(null);
  const [ragUploadTarget, setRagUploadTarget] = useState<string | null>(null);
  const [ragBusy, setRagBusy] = useState(false);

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

  const loadMcpServers = async () => {
    setMcpLoading(true);
    try {
      const [res, reaRes] = await Promise.all([
        fetch('http://127.0.0.1:8765/api/mcp'),
        fetch('http://127.0.0.1:8765/api/rea/status').catch(() => null),
      ]);
      if (res.ok) {
        const data = await res.json();
        setMcpServers(data.servers || []);
        setMcpAgentDir(data.agentDir || '');
      }
      if (reaRes?.ok) setReaStatus(await reaRes.json());
    } catch {
    } finally {
      setMcpLoading(false);
    }
  };

  useEffect(() => {
    if (!isSettingsOpen) return;
    if (settingsActiveTab === 'tab-skills') fetchSkills();
    if (settingsActiveTab === 'tab-rag') fetchRagCollections();
    if (settingsActiveTab === 'tab-mcp') void loadMcpServers();
  }, [isSettingsOpen, settingsActiveTab, fetchSkills, fetchRagCollections]);

  const handleRagFilePick = (collectionId: string) => {
    setRagUploadTarget(collectionId);
    ragFileInputRef.current?.click();
  };

  const handleRagFiles = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    const collectionId = ragUploadTarget;
    e.target.value = '';
    if (!collectionId || files.length === 0) return;
    setRagBusy(true);
    try {
      for (const file of files) {
        if (file.size > 2 * 1024 * 1024) continue;
        const isText =
          file.type.startsWith('text/') ||
          file.type === 'application/json' ||
          /\.(txt|md|markdown|json|js|jsx|ts|tsx|css|html|yml|yaml|toml|ini|cfg|conf|py|rs|go|java|c|h|cpp|cs|rb|php|sh|bash|zsh|sql|csv|log)$/i.test(
            file.name
          );
        if (!isText) continue;
        const content = await file.text();
        await uploadRagDocument(collectionId, file.name, content);
      }
    } catch (err) {
      console.warn('RAG upload failed:', err);
    } finally {
      setRagBusy(false);
      setRagUploadTarget(null);
    }
  };

  // Quick Key setup state
  const [keyInputModelId, setKeyInputModelId] = useState<string | null>(null);
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [isSavingKey, setIsSavingKey] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [showRagCreate, setShowRagCreate] = useState(false);
  const [ragName, setRagName] = useState('');

  // Add Model Modal state
  const [showAddModel, setShowAddModel] = useState(false);
  const [newModelName, setNewModelName] = useState('');
  const [newModelProvider, setNewModelProvider] = useState<ModelConfig['provider']>('openai');
  const [newModelId, setNewModelId] = useState('');
  const [newModelBaseUrl, setNewModelBaseUrl] = useState('');
  const [newModelApiKey, setNewModelApiKey] = useState('');
  const [newModelContext, setNewModelContext] = useState('128K');

  const handleCreateNewModel = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newModelName.trim() || !newModelId.trim()) return;

    addModel({
      name: newModelName.trim(),
      provider: newModelProvider,
      modelId: newModelId.trim(),
      baseUrl: newModelBaseUrl.trim() || undefined,
      apiKey: newModelApiKey.trim() || undefined,
      contextWindow: newModelContext.trim() || '128K',
      description: `${newModelProvider.toUpperCase()} 自定义模型端点`,
      isDefault: false,
      enabled: true,
      isConfigured: Boolean(newModelApiKey.trim() || newModelBaseUrl.trim()),
      category: newModelProvider === 'ollama' ? 'local' : 'cloud',
    });

    setShowAddModel(false);
    setNewModelName('');
    setNewModelId('');
    setNewModelBaseUrl('');
    setNewModelApiKey('');
  };

  const navItems = [
    { id: 'tab-general', icon: 'tune', label: '通用' },
    { id: 'tab-models', icon: 'psychology', label: '模型' },
    { id: 'tab-skills', icon: 'auto_fix_high', label: 'Skills' },
    { id: 'tab-rag', icon: 'source', label: '知识库' },
    { id: 'tab-mcp', icon: 'hub', label: 'MCP' },
    { id: 'tab-tokens', icon: 'data_usage', label: '用量' },
  ];

  return (
    <AnimatePresence>
      {isSettingsOpen && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center font-body select-none">
          {/* Overlay */}
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => setSettingsOpen(false)}
            className="absolute inset-0 bg-slate-900/20 backdrop-blur-md"
          />

          {/* Modal Container */}
          <motion.div
            initial={{ opacity: 0, scale: 0.95, y: 15 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.95, y: 15 }}
            transition={{ type: 'spring', damping: 26, stiffness: 280 }}
            className="liquid-glass-extreme rounded-[32px] w-[1000px] h-[680px] flex overflow-hidden shadow-[0_30px_100px_rgba(0,0,0,0.22)] relative z-50 border border-white/80"
          >
            {/* Left Sidebar Navigation */}
            <aside className="w-[220px] h-full border-r border-white/60 flex flex-col bg-white/35 p-3.5 select-none">
              <div className="flex-1 overflow-y-auto no-scrollbar space-y-1 pt-1">
                {navItems.map((item) => {
                  const isActive = settingsActiveTab === item.id;
                  return (
                    <button
                      key={item.id}
                      onClick={() => setSettingsActiveTab(item.id)}
                      className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-xs transition-all cursor-pointer ${
                        isActive
                          ? 'font-semibold text-blue-600 bg-white/70 shadow-2xs border border-white/80'
                          : 'font-medium text-slate-600 hover:bg-white/40 hover:text-slate-900'
                      }`}
                    >
                      <span className="material-symbols-outlined text-[18px]">
                        {item.icon}
                      </span>
                      <span>{item.label}</span>
                    </button>
                  );
                })}
              </div>

              <div className="pt-3 border-t border-white/50 flex items-center justify-between text-[11px] text-slate-400">
                <span>Cortex</span>
                <span className="font-mono text-[10px]">ESC 退出</span>
              </div>
            </aside>

            {/* Right Dynamic Content Region */}
            <main className="flex-1 flex flex-col h-full bg-white/25 overflow-hidden">
              {/* Header Bar */}
              <div className="px-7 py-4 border-b border-white/60 flex items-center justify-between bg-white/30">
                <h3 className="text-sm font-bold text-slate-800 tracking-tight">
                  {navItems.find((n) => n.id === settingsActiveTab)?.label || '设置'}
                </h3>
                <button
                  onClick={() => setSettingsOpen(false)}
                  className="w-7 h-7 rounded-full bg-white/60 hover:bg-white/90 text-slate-600 hover:text-slate-900 shadow-2xs border border-white flex items-center justify-center transition-all cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[16px]">close</span>
                </button>
              </div>

              {/* Scrollable Tab Panels */}
              <div className="flex-1 overflow-y-auto p-7 space-y-5 no-scrollbar">
                {/* 1. TAB: 通用 */}
                {settingsActiveTab === 'tab-general' && (
                  <div className="space-y-4">
                    {/* Cortex engine info */}
                    <div className="liquid-glass rounded-2xl p-4 border border-white/90 shadow-2xs flex items-center justify-between gap-4">
                      <div className="flex items-center gap-2.5">
                        <span className="material-symbols-outlined text-blue-600 text-[22px]">
                          neurology
                        </span>
                        <span className="text-xs font-bold text-slate-800">Cortex 核心引擎</span>
                      </div>
                      <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-700 font-semibold shrink-0">
                        已就绪
                      </span>
                    </div>

                    {/* UI & System Switches */}
                    <div className="liquid-glass rounded-2xl p-4 space-y-3.5 border border-white/80">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-medium text-slate-800">
                          液态视觉动效
                        </span>
                        <div
                          onClick={() => setLiquidGlass(!liquidGlass)}
                          className={`liquid-toggle ${
                            liquidGlass ? 'toggle-active' : 'toggle-inactive'
                          }`}
                        >
                          <div className="liquid-toggle-knob" />
                        </div>
                      </div>

                      <div className="h-[1px] bg-white/60" />

                      <div className="flex items-center justify-between">
                        <span className="text-xs font-medium text-slate-800">
                          生成提示音
                        </span>
                        <div
                          onClick={() => setSoundFeedback(!soundFeedback)}
                          className={`liquid-toggle ${
                            soundFeedback ? 'toggle-active' : 'toggle-inactive'
                          }`}
                        >
                          <div className="liquid-toggle-knob" />
                        </div>
                      </div>

                      <div className="h-[1px] bg-white/60" />

                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-medium text-slate-800">快捷唤起</span>
                          <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-100 text-slate-600">
                            ⌥ Space
                          </span>
                        </div>
                        <div
                          onClick={() => setGlobalHotkey(!globalHotkey)}
                          className={`liquid-toggle ${
                            globalHotkey ? 'toggle-active' : 'toggle-inactive'
                          }`}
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
                        onClick={() => setShowAddModel(true)}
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
                            onClick={() => setShowAddModel(true)}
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
                                <span className="text-[10px] text-slate-400 capitalize">
                                  {model.provider} · {model.contextWindow}
                                </span>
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
                              {models.length > 1 && (
                                <button
                                  onClick={() => deleteModel(model.id)}
                                  className="w-7 h-7 rounded-lg hover:bg-red-50 text-slate-400 hover:text-red-500 flex items-center justify-center transition-colors cursor-pointer"
                                  title="删除"
                                >
                                  <span className="material-symbols-outlined text-[15px]">
                                    delete
                                  </span>
                                </button>
                              )}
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
                                placeholder={`输入 ${model.provider} API Key`}
                                className="flex-1 bg-white border border-slate-200 rounded-lg px-2.5 py-1 text-xs text-slate-800 outline-none focus:border-blue-500 font-mono"
                              />
                              <button
                                disabled={!apiKeyInput.trim() || isSavingKey}
                                onClick={async () => {
                                  setIsSavingKey(true);
                                  const ok = await saveProviderKey(model.provider, apiKeyInput.trim());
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
                            <div
                              onClick={() => void toggleSkill(skill.id)}
                              className={`liquid-toggle shrink-0 ${
                                skill.enabled ? 'toggle-active' : 'toggle-inactive'
                              }`}
                            >
                              <div className="liquid-toggle-knob" />
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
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
                    <div className="liquid-glass rounded-2xl p-4 border border-white/80">
                      <div className="flex justify-between items-center gap-3 mb-3">
                        <h4 className="text-xs font-bold text-slate-800">
                          本地知识库
                        </h4>
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            onClick={() => fetchRagCollections()}
                            className="px-2.5 py-1 rounded-lg bg-white/70 hover:bg-white text-xs text-slate-600 font-semibold border border-white shadow-2xs cursor-pointer"
                          >
                            刷新
                          </button>
                          <button
                            onClick={() => {
                              setShowRagCreate((value) => !value);
                              setRagName('');
                            }}
                            className="px-2.5 py-1 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold shadow-2xs flex items-center gap-1 cursor-pointer"
                          >
                            <span className="material-symbols-outlined text-[14px]">add</span>
                            新建
                          </button>
                        </div>
                      </div>

                      {showRagCreate && (
                        <div className="mb-3 flex items-center gap-2">
                          <input
                            autoFocus
                            value={ragName}
                            onChange={(event) => setRagName(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter' && ragName.trim()) {
                                void addRagCollection(ragName.trim());
                                setRagName('');
                                setShowRagCreate(false);
                              }
                            }}
                            placeholder="知识库名称"
                            className="flex-1 bg-white/80 border border-white/80 rounded-xl px-3 py-1.5 text-xs text-slate-800 outline-none focus:ring-2 focus:ring-blue-500/30"
                          />
                          <button
                            onClick={() => {
                              if (!ragName.trim()) return;
                              void addRagCollection(ragName.trim());
                              setRagName('');
                              setShowRagCreate(false);
                            }}
                            disabled={!ragName.trim()}
                            className="px-3 py-1.5 rounded-lg bg-blue-600 text-white text-xs font-semibold disabled:opacity-40"
                          >
                            创建
                          </button>
                          <button
                            onClick={() => setShowRagCreate(false)}
                            className="px-3 py-1.5 rounded-lg bg-white/70 text-slate-600 text-xs font-semibold border border-white"
                          >
                            取消
                          </button>
                        </div>
                      )}

                      {ragCollections.length === 0 ? (
                        <div className="py-8 text-center text-xs text-slate-400">
                          <span className="material-symbols-outlined text-[28px] block mb-2 text-slate-300">
                            folder_off
                          </span>
                          暂无知识库，点击「新建」创建后上传文本文件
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
                              <div className="flex items-center gap-2 shrink-0">
                                <button
                                  onClick={() => handleRagFilePick(col.id)}
                                  disabled={ragBusy}
                                  className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border border-white shadow-sm ${
                                    ragBusy
                                      ? 'bg-slate-100 text-slate-400'
                                      : 'bg-white/80 hover:bg-white text-blue-600'
                                  }`}
                                >
                                  {ragBusy && ragUploadTarget === col.id ? '上传中...' : '上传文件'}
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
                                <button
                                  onClick={() => void deleteRagCollection(col.id)}
                                  className="w-7 h-7 rounded hover:bg-red-50 text-slate-400 hover:text-red-500 flex items-center justify-center transition-colors"
                                  title="移除知识库"
                                >
                                  <span className="material-symbols-outlined text-[15px]">
                                    delete
                                  </span>
                                </button>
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
                              void fetch('http://127.0.0.1:8765/api/open-finder', {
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
                                    原生接入
                                  </span>
                                </h5>
                                <p className="text-[10px] text-slate-500 mt-0.5 leading-relaxed">
                                  版本 {reaStatus.version || '—'} · 工具已注入引擎工具循环，可用 `/reverse-engineer` 命令。
                                </p>
                                <p className="text-[10px] text-amber-700 mt-1 leading-relaxed">
                                  仅用于你拥有或明确获授权的软件。网页/Electron 静态分析开箱可用；原生二进制分析需本机安装 Hopper / Ghidra / IDA / JADX 之一。
                                </p>
                              </div>
                            </div>
                            <button
                              onClick={() => window.open('https://rea.tools/', '_blank')}
                              className="text-[10px] text-indigo-600 hover:underline shrink-0"
                            >
                              文档
                            </button>
                          </div>
                        </div>
                      )}

                      {mcpServers.length === 0 ? (
                        <div className="py-8 text-center text-xs text-slate-400">
                          <span className="material-symbols-outlined text-[24px] block mb-1 text-slate-300">
                            hub
                          </span>
                          暂无已配置的 MCP 服务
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
                {settingsActiveTab === 'tab-tokens' && (
                  <div className="space-y-3">
                    <div className="grid grid-cols-3 gap-3">
                      <div className="liquid-glass rounded-2xl p-4 border border-white/80">
                        <span className="text-[10px] font-semibold text-slate-500 uppercase">
                          输入 Tokens
                        </span>
                        <div className="text-xl font-bold text-slate-800 mt-1.5 font-mono">
                          {tokenStats.promptTokens.toLocaleString()}
                        </div>
                      </div>
                      <div className="liquid-glass rounded-2xl p-4 border border-white/80">
                        <span className="text-[10px] font-semibold text-slate-500 uppercase">
                          输出 Tokens
                        </span>
                        <div className="text-xl font-bold text-blue-600 mt-1.5 font-mono">
                          {tokenStats.completionTokens.toLocaleString()}
                        </div>
                      </div>
                      <div className="liquid-glass rounded-2xl p-4 border border-white/80">
                        <span className="text-[10px] font-semibold text-slate-500 uppercase">
                          请求总次数
                        </span>
                        <div className="text-xl font-bold text-emerald-600 mt-1.5 font-mono">
                          {tokenStats.totalRequests}
                        </div>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </main>
          </motion.div>

          {/* Add Model Sub-Modal */}
          {showAddModel && (
            <div className="fixed inset-0 z-[120] flex items-center justify-center">
              <div
                onClick={() => setShowAddModel(false)}
                className="absolute inset-0 bg-slate-900/40 backdrop-blur-sm"
              />
              <div className="liquid-glass-extreme rounded-3xl w-[480px] p-6 relative z-50 shadow-2xl border border-white/80 animate-in fade-in zoom-in-95 duration-200">
                <h3 className="text-sm font-bold text-slate-800 mb-4">
                  添加自定义模型核心 (Model Provider)
                </h3>
                <form onSubmit={handleCreateNewModel} className="space-y-3 text-xs">
                  <div>
                    <label className="font-semibold text-slate-600 block mb-1">
                      模型显示名称
                    </label>
                    <input
                      type="text"
                      placeholder="例如: Qwen 2.5 72B Instruct"
                      value={newModelName}
                      onChange={(e) => setNewModelName(e.target.value)}
                      required
                      className="w-full bg-white/60 border border-white/80 rounded-xl px-3 py-2 text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/30"
                    />
                  </div>
                  <div>
                    <label className="font-semibold text-slate-600 block mb-1">
                      提供商协议 (Provider)
                    </label>
                    <select
                      value={newModelProvider}
                      onChange={(e) => setNewModelProvider(e.target.value as any)}
                      className="w-full bg-white/60 border border-white/80 rounded-xl px-3 py-2 text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/30"
                    >
                      <option value="anthropic">Anthropic (Claude)</option>
                      <option value="openai">OpenAI / Compatible</option>
                      <option value="deepseek">DeepSeek</option>
                      <option value="ollama">Ollama (本地)</option>
                      <option value="custom">Custom Endpoint</option>
                    </select>
                  </div>
                  <div>
                    <label className="font-semibold text-slate-600 block mb-1">
                      模型标识符 (Model ID)
                    </label>
                    <input
                      type="text"
                      placeholder="例如: claude-3-5-sonnet-20241022 或 qwen2.5:72b"
                      value={newModelId}
                      onChange={(e) => setNewModelId(e.target.value)}
                      required
                      className="w-full bg-white/60 border border-white/80 rounded-xl px-3 py-2 text-slate-800 font-mono focus:outline-none focus:ring-2 focus:ring-blue-500/30"
                    />
                  </div>
                  <div>
                    <label className="font-semibold text-slate-600 block mb-1">
                      API Base URL (可选)
                    </label>
                    <input
                      type="text"
                      placeholder="https://api.openai.com/v1 或 http://localhost:11434"
                      value={newModelBaseUrl}
                      onChange={(e) => setNewModelBaseUrl(e.target.value)}
                      className="w-full bg-white/60 border border-white/80 rounded-xl px-3 py-2 text-slate-800 font-mono focus:outline-none focus:ring-2 focus:ring-blue-500/30"
                    />
                  </div>
                  <div>
                    <label className="font-semibold text-slate-600 block mb-1">
                      API Key (可选，私密保存在本地)
                    </label>
                    <input
                      type="password"
                      placeholder="sk-..."
                      value={newModelApiKey}
                      onChange={(e) => setNewModelApiKey(e.target.value)}
                      className="w-full bg-white/60 border border-white/80 rounded-xl px-3 py-2 text-slate-800 font-mono focus:outline-none focus:ring-2 focus:ring-blue-500/30"
                    />
                  </div>
                  <div className="flex justify-end gap-2 pt-3">
                    <button
                      type="button"
                      onClick={() => setShowAddModel(false)}
                      className="px-4 py-1.5 rounded-xl text-slate-600 hover:bg-white/60"
                    >
                      取消
                    </button>
                    <button
                      type="submit"
                      className="px-4 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white font-semibold"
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
