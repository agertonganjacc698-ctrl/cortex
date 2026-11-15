import React, { useState, useRef, useEffect } from 'react';
import { useChatStore } from '../../store/useChatStore';
import { useSettingsStore } from '../../store/useSettingsStore';
import { useUIStore } from '../../store/useUIStore';
import { cortexEngine } from '../../lib/cortexEngine';
import { AttachmentFile, ApprovalMode } from '../../types';
import { SessionContextButton } from './SessionContextButton';

export const FloatingInput: React.FC = () => {
  const [inputVal, setInputVal] = useState('');
  const [showAttachmentMenu, setShowAttachmentMenu] = useState(false);
  const [showModelPopover, setShowModelPopover] = useState(false);
  const [showPermissionPopover, setShowPermissionPopover] = useState(false);
  const [popoverView, setPopoverView] = useState<'reasoning' | 'models'>('reasoning');

  // Cortex slash commands (skills + prompt templates)
  const [commands, setCommands] = useState<
    Array<{ name: string; description: string; source: string; path?: string }>
  >([]);
  const [commandIndex, setCommandIndex] = useState(0);
  const [commandDismissed, setCommandDismissed] = useState(false);
  const [isFileDragging, setIsFileDragging] = useState(false);

  // Reasoning intensity level: 0: 轻度, 1: 中度, 2: 深度, 3: max, 4: ultra
  const reasoningLabels = ['轻度', '中度', '深度', 'max', 'ultra'];

  const starParticles = [
    { left: '10%', top: '36%', size: 2.5, delay: '0s', duration: '2.4s', glow: false },
    { left: '16%', top: '68%', size: 1.5, delay: '0.4s', duration: '1.8s', glow: false },
    { left: '21%', top: '26%', size: 2, delay: '0.9s', duration: '2.1s', glow: false },
    { left: '32%', top: '62%', size: 1.5, delay: '1.2s', duration: '2.6s', glow: false },
    { left: '44%', top: '30%', size: 3, delay: '0.2s', duration: '2.0s', glow: true },
    { left: '48%', top: '38%', size: 2, delay: '1.5s', duration: '1.9s', glow: false },
    { left: '51%', top: '72%', size: 1.5, delay: '0.7s', duration: '2.3s', glow: false },
    { left: '55%', top: '44%', size: 2.5, delay: '1.1s', duration: '2.5s', glow: false },
    { left: '58%', top: '74%', size: 1.5, delay: '0.5s', duration: '1.7s', glow: false },
    { left: '68%', top: '48%', size: 3, delay: '0.8s', duration: '2.2s', glow: true },
    { left: '80%', top: '42%', size: 2, delay: '1.3s', duration: '2.0s', glow: false },
    { left: '87%', top: '66%', size: 1.5, delay: '0.3s', duration: '2.4s', glow: false },
  ];

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const permissionPopoverRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);

  const [isDragging, setIsDragging] = useState(false);
  const [dragRatio, setDragRatio] = useState<number | null>(null);

  const updateDrag = (clientX: number) => {
    if (!trackRef.current) return;
    const rect = trackRef.current.getBoundingClientRect();
    const usableWidth = rect.width - 28;
    const offsetX = clientX - rect.left - 14;
    const clampedX = Math.max(0, Math.min(usableWidth, offsetX));
    const ratio = clampedX / usableWidth;
    setDragRatio(ratio);
  };

  useEffect(() => {
    if (!isDragging) return;

    const handleMouseMove = (e: MouseEvent) => {
      updateDrag(e.clientX);
    };

    const handleMouseUp = (e: MouseEvent) => {
      if (trackRef.current) {
        const rect = trackRef.current.getBoundingClientRect();
        const usableWidth = rect.width - 28;
        const offsetX = e.clientX - rect.left - 14;
        const clampedX = Math.max(0, Math.min(usableWidth, offsetX));
        const ratio = clampedX / usableWidth;
        const finalStep = Math.round(ratio * 4);
        setReasoningLevel(finalStep);
      }
      setIsDragging(false);
      setDragRatio(null);
    };

    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
  }, [isDragging]);

  const {
    isStreaming,
    stopStreaming,
    draftAttachments,
    draftPrompt,
    setDraftPrompt,
    addDraftAttachment,
    removeDraftAttachment,
    clearDraftAttachments,
  } = useChatStore();

  useEffect(() => {
    if (draftPrompt) {
      setInputVal(draftPrompt);
      setDraftPrompt('');
      if (textareaRef.current) {
        textareaRef.current.focus();
        textareaRef.current.style.height = 'auto';
        textareaRef.current.style.height = `${Math.min(textareaRef.current.scrollHeight, 128)}px`;
      }
    }
  }, [draftPrompt, setDraftPrompt]);

  const {
    models,
    setDefaultModel,
    approvalMode,
    setApprovalMode,
    reasoningLevel,
    setReasoningLevel,
  } = useSettingsStore();
  const { setSettingsOpen, setSettingsActiveTab } = useUIStore();

  const activeModel =
    models.find((m) => m.isDefault && m.enabled && m.isConfigured) ||
    models.find((m) => m.isConfigured && m.enabled) ||
    models.find((m) => m.isConfigured);
  const isModelConfigured = Boolean(activeModel && activeModel.isConfigured);
  const selectedModel = activeModel?.isConfigured ? activeModel.name : '未配置模型';

  // Close popovers when clicking outside
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setShowModelPopover(false);
      }
      if (permissionPopoverRef.current && !permissionPopoverRef.current.contains(e.target as Node)) {
        setShowPermissionPopover(false);
      }
    };
    if (showModelPopover || showPermissionPopover) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [showModelPopover, showPermissionPopover]);

  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
      textareaRef.current.style.height = `${Math.min(textareaRef.current.scrollHeight, 120)}px`;
    }
  }, [inputVal]);

  const TEXT_FILE_RE =
    /\.(txt|md|markdown|json|jsonl|js|jsx|ts|tsx|css|scss|html|htm|xml|yml|yaml|toml|ini|cfg|conf|py|rs|go|java|kt|c|h|cpp|hpp|cs|rb|php|sh|bash|zsh|sql|csv|log)$/i;

  const readAttachmentContent = async (
    file: File,
    base: AttachmentFile
  ): Promise<AttachmentFile> => {
    const mime = file.type || '';
    if (mime.startsWith('image/')) {
      if (file.size > 5 * 1024 * 1024) return base;
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      });
      return {
        ...base,
        mimeType: mime,
        previewUrl: dataUrl,
        content: dataUrl.split(',')[1] || '',
        hasContent: true,
      };
    }

    const isText =
      mime.startsWith('text/') ||
      mime === 'application/json' ||
      TEXT_FILE_RE.test(file.name);
    if (isText && file.size <= 512 * 1024) {
      const content = await file.text();
      return {
        ...base,
        mimeType: mime || 'text/plain',
        content,
        hasContent: true,
      };
    }
    return base;
  };

  const addFiles = async (files: File[]) => {
    for (const file of files) {
      const base: AttachmentFile = {
        id: `att-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
        name: file.name,
        size: file.size,
        type: file.type || 'application/octet-stream',
      };
      try {
        addDraftAttachment(await readAttachmentContent(file, base));
      } catch {
        addDraftAttachment(base);
      }
    }
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
    setShowAttachmentMenu(false);
  };

  const handleFilesSelected = (e: React.ChangeEvent<HTMLInputElement>) => {
    void addFiles(Array.from(e.target.files || []));
  };

  const handleFileDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsFileDragging(false);
    const files = Array.from(e.dataTransfer.files || []);
    if (files.length) void addFiles(files);
  };

  const triggerFilePicker = (accept?: string) => {
    if (fileInputRef.current) {
      if (accept) {
        fileInputRef.current.accept = accept;
      } else {
        fileInputRef.current.removeAttribute('accept');
      }
      fileInputRef.current.click();
    }
  };

  const commandQuery = inputVal.startsWith('/') ? inputVal.slice(1).trim().toLowerCase() : '';
  const filteredCommands = commands
    .filter(
      (command) =>
        !commandQuery ||
        command.name.toLowerCase().includes(commandQuery) ||
        command.description.toLowerCase().includes(commandQuery)
    )
    .slice(0, 8);
  const showCommandPalette = inputVal.startsWith('/') && !isStreaming && !commandDismissed;

  useEffect(() => {
    if (!inputVal.startsWith('/')) setCommandDismissed(false);
    setCommandIndex(0);
  }, [inputVal]);

  useEffect(() => {
    if (inputVal.startsWith('/') && commands.length === 0) {
      cortexEngine.fetchCommands().then(setCommands).catch(() => {});
    }
  }, [inputVal, commands.length]);

  const applyApprovalMode = (mode: ApprovalMode) => {
    setApprovalMode(mode);
    cortexEngine.setApprovalMode(mode);
    setShowPermissionPopover(false);
  };

  const selectCommand = (command: { name: string; description: string; source: string }) => {
    setInputVal(`/${command.name} `);
    setCommandDismissed(true);
    textareaRef.current?.focus();
  };

  const handleSubmit = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if ((!inputVal.trim() && draftAttachments.length === 0) || isStreaming) return;

    if (!isModelConfigured) {
      setPopoverView('models');
      setShowModelPopover(true);
      return;
    }

    const userText = inputVal.trim();
    const currentAttachments = [...draftAttachments];

    setInputVal('');
    clearDraftAttachments();
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
    }

    cortexEngine.sendPrompt(userText, currentAttachments, reasoningLevel);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (showCommandPalette && filteredCommands.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setCommandIndex((index) => (index + 1) % filteredCommands.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setCommandIndex(
          (index) => (index - 1 + filteredCommands.length) % filteredCommands.length
        );
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setCommandDismissed(true);
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        selectCommand(filteredCommands[Math.min(commandIndex, filteredCommands.length - 1)]);
        return;
      }
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSubmit();
    }
  };

  const currentRatio = isDragging && dragRatio !== null ? dragRatio : reasoningLevel / 4;
  const activeLevel = Math.round(currentRatio * 4);
  // Dynamic cosmic effects (flowing wave + twinkling stars) activate ONLY at the highest level (Ultra)
  const ultraEffectOpacity = Math.max(0, Math.min(1, (currentRatio - 0.82) / 0.16));

  return (
    <div className="absolute bottom-0 left-0 w-full pb-6 pt-6 bg-gradient-to-t from-[#eef2f7] via-[#eef2f7]/80 to-transparent pointer-events-none flex justify-center z-20">
      {/* Hidden file input */}
      <input
        type="file"
        multiple
        ref={fileInputRef}
        onChange={handleFilesSelected}
        className="hidden"
      />

      {/* Symmetrically aligned with max-w-3xl mx-auto px-4 */}
      <div className="w-full max-w-3xl px-4 pointer-events-auto relative">
        {/* Attachment Chips preview */}
        {draftAttachments.length > 0 && (
          <div className="mb-2 flex flex-wrap gap-1.5 animate-in fade-in slide-in-from-bottom-2 duration-150">
            {draftAttachments.map((att) => (
              <div
                key={att.id}
                className="bg-white rounded-xl px-2.5 py-1 flex items-center gap-1.5 text-xs border border-slate-200 shadow-xs"
              >
                <span className="material-symbols-outlined text-[15px] text-blue-600">
                  {att.type.includes('image') ? 'image' : 'description'}
                </span>
                <span className="font-medium text-slate-800 max-w-[150px] truncate text-[11px]">
                  {att.name}
                </span>
                {!att.hasContent && (
                  <span
                    className="text-[9px] text-amber-700 bg-amber-50 border border-amber-200 rounded px-1 shrink-0"
                    title="该文件类型或大小不受支持，只会发送文件名"
                  >
                    仅文件名
                  </span>
                )}
                <button
                  onClick={() => removeDraftAttachment(att.id)}
                  className="w-3.5 h-3.5 rounded-full hover:bg-slate-100 flex items-center justify-center text-slate-400 hover:text-slate-700 transition-colors cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[11px]">close</span>
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Input Capsule Box */}
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setIsFileDragging(true);
          }}
          onDragLeave={() => setIsFileDragging(false)}
          onDrop={handleFileDrop}
          className={`relative rounded-3xl p-3 flex flex-col bg-white/90 backdrop-blur-xl border shadow-[0_8px_30px_rgba(0,0,0,0.06)] focus-within:shadow-[0_12px_36px_rgba(0,0,0,0.09)] focus-within:bg-white transition-all ${
            isFileDragging
              ? 'border-blue-400 ring-2 ring-blue-300/40 bg-blue-50/80'
              : 'border-slate-200/90 focus-within:border-slate-400'
          }`}
        >
          {isFileDragging && (
            <div className="absolute inset-0 z-40 rounded-3xl border-2 border-dashed border-blue-400 bg-blue-50/70 flex items-center justify-center gap-2 text-xs font-semibold text-blue-700 pointer-events-none">
              <span className="material-symbols-outlined text-[18px]">upload_file</span>
              松开以添加附件
            </div>
          )}
          {/* Cortex slash command palette (skills + prompt templates) */}
          {showCommandPalette && (
            <div className="absolute bottom-full left-0 right-0 mb-2 rounded-2xl liquid-glass-extreme border border-white/80 shadow-[0_20px_60px_rgba(15,23,42,0.18)] overflow-hidden z-50 animate-in fade-in slide-in-from-bottom-1 duration-150 font-body">
              <div className="px-3 py-1.5 border-b border-white/60 flex items-center justify-between">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                  Cortex 命令
                </span>
                <span className="text-[10px] text-slate-400">↑↓ 选择 · Enter 插入</span>
              </div>
              <div className="max-h-64 overflow-y-auto no-scrollbar p-1">
                {filteredCommands.length === 0 ? (
                  <div className="px-3 py-3 text-[11px] text-slate-400">
                    没有匹配的命令（在 ~/.pi/agent/skills 或 prompts 中添加）
                  </div>
                ) : (
                  filteredCommands.map((command, index) => (
                    <button
                      key={`${command.source}:${command.name}`}
                      onMouseDown={(event) => {
                        event.preventDefault();
                        selectCommand(command);
                      }}
                      className={`w-full text-left px-2.5 py-2 rounded-xl flex items-center gap-2.5 transition-colors cursor-pointer ${
                        index === commandIndex ? 'bg-white/90 shadow-sm' : 'hover:bg-white/60'
                      }`}
                    >
                      <span
                        className={`material-symbols-outlined text-[16px] shrink-0 ${
                          command.source === 'skill' ? 'text-blue-500' : 'text-violet-500'
                        }`}
                      >
                        {command.source === 'skill' ? 'extension' : 'terminal'}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-[11px] font-semibold text-slate-800 truncate">
                          /{command.name}
                        </span>
                        {command.description && (
                          <span className="block text-[10px] text-slate-500 truncate">
                            {command.description}
                          </span>
                        )}
                      </span>
                      <span className="text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 shrink-0">
                        {command.source === 'skill' ? 'skill' : 'template'}
                      </span>
                    </button>
                  ))
                )}
              </div>
            </div>
          )}

          {/* Top Textarea */}
          <textarea
            ref={textareaRef}
            rows={1}
            value={inputVal}
            onChange={(e) => setInputVal(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={
              isModelConfigured
                ? "使用 Cortex 开始工作，输入指令或需求..."
                : "输入指令或需求 (发送前请配置模型 API Key)..."
            }
            className="w-full bg-transparent border-none outline-none focus:ring-0 px-2 py-1 text-sm text-slate-800 placeholder-slate-400 resize-none max-h-32 no-scrollbar leading-relaxed"
          />

          {/* Bottom Actions Row (Matching Image 2 exactly) */}
          <div className="flex items-center justify-between mt-1 pt-1.5 border-t border-slate-100/90">
            {/* Left Area: (+) Attachment + 完全访问 Badge (Image 2 Left Box) */}
            <div className="flex items-center gap-2">
              <div className="relative">
                <button
                  onClick={() => setShowAttachmentMenu(!showAttachmentMenu)}
                  className="w-7 h-7 rounded-full hover:bg-slate-200/60 text-slate-500 hover:text-slate-800 flex items-center justify-center transition-all cursor-pointer ios-spring-press"
                  title="添加文件与图片"
                >
                  <span className="material-symbols-outlined text-[19px]">add</span>
                </button>

                {showAttachmentMenu && (
                  <div className="absolute bottom-9 left-0 w-56 bg-white rounded-xl p-1 shadow-xl z-50 border border-slate-200 ios-spring-pop">
                    <button
                      onClick={() => triggerFilePicker()}
                      className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs text-slate-700 hover:bg-slate-100 transition-colors text-left cursor-pointer ios-spring-press-subtle"
                    >
                      <span className="material-symbols-outlined text-[15px] text-blue-500">folder</span>
                      <span>文件</span>
                    </button>
                    <button
                      onClick={() => triggerFilePicker('image/*')}
                      className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs text-slate-700 hover:bg-slate-100 transition-colors text-left cursor-pointer ios-spring-press-subtle"
                    >
                      <span className="material-symbols-outlined text-[15px] text-emerald-500">image</span>
                      <span>图片</span>
                    </button>
                    <p className="px-2.5 pt-1.5 mt-1 border-t border-slate-100 text-[10px] leading-tight text-slate-400">
                      当前仅记录文件名与大小，内容尚未发送给模型。
                    </p>
                  </div>
                )}
              </div>

              {/* Permission Level Popover Trigger (Image: [⏱️ 完全访问]) */}
              <div className="relative" ref={permissionPopoverRef}>
                <button
                  onClick={() => setShowPermissionPopover(!showPermissionPopover)}
                  className={`flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium border transition-colors cursor-pointer select-none ${
                    approvalMode === 'full'
                      ? 'bg-orange-50/90 text-orange-600 border-orange-200 hover:bg-orange-100'
                      : approvalMode === 'smart'
                      ? 'bg-blue-50/90 text-blue-600 border-blue-200 hover:bg-blue-100'
                      : 'bg-slate-100 text-slate-700 border-slate-200 hover:bg-slate-200/80'
                  }`}
                  title="点击切换权限批准模式"
                >
                  <span className="material-symbols-outlined text-[13px]">
                    {approvalMode === 'full'
                      ? 'error_outline'
                      : approvalMode === 'smart'
                      ? 'verified_user'
                      : 'pan_tool'}
                  </span>
                  <span>
                    {approvalMode === 'full'
                      ? '完全访问'
                      : approvalMode === 'smart'
                      ? '帮我批准'
                      : '请求批准'}
                  </span>
                </button>

                {/* Permission Popover Menu matching media_1794682458088_da60d1de.png */}
                {showPermissionPopover && (
                  <div className="absolute bottom-9 left-0 w-[300px] bg-white rounded-2xl p-3 shadow-2xl border border-slate-200/90 z-50 animate-in fade-in zoom-in-95 duration-150 font-body">
                    {/* Header Row */}
                    <div className="flex items-center justify-between px-1 pb-2 border-b border-slate-100">
                      <span className="text-xs text-slate-500 font-medium">
                        应如何批准 Agent 操作？
                      </span>
                      <button
                        onClick={() => {
                          setSettingsActiveTab('tab-general');
                          setSettingsOpen(true);
                          setShowPermissionPopover(false);
                        }}
                        className="text-xs text-slate-400 hover:text-blue-600 underline cursor-pointer"
                      >
                        了解更多
                      </button>
                    </div>

                    {/* 3 Options */}
                    <div className="space-y-1 pt-1.5">
                      {/* Option 1: 请求批准 */}
                      <div
                        onClick={() => {
                          applyApprovalMode('ask');
                        }}
                        className={`flex items-start gap-3 p-2 rounded-xl cursor-pointer transition-colors ${
                          approvalMode === 'ask'
                            ? 'bg-slate-50'
                            : 'hover:bg-slate-50/80'
                        }`}
                      >
                        <span className="material-symbols-outlined text-[18px] text-slate-700 shrink-0 mt-0.5">
                          pan_tool
                        </span>
                        <div className="flex-1 min-w-0">
                          <span className="text-xs font-bold text-slate-800 block">
                            请求批准
                          </span>
                          <span className="text-[11px] text-slate-500 block leading-tight mt-0.5">
                            编辑外部文件和使用互联网时始终询问
                          </span>
                        </div>
                        {approvalMode === 'ask' && (
                          <span className="material-symbols-outlined text-[17px] text-slate-800 shrink-0 mt-0.5">
                            check
                          </span>
                        )}
                      </div>

                      {/* Option 2: 帮我批准 */}
                      <div
                        onClick={() => {
                          applyApprovalMode('smart');
                        }}
                        className={`flex items-start gap-3 p-2 rounded-xl cursor-pointer transition-colors ${
                          approvalMode === 'smart'
                            ? 'bg-slate-50'
                            : 'hover:bg-slate-50/80'
                        }`}
                      >
                        <span className="material-symbols-outlined text-[18px] text-slate-700 shrink-0 mt-0.5">
                          verified_user
                        </span>
                        <div className="flex-1 min-w-0">
                          <span className="text-xs font-bold text-slate-800 block">
                            帮我批准
                          </span>
                          <span className="text-[11px] text-slate-500 block leading-tight mt-0.5">
                            仅对检测到的风险操作请求批准
                          </span>
                        </div>
                        {approvalMode === 'smart' && (
                          <span className="material-symbols-outlined text-[17px] text-slate-800 shrink-0 mt-0.5">
                            check
                          </span>
                        )}
                      </div>

                      {/* Option 3: 完全访问权限 */}
                      <div
                        onClick={() => {
                          applyApprovalMode('full');
                        }}
                        className={`flex items-start gap-3 p-2 rounded-xl cursor-pointer transition-colors ${
                          approvalMode === 'full'
                            ? 'bg-orange-50/60'
                            : 'hover:bg-orange-50/30'
                        }`}
                      >
                        <span
                          className={`material-symbols-outlined text-[18px] shrink-0 mt-0.5 ${
                            approvalMode === 'full' ? 'text-orange-600' : 'text-slate-700'
                          }`}
                        >
                          error_outline
                        </span>
                        <div className="flex-1 min-w-0">
                          <span
                            className={`text-xs font-bold block ${
                              approvalMode === 'full' ? 'text-orange-600' : 'text-slate-800'
                            }`}
                          >
                            完全访问权限
                          </span>
                          <span
                            className={`text-[11px] block leading-tight mt-0.5 ${
                              approvalMode === 'full' ? 'text-orange-600/90' : 'text-slate-500'
                            }`}
                          >
                            可不受限制地访问互联网和你电脑上的任何文件
                          </span>
                        </div>
                        {approvalMode === 'full' && (
                          <span className="material-symbols-outlined text-[17px] text-orange-600 shrink-0 mt-0.5">
                            check
                          </span>
                        )}
                      </div>
                    </div>
                    <p className="px-1 pt-2 mt-1 border-t border-slate-100 text-[10px] leading-tight text-slate-400">
                      审批由 Cortex 引擎实际执行；切换模式后下一条消息生效。
                    </p>
                  </div>
                )}
              </div>
            </div>

            {/* Right Area: Model & Reasoning Intensity + Mic + Send (Image 2 & 3) */}
            <div className="flex items-center gap-2">
              {/* Context Meter Button (Moved from TopBar) */}
              <SessionContextButton />

              {/* Model & Reasoning Intensity Pill Trigger */}
              <div className="relative" ref={popoverRef}>
                <button
                  onClick={() => {
                    setShowModelPopover(!showModelPopover);
                  }}
                  className={`flex items-center gap-1.5 px-3 py-1 rounded-full text-xs transition-all cursor-pointer ios-spring-press-subtle ${
                    !isModelConfigured
                      ? 'bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200/90 font-medium'
                      : showModelPopover
                      ? 'bg-slate-200 text-slate-900 font-semibold shadow-inner'
                      : 'bg-slate-100 hover:bg-slate-200/80 text-slate-700 font-medium'
                  }`}
                  title={!isModelConfigured ? '未配置可用模型，点击配置 API Key' : '切换模型与推理强度'}
                >
                  {!isModelConfigured && (
                    <span className="material-symbols-outlined text-[13px] text-amber-500">warning</span>
                  )}
                  <span>{selectedModel}</span>
                  <span
                    className={`font-semibold ${
                      reasoningLevel === 4
                        ? 'text-purple-600'
                        : reasoningLevel === 3
                        ? 'text-indigo-600'
                        : reasoningLevel === 2
                        ? 'text-blue-600'
                        : reasoningLevel === 1
                        ? 'text-sky-600'
                        : 'text-blue-500'
                    }`}
                  >
                    {reasoningLabels[reasoningLevel]}
                  </span>
                  <span className="material-symbols-outlined text-[14px] text-slate-400">
                    keyboard_arrow_down
                  </span>
                </button>

                {/* Popover: 1st Click = Reasoning Intensity Slider (Image 10), Click Red Box = Model Selection (Image 6) */}
                {showModelPopover && (
                  <div className="absolute bottom-11 right-0 w-[260px] bg-white rounded-2xl p-3 shadow-2xl border border-slate-200/90 z-50 ios-spring-pop-bottom select-none font-body">
                    {popoverView === 'reasoning' ? (
                      /* ====== View 1: Reasoning Intensity Popover (Image 1 & Image 2) ====== */
                      <div>
                        {/* Top Row: Center Pill (centered) + Reset on right (lightning bolt removed) */}
                        <div className="flex items-center justify-between">
                          {/* Placeholder to keep center pill perfectly centered */}
                          <div className="w-7 h-7" />

                          {/* Center: Reasoning Level on top (clean text), Model Name > in grey pill below (深色区域只在模型位置) */}
                          <div className="flex flex-col items-center justify-center select-none">
                            <span
                              className={`text-xs font-bold leading-tight pointer-events-none select-none transition-colors mb-1 ${
                                activeLevel === 4
                                  ? 'text-purple-600'
                                  : activeLevel === 3
                                  ? 'text-indigo-600'
                                  : activeLevel === 2
                                  ? 'text-blue-600'
                                  : activeLevel === 1
                                  ? 'text-sky-600'
                                  : 'text-blue-500'
                              }`}
                            >
                              {reasoningLabels[activeLevel]}
                            </span>
                            {/* ONLY THE MODEL BUTTON has the grey background (media_1794684242482_fdbe5463.png) */}
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setPopoverView('models');
                              }}
                              className="flex items-center gap-1 text-[11px] font-medium text-slate-700 hover:text-slate-900 bg-[#f4f4f5] hover:bg-[#ebebeb] px-2.5 py-1 rounded-lg transition-all cursor-pointer group shadow-2xs ios-spring-press-subtle"
                              title="点击切换模型"
                            >
                              <span>{selectedModel}</span>
                              <span className="material-symbols-outlined text-[13px] text-slate-400 group-hover:text-slate-600 transition-colors">
                                chevron_right
                              </span>
                            </button>
                          </div>

                          {/* Reset button */}
                          <button
                            type="button"
                            onClick={() => setReasoningLevel(0)}
                            className="w-7 h-7 rounded-lg hover:bg-slate-100 text-slate-400 hover:text-slate-700 flex items-center justify-center transition-all cursor-pointer ios-spring-press"
                            title="恢复默认轻度"
                          >
                            <span className="material-symbols-outlined text-[16px]">refresh</span>
                          </button>
                        </div>

                        {/* Animated & Flowing Slider Track with Mouse-Following Real-Time Dragging */}
                        <div
                          ref={trackRef}
                          onMouseDown={(e) => {
                            e.preventDefault();
                            setIsDragging(true);
                            updateDrag(e.clientX);
                          }}
                          className={`relative w-full h-7 bg-slate-200/90 rounded-full select-none mt-3 overflow-hidden shadow-inner ${
                            isDragging ? 'cursor-grabbing' : 'cursor-grab'
                          }`}
                        >
                          {/* Active Fill Track (GPU-Accelerated, Zero-Twitch, Continuous Natural Flow) */}
                          <div
                            style={{
                              width:
                                currentRatio >= 0.96
                                  ? '100%'
                                  : `calc(2px + ${currentRatio} * (100% - 28px) + 24px)`,
                              transition: isDragging
                                ? 'none'
                                : 'width 0.38s cubic-bezier(0.34, 1.56, 0.64, 1)',
                            }}
                            className="absolute left-0 top-0 bottom-0 rounded-full overflow-hidden pointer-events-none"
                          >
                            {/* Layer 1: Base Static Gradient (固定在全轨 236px 宽度上，随拖拽自然揭开全谱渐变：深蓝->电蓝->靛蓝->紫色) */}
                            <div
                              style={{
                                width: '236px',
                                minWidth: '236px',
                                background:
                                  'linear-gradient(90deg, #1d4ed8 0%, #2563eb 25%, #4f46e5 50%, #7c3aed 75%, #9333ea 100%)',
                              }}
                              className="absolute left-0 top-0 bottom-0 pointer-events-none"
                            />

                            {/* Layer 2: 最强强度 (Ultra) 专属 GPU 流动动效 (只有拉到最强时才淡入动效) */}
                            <div
                              style={{
                                opacity: ultraEffectOpacity,
                                transition: isDragging ? 'none' : 'opacity 0.35s ease',
                                width: '236px',
                                minWidth: '236px',
                              }}
                              className="absolute left-0 top-0 bottom-0 overflow-hidden pointer-events-none"
                            >
                              <div
                                style={{
                                  background:
                                    'linear-gradient(90deg, #1d4ed8 0%, #2563eb 8%, #4f46e5 17%, #7c3aed 25%, #9333ea 33%, #4f46e5 42%, #1d4ed8 50%, #2563eb 58%, #4f46e5 67%, #7c3aed 75%, #9333ea 83%, #4f46e5 92%, #1d4ed8 100%)',
                                  animationPlayState: ultraEffectOpacity > 0 ? 'running' : 'paused',
                                }}
                                className="gpu-fluid-wave"
                              />
                            </div>

                            {/* Layer 3: 最强强度 (Ultra) 专属 闪烁星芒浮动粒子 */}
                            <div
                              style={{
                                opacity: ultraEffectOpacity,
                                transition: isDragging ? 'none' : 'opacity 0.35s ease',
                                width: '236px',
                                minWidth: '236px',
                              }}
                              className="absolute left-0 top-0 bottom-0 pointer-events-none"
                            >
                              {starParticles.map((star, idx) => (
                                <div
                                  key={idx}
                                  style={{
                                    left: star.left,
                                    top: star.top,
                                    width: `${star.size}px`,
                                    height: `${star.size}px`,
                                    animation: `starTwinkleAndFloat ${star.duration} ease-in-out infinite ${star.delay}`,
                                    animationPlayState: ultraEffectOpacity > 0 ? 'running' : 'paused',
                                    boxShadow: star.glow
                                      ? '0 0 6px 2px rgba(255, 255, 255, 0.95)'
                                      : '0 0 2.5px 0.5px rgba(255, 255, 255, 0.6)',
                                  }}
                                  className="absolute rounded-full bg-white"
                                />
                              ))}
                            </div>
                          </div>

                          {/* 5 Stops Discrete Dots */}
                          {[0, 1, 2, 3, 4].map((step) => {
                            const stepRatio = step / 4;
                            const isCovered = Math.abs(currentRatio - stepRatio) < 0.08;
                            const isBeforeKnob = stepRatio < currentRatio;

                            return (
                              <div
                                key={step}
                                style={{
                                  left: `calc(14px + ${step} * ((100% - 28px) / 4))`,
                                }}
                                className={`absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-1.5 h-1.5 rounded-full transition-all duration-200 z-10 pointer-events-none ${
                                  isCovered
                                    ? 'opacity-0'
                                    : isBeforeKnob
                                    ? currentRatio >= 0.88
                                      ? 'opacity-0'
                                      : 'bg-white/80'
                                    : 'bg-slate-400/90 group-hover:bg-slate-500'
                                }`}
                              />
                            );
                          })}

                          {/* White Circular Sliding Knob (Mouse Follows Real-Time on Drag, Spring Snaps on Release) */}
                          <div
                            style={{
                              left: `calc(2px + ${currentRatio} * (100% - 28px))`,
                              transition: isDragging
                                ? 'none'
                                : 'left 0.38s cubic-bezier(0.34, 1.56, 0.64, 1), transform 0.2s cubic-bezier(0.34, 1.56, 0.64, 1), box-shadow 0.25s ease',
                              transform: isDragging ? 'scale(1.18)' : 'scale(1)',
                            }}
                            className={`absolute top-[2px] w-6 h-6 rounded-full bg-white border border-slate-100 z-20 pointer-events-none transition-transform ${
                              isDragging
                                ? 'shadow-[0_4px_16px_rgba(0,0,0,0.35)] ring-2 ring-blue-500/25'
                                : currentRatio >= 0.88
                                ? 'shadow-[0_2px_12px_rgba(147,51,234,0.4)]'
                                : 'shadow-[0_2px_8px_rgba(0,0,0,0.2)]'
                            }`}
                          />
                        </div>
                      </div>
                    ) : (
                      /* ====== View 2: Model Selection View (Image 6: media_1794682617637_c0615117.png) ====== */
                      <div>
                        {/* Header with Back button */}
                        <div className="flex items-center justify-between pb-2 mb-2 border-b border-slate-100">
                          <button
                            onClick={() => setPopoverView('reasoning')}
                            className="flex items-center gap-1 text-xs text-slate-600 hover:text-slate-900 transition-colors cursor-pointer -ml-1 px-1.5 py-0.5 rounded-lg hover:bg-slate-100"
                            title="返回"
                          >
                            <span className="material-symbols-outlined text-[15px]">arrow_back</span>
                            <span className="font-semibold text-slate-800">模型</span>
                          </button>
                        </div>

                        {/* Model List */}
                        <div className="space-y-1 max-h-56 overflow-y-auto no-scrollbar">
                          {models.length === 0 ? (
                            <div className="py-6 px-3 text-center text-slate-400">
                              <span className="material-symbols-outlined text-[24px] text-slate-300 mb-1">
                                psychology
                              </span>
                              <p className="text-xs text-slate-500">暂无可用模型</p>
                            </div>
                          ) : (
                            models.map((m) => {
                            const isSelected = activeModel?.id === m.id;
                            const isReady = m.isConfigured;

                            return (
                              <div
                                key={m.id}
                                onClick={() => {
                                  if (isReady) {
                                    setDefaultModel(m.id);
                                    setPopoverView('reasoning');
                                  } else {
                                    setSettingsActiveTab('tab-models');
                                    setSettingsOpen(true);
                                    setShowModelPopover(false);
                                  }
                                }}
                                className={`flex items-center justify-between px-2.5 py-2 rounded-xl text-xs cursor-pointer transition-colors ${
                                  isSelected
                                    ? 'bg-slate-100 text-slate-900 font-semibold'
                                    : 'hover:bg-slate-50 text-slate-700'
                                }`}
                              >
                                <div className="flex flex-col min-w-0 text-left">
                                  <div className="flex items-center gap-1.5">
                                    <span className="truncate">{m.name}</span>
                                    {!isReady && (
                                      <span className="text-[9px] px-1.5 py-0.2 rounded bg-amber-50 text-amber-600 font-medium border border-amber-200">
                                        待配置 Key
                                      </span>
                                    )}
                                  </div>
                                  <span className="text-[10px] text-slate-400 capitalize">
                                    {m.provider} · {m.contextWindow}
                                  </span>
                                </div>
                                {isSelected ? (
                                  <span className="material-symbols-outlined text-[16px] text-blue-600">
                                    check
                                  </span>
                                ) : !isReady ? (
                                  <span className="material-symbols-outlined text-[14px] text-slate-400 hover:text-blue-600">
                                    settings
                                  </span>
                                ) : null}
                              </div>
                            );
                          })
                        )}
                        </div>

                        {/* Direct Setup Button */}
                        <button
                          onClick={() => {
                            setSettingsActiveTab('tab-models');
                            setSettingsOpen(true);
                            setShowModelPopover(false);
                          }}
                          className="w-full mt-2.5 py-2 px-3 rounded-xl bg-blue-50 hover:bg-blue-100 text-blue-600 text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer ios-spring-press-subtle"
                        >
                          <span className="material-symbols-outlined text-[15px]">add</span>
                          <span>添加新模型</span>
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Send Button / Stop Button */}
              {isStreaming ? (
                <button
                  onClick={stopStreaming}
                  className="w-7 h-7 rounded-full bg-slate-900 hover:bg-slate-800 text-white flex items-center justify-center shadow-xs cursor-pointer ios-spring-press"
                  title="停止"
                >
                  <span className="material-symbols-outlined text-[15px]">stop</span>
                </button>
              ) : (
                <button
                  onClick={() => handleSubmit()}
                  disabled={!inputVal.trim() && draftAttachments.length === 0}
                  className={`w-7 h-7 rounded-full flex items-center justify-center transition-all ${
                    inputVal.trim() || draftAttachments.length > 0
                      ? 'bg-blue-600 hover:bg-blue-500 text-white shadow-xs cursor-pointer ios-spring-press'
                      : 'bg-slate-200 text-slate-400 cursor-not-allowed shadow-none'
                  }`}
                  title="发送"
                >
                  <span className="material-symbols-outlined text-[16px]">arrow_upward</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default FloatingInput;
