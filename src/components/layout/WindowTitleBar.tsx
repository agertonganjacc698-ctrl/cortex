import React, { useMemo } from 'react';
import { useChatStore } from '../../store/useChatStore';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { useUIStore } from '../../store/useUIStore';
import { handleWindowDrag, handleWindowDoubleClick } from '../../lib/windowDrag';

export const WindowTitleBar: React.FC = () => {
  const isBotsOpen = useUIStore((state) => state.isBotsOpen);
  const activeSessionId = useChatStore((state) => state.activeSessionId);
  const setActiveSession = useChatStore((state) => state.setActiveSession);
  const activeSessionTitle = useChatStore(
    (state) => state.sessions.find((session) => session.id === state.activeSessionId)?.title
  );
  const sessionNavKey = useChatStore((state) =>
    state.sessions
      .map((session) => `${session.id}:${session.title}:${session.isArchived ? 1 : 0}`)
      .join('|')
  );
  const sessions = useMemo(
    () =>
      useChatStore.getState().sessions.map((session) => ({
        id: session.id,
        title: session.title,
        isArchived: session.isArchived,
      })),
    [sessionNavKey]
  );
  const {
    isRightPanelOpen,
    toggleRightPanel,
    isRightPanelMaximized,
    setRightPanelMaximized,
  } = useWorkspaceStore();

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
      className="relative w-full z-40 h-10 flex items-center justify-between border-b border-slate-200/70 bg-white/75 px-3 select-none text-slate-700 shrink-0 font-body cursor-default"
    >
      {/* Left Region: Dedicated macOS traffic lights clearance (pl-20) + Navigation Arrows */}
      <div className="flex items-center gap-1.5 pl-20" data-tauri-drag-region>
        <button
          onClick={goBack}
          disabled={isBotsOpen || !canGoBack}
          className="w-6 h-6 rounded-md hover:bg-slate-200/60 text-slate-400 hover:text-slate-700 flex items-center justify-center transition-colors disabled:opacity-30 cursor-pointer"
          title="上一个会话"
        >
          <span className="material-symbols-outlined text-[15px]">arrow_back</span>
        </button>
        <button
          onClick={goForward}
          disabled={isBotsOpen || !canGoForward}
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
          {isBotsOpen ? 'Bots' : activeSessionTitle || '新对话'}
        </span>
      </div>

      {/* Right Region: Panel View Toggles & Workspace Layout Actions */}
      <div className="flex items-center gap-1" data-tauri-drag-region>
        <button
          disabled={isBotsOpen}
          onClick={() => {
            if (isRightPanelMaximized) {
              setRightPanelMaximized(false);
            }
            toggleRightPanel();
          }}
          className={`w-6 h-6 rounded-md flex items-center justify-center transition-colors cursor-pointer disabled:cursor-default disabled:opacity-30 ${
            isRightPanelOpen
              ? 'bg-slate-200/90 text-blue-600 font-medium shadow-inner'
              : 'hover:bg-slate-200/60 text-slate-400 hover:text-slate-700'
          }`}
          title="切换右侧工作区面板"
        >
          <span className="material-symbols-outlined text-[15px]">dock_to_right</span>
        </button>

      </div>
    </header>
  );
};

export default WindowTitleBar;
