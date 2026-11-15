import React, { useState } from 'react';
import { ToolCall } from '../../types';

export const ToolCard: React.FC<{ toolCall: ToolCall }> = ({ toolCall }) => {
  const [isOpen, setIsOpen] = useState(true);

  return (
    <div className="mb-3 rounded-2xl liquid-glass-subtle border border-white/70 overflow-hidden shadow-sm">
      <div
        onClick={() => setIsOpen(!isOpen)}
        className="px-3.5 py-2 bg-white/40 border-b border-white/40 flex items-center justify-between cursor-pointer hover:bg-white/60 transition-colors"
      >
        <div className="flex items-center gap-2 text-xs font-semibold text-slate-700">
          <span className="material-symbols-outlined text-[17px] text-blue-600">
            terminal
          </span>
          <span>工具执行: {toolCall.name}</span>
          {toolCall.status === 'running' && (
            <span className="flex items-center gap-1 text-[10px] font-normal text-blue-600 animate-pulse bg-blue-50 px-2 py-0.5 rounded-full">
              <span className="w-1.5 h-1.5 rounded-full bg-blue-600 animate-ping" />
              运行中
            </span>
          )}
          {toolCall.status === 'completed' && (
            <span className="text-[10px] font-normal text-emerald-600 bg-emerald-50 px-2 py-0.5 rounded-full">
              ✓ 执行完成 {toolCall.durationMs ? `(${toolCall.durationMs}ms)` : ''}
            </span>
          )}
        </div>
        <span
          className={`material-symbols-outlined text-[16px] text-slate-400 transition-transform ${
            isOpen ? 'rotate-180' : ''
          }`}
        >
          expand_more
        </span>
      </div>

      {isOpen && (
        <div className="p-3 bg-slate-900/90 text-slate-100 font-mono text-[11px] leading-relaxed overflow-x-auto select-text">
          {toolCall.command && (
            <div className="text-emerald-400 mb-1.5 flex items-center gap-1.5">
              <span className="text-slate-500">$</span>
              <span>{toolCall.command}</span>
            </div>
          )}
          {toolCall.output ? (
            <div className="text-slate-300 whitespace-pre-wrap">{toolCall.output}</div>
          ) : (
            <div className="text-slate-500 italic">正在等待命令返回...</div>
          )}
        </div>
      )}
    </div>
  );
};
