import React from 'react';
import { useChatStore } from '../../store/useChatStore';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { useSettingsStore } from '../../store/useSettingsStore';
import { cortexEngine } from '../../lib/cortexEngine';

interface StarterItem {
  id: string;
  icon: string;
  iconColor: string;
  title: string;
  prompt: string;
}

const STARTERS: StarterItem[] = [
  {
    id: 'starter-arch',
    icon: 'code_blocks',
    iconColor: 'text-blue-500',
    title: '分析工程架构与模块规范',
    prompt: '请分析当前工程的架构与核心依赖，指出代码规范与潜在优化点。',
  },
  {
    id: 'starter-build',
    icon: 'terminal',
    iconColor: 'text-emerald-500',
    title: '执行本地构建与测试检查',
    prompt: '请在沙盒中执行当前工程的构建命令，并检查是否有任何编译或类型错误。',
  },
  {
    id: 'starter-ui',
    icon: 'palette',
    iconColor: 'text-purple-500',
    title: '精修前端视觉与交互体验',
    prompt: '为当前工程设计或优化前端组件与交互体验。',
  },
  {
    id: 'starter-debug',
    icon: 'psychology',
    iconColor: 'text-amber-500',
    title: '排查运行时异常与潜在 Bug',
    prompt: '深入排查工程中潜在的运行时异常与状态竞争问题，并给出完整的修复方案。',
  },
];

export const StartPage: React.FC = () => {
  const setDraftPrompt = useChatStore((s) => s.setDraftPrompt);
  const activeProjectId = useChatStore(
    (s) => s.sessions.find((session) => session.id === s.activeSessionId)?.projectId
  );
  const projects = useWorkspaceStore((s) => s.projects);
  const isCoreConnected = useSettingsStore((s) => s.coreBridge.isConnected);
  const activeProjectName =
    (activeProjectId
      ? projects.find((project) => project.id === activeProjectId)?.name
      : '') || '';

  const handleSelectStarter = (starter: StarterItem) => {
    if (setDraftPrompt) {
      setDraftPrompt(starter.prompt);
    }
  };

  const handleQuickRun = (e: React.MouseEvent, starter: StarterItem) => {
    e.stopPropagation();
    const settings = useSettingsStore.getState();
    const reasoningLevel = settings.reasoningLevel ?? 1;
    const activeModel =
      settings.models.find((m) => m.isDefault && m.enabled && m.isConfigured) ||
      settings.models.find((m) => m.enabled && m.isConfigured);
    const levels =
      activeModel?.thinkingLevels && activeModel.thinkingLevels.length > 0
        ? activeModel.thinkingLevels
        : activeModel?.reasoning
          ? ['low', 'medium', 'high', 'max']
          : ['off'];
    const clampedLevel = Math.min(Math.max(0, reasoningLevel), levels.length - 1);
    const thinkingLevel = levels[clampedLevel] || 'low';
    void cortexEngine.sendPrompt(starter.prompt, [], clampedLevel, { thinkingLevel });
  };

  return (
    <div className="flex-1 flex flex-col items-center justify-center px-4 py-8 max-w-2xl mx-auto w-full select-none animate-in fade-in zoom-in-95 duration-300">
      {/* 1. Center Hero Icon with Tahoe Liquid Glow */}
      <div className="relative mb-4 flex items-center justify-center">
        <div className="absolute w-24 h-24 rounded-full bg-gradient-to-tr from-blue-500/20 via-indigo-500/15 to-purple-500/20 blur-2xl pointer-events-none" />

        <div className="relative w-14 h-14 rounded-2xl liquid-glass border border-white/80 shadow-[0_6px_20px_rgba(37,99,235,0.15)] flex items-center justify-center">
          <img
            src="/cortex-logo.png"
            alt="Cortex"
            className="w-11 h-11 rounded-xl object-contain drop-shadow-sm"
          />
          <div
            className="absolute -bottom-0.5 -right-0.5 w-3.5 h-3.5 rounded-full bg-white flex items-center justify-center shadow-2xs"
            title={isCoreConnected ? '核心服务已连接' : '正在连接核心服务'}
          >
            <div
              className={`w-2 h-2 rounded-full ${
                isCoreConnected ? 'bg-emerald-500' : 'bg-amber-400 animate-pulse'
              }`}
            />
          </div>
        </div>
      </div>

      {/* 2. Hero Title - Clean, no redundant marketing subtitle */}
      <h1 className="text-xl font-bold tracking-tight text-slate-800 text-center">
        今天有什么我可以协助你的？
      </h1>

      {/* 3. Starter Cards Grid (2x2) - Layout explains itself */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 w-full mt-6">
        {STARTERS.map((item) => (
          <div
            key={item.id}
            role="button"
            tabIndex={0}
            onClick={() => handleSelectStarter(item)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                handleSelectStarter(item);
              }
            }}
            className="group relative p-3 rounded-2xl bg-white/75 hover:bg-white border border-slate-200/70 hover:border-blue-400/50 shadow-2xs hover:shadow-sm transition-all duration-200 cursor-pointer ios-spring-card flex items-center justify-between gap-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/35"
          >
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded-xl bg-slate-100 flex items-center justify-center shrink-0 group-hover:scale-105 transition-transform duration-200">
                <span className={`material-symbols-outlined text-[18px] ${item.iconColor}`}>
                  {item.icon}
                </span>
              </div>
              <span className="text-xs font-semibold text-slate-800 tracking-tight group-hover:text-blue-600 transition-colors truncate">
                {item.title}
              </span>
            </div>

            <button
              type="button"
              onClick={(e) => handleQuickRun(e, item)}
              aria-label={`立即执行：${item.title}`}
              className="w-7 h-7 rounded-lg hover:bg-blue-50 text-slate-400 hover:text-blue-600 flex items-center justify-center transition-all cursor-pointer opacity-45 group-hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/35 shrink-0"
              title="立即执行"
            >
              <span className="material-symbols-outlined text-[15px]">
                arrow_forward
              </span>
            </button>
          </div>
        ))}
      </div>

      {/* 4. Active Project Pill (only rendered when this chat belongs to a project) */}
      {activeProjectName && (
        <div className="mt-6 flex items-center gap-2 px-3 py-1 rounded-full bg-slate-100/70 border border-slate-200/50 text-[11px] text-slate-500">
          <span className="material-symbols-outlined text-[13px] text-blue-500">
            folder_open
          </span>
          <span className="font-medium text-slate-700">{activeProjectName}</span>
          <span
            className={`w-1.5 h-1.5 rounded-full ${
              isCoreConnected ? 'bg-emerald-500' : 'bg-amber-400'
            }`}
          />
        </div>
      )}
    </div>
  );
};

export default StartPage;
