import React, { useState, useRef, useEffect } from 'react';
import { useChatStore } from '../../store/useChatStore';
import { useSettingsStore } from '../../store/useSettingsStore';
import { cortexEngine } from '../../lib/cortexEngine';

interface SessionStats {
  sessionId?: string;
  userMessages?: number;
  assistantMessages?: number;
  toolCalls?: number;
  tokens?: {
    input?: number;
    output?: number;
    total?: number;
  };
  cost?: number;
  contextUsage?: {
    tokens: number | null;
    contextWindow: number;
    percent: number | null;
  };
}

const ContextRing: React.FC<{ percent: number; active: boolean }> = ({ percent, active }) => {
  const radius = 6.5;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference - (Math.min(100, Math.max(0, percent)) / 100) * circumference;
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" className="shrink-0">
      <defs>
        <linearGradient id="ctx-grad" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#3b82f6" />
          <stop offset="100%" stopColor="#8b5cf6" />
        </linearGradient>
      </defs>
      <circle cx="8" cy="8" r={radius} fill="none" stroke="#e2e8f0" strokeWidth="2.2" />
      <circle
        cx="8"
        cy="8"
        r={radius}
        fill="none"
        stroke={active ? 'url(#ctx-grad)' : '#cbd5e1'}
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={offset}
        transform="rotate(-90 8 8)"
        className="transition-all duration-500"
      />
    </svg>
  );
};

