import React from 'react';
import { useUIStore } from '../../store/useUIStore';
import { cortexEngine } from '../../lib/cortexEngine';

/**
 * Modal shown when Cortex's approval extension asks before running a tool.
 * The agent stays paused until the user answers.
 */
export const ApprovalDialog: React.FC = () => {
  const { pendingApprovals } = useUIStore();
  const request = pendingApprovals[0];
  if (!request) return null;

  const answer = (approved: boolean) => cortexEngine.respondApproval(request.id, approved);

  return (
    <div className="fixed inset-0 z-[130] flex items-center justify-center font-body select-none">
      <div className="absolute inset-0 bg-slate-900/30 backdrop-blur-md" />
      <div className="relative z-50 w-[460px] max-w-[90vw] liquid-glass-extreme rounded-3xl border border-white/80 shadow-2xl p-6 space-y-4 animate-in fade-in zoom-in-95 duration-150">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-2xl bg-amber-50 border border-amber-200 flex items-center justify-center text-amber-600 shrink-0">
            <span className="material-symbols-outlined text-[22px]">verified_user</span>
          </div>
          <div className="min-w-0">
            <h3 className="text-sm font-bold text-slate-800">{request.title}</h3>
            <p className="text-[11px] text-slate-500 mt-1">
              工具调用已暂停，等待你的批准。
            </p>
          </div>
        </div>

        {request.message && (
          <pre className="max-h-56 overflow-auto rounded-xl bg-slate-900 text-slate-100 text-[11px] leading-relaxed p-3 font-mono whitespace-pre-wrap break-all">
            {request.message}
          </pre>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <button
            onClick={() => answer(false)}
            className="px-4 py-1.5 rounded-xl text-xs font-semibold text-slate-600 hover:bg-white/70 border border-white/80 transition-colors cursor-pointer"
          >
            拒绝
          </button>
          <button
            onClick={() => answer(true)}
            className="px-4 py-1.5 rounded-xl text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white shadow-sm transition-colors cursor-pointer"
          >
            允许
          </button>
        </div>
      </div>
    </div>
  );
};

export default ApprovalDialog;
