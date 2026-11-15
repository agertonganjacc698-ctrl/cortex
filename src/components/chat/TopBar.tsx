import React from 'react';
import { useChatStore } from '../../store/useChatStore';
import { handleWindowDrag, handleWindowDoubleClick } from '../../lib/windowDrag';

export const TopBar: React.FC = () => {
  const { getActiveSession } = useChatStore();
  const activeSession = getActiveSession();

  return (
    <div
      data-tauri-drag-region
      onMouseDown={handleWindowDrag}
      onDoubleClick={handleWindowDoubleClick}
      className="w-full z-20 h-11 flex items-center justify-between px-6 border-b border-slate-200/60 bg-white/50 backdrop-blur-md select-none text-slate-700 shrink-0 cursor-default"
    >
      {/* Left: Session Title */}
      <div className="flex items-center gap-2 pointer-events-none" data-tauri-drag-region>
        <span className="text-xs font-semibold text-slate-800 tracking-tight">
          {activeSession ? activeSession.title : '新对话'}
        </span>
      </div>

      {/* Right area */}
      <div className="flex items-center gap-2 pointer-events-auto" />
    </div>
  );
};

export default TopBar;
