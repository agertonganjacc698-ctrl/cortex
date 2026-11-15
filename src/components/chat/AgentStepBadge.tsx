import React, { useState } from 'react';

interface AgentStepBadgeProps {
  icon?: string;
  label: string;
  detail?: string;
  status?: 'completed' | 'running' | 'failed';
}

export const AgentStepBadge: React.FC<AgentStepBadgeProps> = ({
  icon = 'terminal',
  label,
  detail,
  status = 'completed',
}) => {
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="my-1 text-xs">
      <div
        onClick={() => detail && setExpanded(!expanded)}
        className={`inline-flex items-center gap-2 py-1 px-2.5 rounded-lg text-[11px] font-medium transition-all ${
          detail ? 'cursor-pointer hover:bg-slate-100/90 ios-spring-press-subtle' : ''
        } text-slate-600 bg-slate-100/60 border border-slate-200/60 shadow-2xs`}
      >
        <span
          className={`material-symbols-outlined text-[15px] ${
            status === 'running' ? 'animate-spin text-blue-500' : 'text-slate-500'
          }`}
        >
          {status === 'running' ? 'progress_activity' : icon}
        </span>
        <span>{label}</span>
        {detail && (
          <span
            className={`material-symbols-outlined text-[14px] text-slate-400 transition-transform duration-200 ${
              expanded ? 'rotate-180' : ''
            }`}
          >
            expand_more
          </span>
        )}
      </div>

      {expanded && detail && (
        <div className="mt-1.5 p-3 rounded-xl bg-slate-900 text-slate-200 font-mono text-[11px] leading-relaxed overflow-x-auto shadow-inner select-text animate-in fade-in zoom-in-95 duration-150">
          <pre>{detail}</pre>
        </div>
      )}
    </div>
  );
};