export const SessionContextButton: React.FC = () => {
  const { isStreaming } = useChatStore();
  const messageCount = useChatStore(
    (s) => s.sessions.find((session) => session.id === s.activeSessionId)?.messages.length ?? 0
  );
  const activeModel = useSettingsStore(
    (s) =>
      s.models.find((m) => m.isDefault && m.enabled && m.isConfigured) ||
      s.models.find((m) => m.isConfigured && m.enabled)
  );

  const [stats, setStats] = useState<SessionStats | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [exportPath, setExportPath] = useState<string | null>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const refresh = async () => {
    try {
      setStats(await cortexEngine.getSessionStats());
    } catch {
      // No live Cortex engine process yet (before the first prompt).
    }
  };

  useEffect(() => {
    if (!isStreaming) void refresh();
  }, [isStreaming, messageCount]);

  useEffect(() => {
    if (!open) return;
    void refresh();
    const timer = setInterval(refresh, 5000);
    return () => clearInterval(timer);
  }, [open]);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    if (open) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [open]);

  const percent = Number(stats?.contextUsage?.percent ?? 0);
  const contextTokens = stats?.contextUsage?.tokens;
  const contextWindow = stats?.contextUsage?.contextWindow;

  const run = async (
    name: string,
    action: () => Promise<any>,
    message: (result: any) => string
  ) => {
    setBusy(name);
    setNotice(null);
    setExportPath(null);
    try {
      const result = await action();
      setNotice(message(result));
      await refresh();
    } catch (err: any) {
      setNotice(err?.message || '操作失败');
    } finally {
      setBusy(null);
    }
  };

  const openExport = async () => {
    if (!exportPath) return;
    try {
      await fetch('http://127.0.0.1:8765/api/open-finder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: exportPath }),
      });
    } catch {}
  };

  return (
    <div className="relative" ref={popoverRef}>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className={`flex items-center gap-1.5 pl-2 pr-2.5 py-1 rounded-full text-xs font-medium border transition-all cursor-pointer select-none ios-spring-press-subtle ${
          open
            ? 'bg-slate-200/90 text-slate-900 border-slate-300 shadow-inner'
            : 'border-slate-200/80 bg-white/75 hover:bg-white text-slate-700 hover:text-slate-900 shadow-2xs'
        }`}
        title="点击查看会话上下文用量"
      >
        <ContextRing percent={percent} active={Boolean(stats?.contextUsage)} />
        <span>
          {stats?.contextUsage && stats.contextUsage.percent != null
            ? `上下文 ${Number(stats.contextUsage.percent).toFixed(2)}%`
            : '上下文 —'}
        </span>
      </button>

      {/* Popover attached directly above button (similar to Model options popover) */}
      {open && (
        <div className="absolute bottom-11 right-0 w-[290px] bg-white rounded-2xl p-3.5 shadow-2xl border border-slate-200/90 z-50 ios-spring-pop-bottom select-none font-body animate-in fade-in zoom-in-95 duration-150">
          {/* Header */}
          <div className="flex items-center justify-between pb-2 border-b border-slate-100">
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="material-symbols-outlined text-[16px] text-blue-600">
                data_usage
              </span>
              <span className="text-xs font-bold text-slate-800">
                上下文
              </span>
            </div>
            <span className="text-[10px] text-slate-400 font-mono">
              {stats?.contextUsage ? `${percent.toFixed(2)}%` : '—'}
            </span>
          </div>

          {/* Context progress bar */}
          <div className="mt-2.5 p-2 rounded-xl bg-slate-50 border border-slate-100/90">
            <div className="flex items-center justify-between text-[10px] text-slate-500 mb-1.5">
              <span>使用量</span>
              <span className="font-mono font-semibold text-slate-700">
                {contextTokens != null && contextWindow
                  ? `${Number(contextTokens).toLocaleString()} / ${Number(contextWindow).toLocaleString()}`
                  : contextWindow
                    ? `— / ${Number(contextWindow).toLocaleString()}`
                    : '—'}
              </span>
            </div>
            <div className="h-1.5 rounded-full bg-slate-200/80 overflow-hidden">
              <div
                className="h-full rounded-full bg-gradient-to-r from-blue-500 to-indigo-600 transition-all duration-500"
                style={{ width: `${Math.min(100, Math.max(0, percent))}%` }}
              />
            </div>
          </div>

          {/* Stats 2x2 grid */}
          <div className="grid grid-cols-2 gap-1.5 mt-2 text-[10px]">
            <div className="rounded-lg bg-slate-50/80 border border-slate-100 p-2">
              <span className="text-slate-400 block text-[9px]">消息</span>
              <span className="text-xs font-bold text-slate-700 font-mono">
                {(stats?.userMessages || 0) + (stats?.assistantMessages || 0)}
              </span>
            </div>
            <div className="rounded-lg bg-slate-50/80 border border-slate-100 p-2">
              <span className="text-slate-400 block text-[9px]">工具调用</span>
              <span className="text-xs font-bold text-slate-700 font-mono">
                {stats?.toolCalls || 0}
              </span>
            </div>
            <div className="rounded-lg bg-slate-50/80 border border-slate-100 p-2">
              <span className="text-slate-400 block text-[9px]">Tokens</span>
              <span className="text-xs font-bold text-slate-700 font-mono">
                {Number(stats?.tokens?.total || 0).toLocaleString()}
              </span>
            </div>
            <div className="rounded-lg bg-slate-50/80 border border-slate-100 p-2">
              <span className="text-slate-400 block text-[9px]">费用</span>
              <span className="text-xs font-bold text-slate-700 font-mono">
                ${Number(stats?.cost || 0).toFixed(4)}
              </span>
            </div>
          </div>

          {/* Actions */}
          <div className="mt-2.5 pt-2 border-t border-slate-100 flex items-center gap-1.5">
            <button
              onClick={() => run('compact', () => cortexEngine.compactSession(), () => '已压缩')}
              disabled={busy !== null || !stats}
              className="flex-1 py-1 px-1.5 rounded-lg bg-slate-100 hover:bg-slate-200/80 text-[10px] font-semibold text-slate-700 disabled:opacity-40 cursor-pointer transition-colors text-center"
            >
              {busy === 'compact' ? '压缩中...' : '压缩'}
            </button>
            <button
              onClick={() =>
                run(
                  'export',
                  () => cortexEngine.exportSessionHtml(),
                  (result) => {
                    setExportPath(result?.path || null);
                    return result?.path ? `已导出：${result.path}` : '已导出';
                  }
                )
              }
              disabled={busy !== null || !stats}
              className="flex-1 py-1 px-1.5 rounded-lg bg-slate-100 hover:bg-slate-200/80 text-[10px] font-semibold text-slate-700 disabled:opacity-40 cursor-pointer transition-colors text-center"
            >
              {busy === 'export' ? '导出中...' : '导出'}
            </button>
            <button
              onClick={() =>
                run(
                  'new',
                  () => cortexEngine.newPiSession(),
                  () => '已重置'
                )
              }
              disabled={busy !== null || !stats}
              className="flex-1 py-1 px-1.5 rounded-lg bg-rose-50 hover:bg-rose-100 text-[10px] font-semibold text-rose-600 disabled:opacity-40 cursor-pointer transition-colors text-center"
            >
              {busy === 'new' ? '重置中...' : '重置'}
            </button>
          </div>

          {notice && (
            <p className="mt-2 text-[10px] leading-relaxed text-slate-500 break-all">
              {notice}
              {exportPath && (
                <button
                  onClick={() => void openExport()}
                  className="ml-1 text-blue-600 underline font-medium cursor-pointer"
                >
                  打开
                </button>
              )}
            </p>
          )}
        </div>
      )}
    </div>
  );
};

export default SessionContextButton;
