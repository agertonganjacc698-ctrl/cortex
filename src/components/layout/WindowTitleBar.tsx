import React from 'react';
import { useChatStore } from '../../store/useChatStore';
import { useUIStore } from '../../store/useUIStore';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { handleWindowDrag, handleWindowDoubleClick } from '../../lib/windowDrag';

export const WindowTitleBar: React.FC = () => {
  const { getActiveSession, sessions, activeSessionId, setActiveSession } = useChatStore();
  const { isRightPanelOpen, toggleRightPanel } = useWorkspaceStore();
  const { toggleDrawer } = useUIStore();

  const activeSession = getActiveSession();
  const visibleSessions = sessions.filter((session) => !session.isArchived);
  const currentIndex = visibleSessions.findIndex((session) => session.id === activeSessionId);
  const canGoBack = currentIndex > 0;
  const canGoForward = currentIndex >= 0 && currentIndex < visibleSessions.length - 1;

  const goBack = () => {
    if (canGoBack) setActiveSession(visibleSessions[currentIndex - 1].id);
  };
  const goForward = () => {
    if (canGoForward) setActiveSession(visibleSessions[currentIndex + 1].id);
  };

  return (
    <header
      data-tauri-drag-region
      onMouseDown={handleWindowDrag}
      onDoubleClick={handleWindowDoubleClick}
      className="relative w-full z-40 h-10 flex items-center justify-between border-b border-slate-200/60 bg-white/50 backdrop-blur-xl px-3 select-none text-slate-700 shrink-0 font-body cursor-default"
    >
      {/* Left Region: Dedicated macOS traffic lights clearance (pl-20) + Navigation Arrows */}
      <div className="flex items-center gap-1.5 pl-20" data-tauri-drag-region>
        <button
          onClick={goBack}
          disabled={!canGoBack}
          className="w-6 h-6 rounded-md hover:bg-slate-200/60 text-slate-400 hover:text-slate-700 flex items-center justify-center transition-colors disabled:opacity-30 cursor-pointer"
          title="上一个会话"
        >
          <span className="material-symbols-outlined text-[15px]">arrow_back</span>
        </button>
        <button
          onClick={goForward}
          disabled={!canGoForward}
          className="w-6 h-6 rounded-md hover:bg-slate-200/60 text-slate-400 hover:text-slate-700 flex items-center justify-center transition-colors disabled:opacity-30 cursor-pointer"
          title="下一个会话"
        >
          <span className="material-symbols-outlined text-[15px]">arrow_forward</span>
        </button>
      </div>

      {/* Center Region: Strictly Centered Document / Task Title (Draggable) */}
      <div
        data-tauri-drag-region
        className="absolute left-1/2 -translate-x-1/2 flex items-center gap-1.5 truncate max-w-md pointer-events-none select-none"
      >
        <span className="material-symbols-outlined text-[15px] text-slate-400">
          description
        </span>
        <span className="text-xs font-semibold text-slate-700 tracking-tight truncate">
          {activeSession ? activeSession.title : '新对话'}
        </span>
      </div>

      {/* Right Region: Panel View Toggles & Workspace Layout Actions */}
      <div className="flex items-center gap-1" data-tauri-drag-region>
        <button
          onClick={toggleRightPanel}
          className={`w-6 h-6 rounded-md flex items-center justify-center transition-colors cursor-pointer ${
            isRightPanelOpen
              ? 'bg-slate-200/90 text-blue-600 font-medium shadow-inner'
              : 'hover:bg-slate-200/60 text-slate-400 hover:text-slate-700'
          }`}
          title="切换右侧工作区面板"
        >
          <span className="material-symbols-outlined text-[15px]">dock_to_right</span>
        </button>

        <button
          onClick={toggleDrawer}
          className="w-6 h-6 rounded-md hover:bg-slate-200/60 text-slate-400 hover:text-slate-700 flex items-center justify-center transition-colors cursor-pointer"
          title="打开执行详情"
        >
          <span className="material-symbols-outlined text-[15px]">splitscreen</span>
        </button>
      </div>
    </header>
  );
};

export default WindowTitleBar;
