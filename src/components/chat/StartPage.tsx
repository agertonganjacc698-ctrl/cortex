import React from 'react';
import { useChatStore } from '../../store/useChatStore';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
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
  const { setDraftPrompt } = useChatStore();
  const { projectName } = useWorkspaceStore();

  const handleSelectStarter = (starter: StarterItem) => {
    if (setDraftPrompt) {
      setDraftPrompt(starter.prompt);
    }
  };

  const handleQuickRun = (e: React.MouseEvent, starter: StarterItem) => {
    e.stopPropagation();
    cortexEngine.sendPrompt(starter.prompt, [], 0);
  };

  return (
    <div className="flex-1 flex flex-col items-center justify-center px-4 py-8 max-w-2xl mx-auto w-full select-none animate-in fade-in zoom-in-95 duration-300">
      {/* 1. Center Hero Icon with Tahoe Liquid Glow */}
      <div className="relative mb-4 flex items-center justify-center">
        <div className="absolute w-24 h-24 rounded-full bg-gradient-to-tr from-blue-500/20 via-indigo-500/15 to-purple-500/20 blur-2xl pointer-events-none" />

        <div className="relative w-14 h-14 rounded-2xl liquid-glass border border-white/80 shadow-[0_6px_20px_rgba(37,99,235,0.15)] flex items-center justify-center">
          <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-blue-600 via-indigo-600 to-purple-600 flex items-center justify-center shadow-inner text-white">
            <span className="material-symbols-outlined text-[24px]">
              neurology
            </span>
          </div>
          <div className="absolute -bottom-0.5 -right-0.5 w-3.5 h-3.5 rounded-full bg-white flex items-center justify-center shadow-2xs">
            <div className="w-2 h-2 rounded-full bg-emerald-500" />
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
            onClick={() => handleSelectStarter(item)}
            className="group relative p-3 rounded-2xl bg-white/75 hover:bg-white border border-slate-200/70 hover:border-blue-400/50 shadow-2xs hover:shadow-sm transition-all duration-200 cursor-pointer ios-spring-card flex items-center justify-between gap-3"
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
              className="w-6 h-6 rounded-lg hover:bg-blue-50 text-slate-400 hover:text-blue-600 flex items-center justify-center transition-all cursor-pointer opacity-0 group-hover:opacity-100 shrink-0"
              title="立即执行"
            >
              <span className="material-symbols-outlined text-[15px]">
                arrow_forward
              </span>
            </button>
          </div>
        ))}
      </div>

      {/* 4. Active Workspace Pill */}
      <div className="mt-6 flex items-center gap-2 px-3 py-1 rounded-full bg-slate-100/70 border border-slate-200/50 text-[11px] text-slate-500">
        <span className="material-symbols-outlined text-[13px] text-blue-500">
          folder_open
        </span>
        <span className="font-medium text-slate-700">{projectName}</span>
        <span className="w-1 h-1 rounded-full bg-emerald-500" />
      </div>
    </div>
  );
};

export default StartPage;
