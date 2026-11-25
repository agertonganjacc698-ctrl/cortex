import { coreFetch } from '../../lib/coreAuth';
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useChatStore } from '../../store/useChatStore';
import { useSettingsStore, formatContextWindow } from '../../store/useSettingsStore';
import { cortexEngine } from '../../lib/cortexEngine';

export interface SessionStats {
  sessionId?: string;
  userMessages?: number;
  assistantMessages?: number;
  toolCalls?: number;
  compactionCount?: number;
  lastCompaction?: {
    reason?: string;
    tokensBefore?: number;
    tokensAfter?: number;
    method?: string;
    blockReason?: string;
  };
  tokens?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    total?: number;
  };
  cost?: number | { total?: number; totalFromProvider?: boolean };
  contextUsage?: {
    tokens: number | null;
    contextWindow: number;
    percent: number | null;
  };
}

export type ContextHealthTone = 'idle' | 'healthy' | 'warning' | 'critical';

const COMPACTION_REASON_LABELS: Record<string, string> = {
  threshold: '阈值触发',
  manual: '手动压缩',
  overflow: '上下文溢出',
};

const COMPACTION_METHOD_LABELS: Record<string, string> = {
  llm: '模型摘要',
  deterministic_fallback: '确定性回退',
  none: '未压缩',
};

const COMPACTION_BLOCK_LABELS: Record<string, string> = {
  cooldown: '冷却中',
  ineffective: '无效熔断',
  structural: '结构未变化',
  thrashing: '抖动保护',
};

function compactionLabel(
  value: string | undefined,
  labels: Record<string, string>,
  fallback: string
): string {
  if (!value) return fallback;
  return labels[value] || value;
}

export function formatCompactTokens(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  const n = Math.max(0, Math.round(value));
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(2).replace(/\.?0+$/, '')}K`;
  return String(n);
}

export function formatContextPercent(percent: number | null | undefined): string {
  if (percent == null || !Number.isFinite(percent)) return '—';
  const clamped = Math.min(100, Math.max(0, percent));
  if (clamped === 0) return '0%';
  if (clamped < 1) return '<1%';
  if (clamped < 10) return `${clamped.toFixed(1).replace(/\.0$/, '')}%`;
  return `${Math.round(clamped)}%`;
}

export function resolveContextHealth(
  percent: number | null | undefined,
  hasUsage: boolean
): {
  tone: ContextHealthTone;
  label: string;
  badgeClass: string;
  barClass: string;
  pillClass: string;
  ringStops: [string, string];
} {
  if (!hasUsage || percent == null || !Number.isFinite(percent)) {
    return {
      tone: 'idle',
      label: '待统计',
      badgeClass: 'bg-slate-100 text-slate-500 border-slate-200/80',
      barClass: 'bg-slate-300',
      pillClass: 'border-slate-200/80 bg-white/75 hover:bg-white text-slate-700 hover:text-slate-900',
      ringStops: ['#cbd5e1', '#94a3b8'],
    };
  }
  if (percent >= 85) {
    return {
      tone: 'critical',
      label: '接近上限',
      badgeClass: 'bg-rose-50 text-rose-700 border-rose-200/80',
      barClass: 'bg-gradient-to-r from-rose-500 to-red-600',
      pillClass: 'border-rose-200 bg-rose-50/90 hover:bg-rose-50 text-rose-700 hover:text-rose-800',
      ringStops: ['#f43f5e', '#dc2626'],
    };
  }
  if (percent >= 70) {
    return {
      tone: 'warning',
      label: '偏高 · 建议压缩',
      badgeClass: 'bg-amber-50 text-amber-700 border-amber-200/80',
      barClass: 'bg-gradient-to-r from-amber-400 to-orange-500',
      pillClass: 'border-amber-200 bg-amber-50/85 hover:bg-amber-50 text-amber-700 hover:text-amber-800',
      ringStops: ['#f59e0b', '#ea580c'],
    };
  }
  return {
    tone: 'healthy',
    label: '充裕',
    badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200/80',
    barClass: 'bg-gradient-to-r from-blue-500 to-indigo-500',
    pillClass: 'border-slate-200/80 bg-white/75 hover:bg-white text-slate-700 hover:text-slate-900',
    ringStops: ['#3b82f6', '#6366f1'],
  };
}

function coreHttpBase(): string {
  try {
    const raw = useSettingsStore.getState().coreBridge.serverUrl || 'ws://127.0.0.1:8765/agent';
    return raw
      .replace(/^wss:/i, 'https:')
      .replace(/^ws:/i, 'http:')
      .replace(/\/agent\/?$/i, '');
  } catch {
    return 'http://127.0.0.1:8765';
  }
}

const ContextRing: React.FC<{
  percent: number;
  active: boolean;
  stops: [string, string];
}> = ({ percent, active, stops }) => {
  const gradId = useId();
  const radius = 6.2;
  const circumference = 2 * Math.PI * radius;
  const clamped = Math.min(100, Math.max(0, percent));
  const offset = circumference - (clamped / 100) * circumference;

  return (
    <svg width="15" height="15" viewBox="0 0 16 16" className="shrink-0" aria-hidden="true">
      <defs>
        <linearGradient id={gradId} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor={stops[0]} />
          <stop offset="100%" stopColor={stops[1]} />
        </linearGradient>
      </defs>
      <circle cx="8" cy="8" r={radius} fill="none" stroke="#e2e8f0" strokeWidth="2.2" />
      <circle
        cx="8"
        cy="8"
        r={radius}
        fill="none"
        stroke={active ? `url(#${gradId})` : '#cbd5e1'}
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
  const activeSessionId = useChatStore((s) => s.activeSessionId);
  const isStreaming = useChatStore((s) =>
    Boolean(s.activeSessionId && s.streamingSessions[s.activeSessionId])
  );
  const messageCount = useChatStore(
    (s) => s.sessions.find((session) => session.id === s.activeSessionId)?.messages.length ?? 0
  );
  const isConnected = useSettingsStore((s) => s.coreBridge.isConnected);
  const activeModelWindow = useSettingsStore((s) => {
    const model =
      s.models.find((m) => m.isDefault && m.enabled && m.isConfigured) ||
      s.models.find((m) => m.isConfigured && m.enabled) ||
      s.models[0];
    return model?.contextWindowTokens || model?.contextWindow || null;
  });

  const [stats, setStats] = useState<SessionStats | null>(null);
  const [open, setOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState<'compact' | 'export' | 'new' | null>(null);
  const [notice, setNotice] = useState<{ text: string; kind: 'ok' | 'error' } | null>(null);
  const [exportPath, setExportPath] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [showCompactionDetail, setShowCompactionDetail] = useState(false);

  const popoverRef = useRef<HTMLDivElement>(null);
  const activeSessionRef = useRef<string | null>(activeSessionId);
  const requestSeqRef = useRef(0);
  const confirmTimerRef = useRef<number | undefined>(undefined);

  activeSessionRef.current = activeSessionId;

  const refresh = useCallback(
    async (showSpinner = false) => {
      const targetSession = activeSessionRef.current;
      if (!targetSession) return;
      const seq = ++requestSeqRef.current;
      if (showSpinner) setRefreshing(true);
      try {
        const result = await cortexEngine.getSessionStats(targetSession);
        if (seq !== requestSeqRef.current || activeSessionRef.current !== targetSession) {
          return;
        }
        if (result) setStats(result);
      } catch {
        // Engine process may not be spawned yet before the first prompt.
      } finally {
        if (showSpinner && seq === requestSeqRef.current) {
          setRefreshing(false);
        }
      }
    },
    []
  );

  // Reset per-session ephemeral state whenever the active chat changes.
  useEffect(() => {
    requestSeqRef.current += 1;
    setStats(null);
    setNotice(null);
    setExportPath(null);
    setConfirmReset(false);
    setShowCompactionDetail(false);
    if (isConnected && !isStreaming && messageCount > 0) {
      void refresh(false);
    }
  }, [activeSessionId]);

  // Refresh after turns settle or bridge connects.
  useEffect(() => {
    if (isConnected && !isStreaming && (messageCount > 0 || open)) {
      void refresh(false);
    }
  }, [isStreaming, messageCount, isConnected, open, refresh]);

  // Bounded catch-up poll: only runs when this session actually has messages
  // (or popover is open) and stats have not arrived yet — never spins forever
  // on an empty brand-new chat.
  useEffect(() => {
    if (stats || !isConnected || isStreaming || (messageCount === 0 && !open)) return;
    let attempts = 0;
    const timer = window.setInterval(() => {
      attempts += 1;
      void refresh(false);
      if (attempts >= 6) window.clearInterval(timer);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [stats, isConnected, isStreaming, messageCount, open, activeSessionId, refresh]);

  // Refresh immediately whenever Core completes an automatic or manual compaction.
  useEffect(() => {
    const onContextUpdated = (event: Event) => {
      const detail = (event as CustomEvent)?.detail;
      if (detail?.sessionId && detail.sessionId !== activeSessionRef.current) return;
      void refresh(false);
    };
    window.addEventListener('cortex-context-updated', onContextUpdated);
    return () => window.removeEventListener('cortex-context-updated', onContextUpdated);
  }, [refresh]);

  // Periodic refresh while the popover is open and idle.
  useEffect(() => {
    if (!open || !isConnected) return;
    const timer = window.setInterval(() => {
      if (!isStreaming) void refresh(false);
    }, 6000);
    return () => window.clearInterval(timer);
  }, [open, isConnected, isStreaming, refresh]);

  // Outside click and Escape key dismissal.
  useEffect(() => {
    if (!open) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setOpen(false);
        setConfirmReset(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      if (confirmReset) {
        setConfirmReset(false);
      } else {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open, confirmReset]);

  useEffect(() => () => window.clearTimeout(confirmTimerRef.current), []);

  const rawPercent = stats?.contextUsage?.percent;
  const hasPercent = rawPercent != null && Number.isFinite(Number(rawPercent));
  const numericPercent = hasPercent ? Math.min(100, Math.max(0, Number(rawPercent))) : 0;
  const contextTokens = stats?.contextUsage?.tokens;
  const contextWindow = stats?.contextUsage?.contextWindow;
  const remainingTokens =
    contextTokens != null && contextWindow && contextWindow > 0
      ? Math.max(0, contextWindow - contextTokens)
      : null;

  const health = useMemo(
    () => resolveContextHealth(hasPercent ? numericPercent : null, hasPercent),
    [hasPercent, numericPercent]
  );

  const inputTokens = Number(stats?.tokens?.input || 0);
  const cacheRead = Number(stats?.tokens?.cacheRead || 0);
  const cacheWrite = Number(stats?.tokens?.cacheWrite || 0);
  const outputTokens = Number(stats?.tokens?.output || 0);
  const totalTokens = Number(stats?.tokens?.total || 0);
  const promptTotal = inputTokens + cacheRead + cacheWrite;
  const cacheHitRate = promptTotal > 0 ? (cacheRead / promptTotal) * 100 : null;
  const costValue =
    typeof stats?.cost === 'number'
      ? stats.cost
      : Number(stats?.cost?.total || 0);

  const compactionCount = Number(stats?.compactionCount || 0);
  const lastCompaction = stats?.lastCompaction;
  const compactionTokensBefore = Number(lastCompaction?.tokensBefore);
  const compactionTokensAfter = Number(lastCompaction?.tokensAfter);
  const hasCompactionTokens =
    Number.isFinite(compactionTokensBefore) && Number.isFinite(compactionTokensAfter);
  const hasCompactionInfo =
    compactionCount > 0 || Boolean(lastCompaction?.reason || lastCompaction?.blockReason);

  const actionsDisabled = busy !== null || !stats || isStreaming;
  const disabledHint = isStreaming
    ? '回复生成中，暂不可操作'
    : !stats
      ? '发送首条消息后即可操作'
      : undefined;

  const runAction = async (
    name: 'compact' | 'export' | 'new',
    action: (sessionId: string) => Promise<any>,
    formatSuccess: (result: any) => string
  ) => {
    const targetSession = activeSessionRef.current;
    if (!targetSession) return;
    setBusy(name);
    setConfirmReset(false);
    setNotice(null);
    setExportPath(null);
    try {
      const result = await action(targetSession);
      if (activeSessionRef.current !== targetSession) return;
      setNotice({ text: formatSuccess(result), kind: 'ok' });
      await refresh(false);
    } catch (err: any) {
      if (activeSessionRef.current !== targetSession) return;
      setNotice({ text: err?.message || '操作失败，请稍后重试', kind: 'error' });
    } finally {
      setBusy(null);
    }
  };

  const handleResetClick = () => {
    if (actionsDisabled) return;
    if (!confirmReset) {
      setConfirmReset(true);
      window.clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = window.setTimeout(() => setConfirmReset(false), 4500);
      return;
    }
    window.clearTimeout(confirmTimerRef.current);
    void runAction(
      'new',
      (sid) => cortexEngine.newPiSession(sid),
      () => '已清空当前会话上下文记忆'
    );
  };

  const openExport = async () => {
    if (!exportPath) return;
    try {
      await coreFetch(`${coreHttpBase()}/api/open-finder`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: exportPath }),
      });
    } catch {}
  };

  const modelWindowLabel = activeModelWindow
    ? typeof activeModelWindow === 'number'
      ? formatContextWindow(activeModelWindow)
      : String(activeModelWindow)
    : null;

  return (
    <div className="relative" ref={popoverRef}>
      <button
        type="button"
        onClick={() => {
          setOpen((v) => !v);
          setConfirmReset(false);
        }}
        aria-expanded={open}
        aria-haspopup="dialog"
        className={`flex items-center gap-1.5 pl-2 pr-2.5 py-1 rounded-full text-xs font-medium border transition-all cursor-pointer select-none ios-spring-press-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 ${
          open
            ? 'bg-slate-200/90 text-slate-900 border-slate-300 shadow-inner'
            : `${health.pillClass} shadow-2xs`
        }`}
        title={
          hasPercent
            ? `上下文已使用 ${numericPercent.toFixed(1)}%（点击查看详情与压缩）`
            : '点击查看会话上下文用量'
        }
      >
        <ContextRing percent={numericPercent} active={hasPercent} stops={health.ringStops} />
        <span className="tabular-nums">
          上下文 {formatContextPercent(hasPercent ? numericPercent : null)}
        </span>
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="会话上下文用量"
          className="absolute bottom-11 right-0 w-[min(320px,calc(100vw-24px))] max-h-[min(520px,calc(100vh-110px))] overflow-y-auto no-scrollbar bg-white/95 backdrop-blur-xl rounded-2xl p-3.5 shadow-2xl border border-slate-200/90 z-[70] origin-bottom-right ios-spring-pop-bottom select-none font-body"
        >
          {/* 1. Compact Header */}
          <div className="flex items-center justify-between gap-2 pb-2.5 border-b border-slate-100">
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="material-symbols-outlined text-[16px] text-blue-600 shrink-0">
                data_usage
              </span>
              <span className="text-xs font-bold text-slate-800">上下文用量</span>
              <span
                className={`inline-flex items-center rounded-full border px-1.5 py-0.5 text-[10px] font-medium leading-none ${health.badgeClass}`}
              >
                {health.label}
              </span>
            </div>
            <button
              type="button"
              onClick={() => void refresh(true)}
              disabled={refreshing || !isConnected}
              title="刷新上下文统计"
              aria-label="刷新上下文统计"
              className="w-6 h-6 rounded-lg hover:bg-slate-100 text-slate-400 hover:text-slate-700 flex items-center justify-center transition-colors cursor-pointer disabled:opacity-40 shrink-0"
            >
              <span
                className={`material-symbols-outlined text-[14px] ${refreshing ? 'animate-spin text-blue-500' : ''}`}
              >
                refresh
              </span>
            </button>
          </div>

          {/* 2. Hero Capacity Section */}
          <div className="mt-2.5 rounded-xl bg-slate-50/90 border border-slate-200/60 p-2.5">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-lg font-bold tracking-tight text-slate-900 tabular-nums leading-none">
                {formatContextPercent(hasPercent ? numericPercent : null)}
              </span>
              <span
                className="font-mono text-[11px] font-medium text-slate-600 tabular-nums truncate"
                title={
                  contextTokens != null && contextWindow
                    ? `${Number(contextTokens).toLocaleString()} / ${Number(contextWindow).toLocaleString()} tokens`
                    : undefined
                }
              >
                {contextTokens != null && contextWindow
                  ? `${formatCompactTokens(contextTokens)} / ${formatCompactTokens(contextWindow)} tok`
                  : contextWindow
                    ? `— / ${formatCompactTokens(contextWindow)} tok`
                    : modelWindowLabel
                      ? `上限 ${modelWindowLabel}`
                      : '等待统计'}
              </span>
            </div>

            <div className="mt-2 h-2 rounded-full bg-slate-200/80 overflow-hidden">
              <div
                className={`h-full rounded-full transition-all duration-500 ${health.barClass}`}
                style={{ width: `${hasPercent ? Math.max(numericPercent, numericPercent > 0 ? 2 : 0) : 0}%` }}
              />
            </div>

            <div className="mt-2 flex items-center justify-between text-[10px] text-slate-500">
              <span>
                {remainingTokens != null
                  ? `剩余约 ${formatCompactTokens(remainingTokens)} tok`
                  : !stats
                    ? '发送首条消息后实时统计'
                    : '上下文窗口统计中'}
              </span>
              {stats && (
                <span className="tabular-nums text-slate-400">
                  {(stats.userMessages || 0) + (stats.assistantMessages || 0)} 消息 · {stats.toolCalls || 0} 工具
                </span>
              )}
            </div>
            {contextWindow && contextWindow > 0 && (
              <div className="mt-1.5 flex items-center justify-between border-t border-slate-200/50 pt-1.5 text-[9.5px] text-slate-400 tabular-nums">
                {(() => {
                  const summaryReserve = Math.min(20000, Math.floor(contextWindow * 0.25));
                  const effective = Math.max(1024, contextWindow - summaryReserve);
                  const autoBuf = Math.min(13000, Math.floor(effective * 0.2));
                  const blockBuf = Math.min(3000, Math.floor(effective * 0.05));
                  const autoPct = Math.round(((effective - autoBuf) / contextWindow) * 100);
                  const blockPct = Math.round(((effective - blockBuf) / contextWindow) * 100);
                  return (
                    <>
                      <span>自动压缩线 ~{autoPct}%</span>
                      <span>防卡死硬保护 ~{blockPct}%</span>
                    </>
                  );
                })()}
              </div>
            )}
          </div>

          {/* 3. Scannable 2x2 Token Metrics Grid */}
          {stats && (
            <div className="mt-2 grid grid-cols-2 gap-1.5">
              <div className="rounded-xl bg-slate-50/75 border border-slate-100 px-2.5 py-2">
                <div className="text-[10px] text-slate-400">缓存命中</div>
                <div className="mt-0.5 flex items-baseline justify-between gap-1">
                  <span className="text-xs font-bold font-mono text-emerald-600 tabular-nums">
                    {cacheHitRate != null ? `${Math.round(cacheHitRate)}%` : '—'}
                  </span>
                  <span
                    className="text-[10px] font-mono text-slate-400 tabular-nums"
                    title={`缓存读取 ${cacheRead.toLocaleString()} tok`}
                  >
                    读 {formatCompactTokens(cacheRead)}
                  </span>
                </div>
              </div>

              <div className="rounded-xl bg-slate-50/75 border border-slate-100 px-2.5 py-2">
                <div className="text-[10px] text-slate-400">累计消耗</div>
                <div className="mt-0.5 flex items-baseline justify-between gap-1">
                  <span
                    className="text-xs font-bold font-mono text-slate-800 tabular-nums"
                    title={`${totalTokens.toLocaleString()} tokens`}
                  >
                    {formatCompactTokens(totalTokens)}
                  </span>
                  <span className="text-[10px] font-mono text-slate-400 tabular-nums">
                    ≈ ${costValue.toFixed(4)}
                  </span>
                </div>
              </div>

              <div className="rounded-xl bg-slate-50/75 border border-slate-100 px-2.5 py-2">
                <div className="text-[10px] text-slate-400">新输入 / 写缓存</div>
                <div
                  className="mt-0.5 text-[11px] font-semibold font-mono text-slate-700 tabular-nums truncate"
                  title={`未缓存输入 ${inputTokens.toLocaleString()} · 缓存写入 ${cacheWrite.toLocaleString()} tok`}
                >
                  {formatCompactTokens(inputTokens)}
                  {cacheWrite > 0 ? ` · 写 ${formatCompactTokens(cacheWrite)}` : ''}
                </div>
              </div>

              <div className="rounded-xl bg-slate-50/75 border border-slate-100 px-2.5 py-2">
                <div className="text-[10px] text-slate-400">模型输出</div>
                <div
                  className="mt-0.5 text-[11px] font-semibold font-mono text-slate-700 tabular-nums"
                  title={`输出 ${outputTokens.toLocaleString()} tok`}
                >
                  {formatCompactTokens(outputTokens)} tok
                </div>
              </div>
            </div>
          )}

          {/* 4. Compact Compaction Telemetry (only shown when compaction has occurred or blocked) */}
          {hasCompactionInfo && (
            <div className="mt-2 rounded-xl bg-slate-50/70 border border-slate-100 px-2.5 py-2">
              <button
                type="button"
                onClick={() => setShowCompactionDetail((v) => !v)}
                aria-expanded={showCompactionDetail}
                className="flex w-full items-center justify-between gap-2 text-left cursor-pointer"
              >
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="material-symbols-outlined text-[14px] text-indigo-500 shrink-0">
                    compress
                  </span>
                  <span className="text-[11px] font-semibold text-slate-700 truncate">
                    已压缩 {compactionCount} 次
                    {hasCompactionTokens
                      ? ` · ${formatCompactTokens(compactionTokensBefore)} → ${formatCompactTokens(compactionTokensAfter)}`
                      : ''}
                  </span>
                </div>
                <span
                  className={`material-symbols-outlined text-[14px] text-slate-400 transition-transform shrink-0 ${
                    showCompactionDetail ? 'rotate-180' : ''
                  }`}
                >
                  expand_more
                </span>
              </button>
              {showCompactionDetail && (
                <div className="cortex-reveal mt-2 pt-2 border-t border-slate-200/60 space-y-1 text-[10px]">
                  <div className="flex items-center justify-between">
                    <span className="text-slate-400">触发原因</span>
                    <span className="font-mono text-slate-700">
                      {compactionLabel(lastCompaction?.reason, COMPACTION_REASON_LABELS, '—')}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-slate-400">摘要方式</span>
                    <span className="font-mono text-slate-700">
                      {compactionLabel(lastCompaction?.method, COMPACTION_METHOD_LABELS, '—')}
                    </span>
                  </div>
                  {lastCompaction?.blockReason && (
                    <div className="flex items-center justify-between">
                      <span className="text-slate-400">保护状态</span>
                      <span className="font-mono text-amber-700">
                        {compactionLabel(lastCompaction.blockReason, COMPACTION_BLOCK_LABELS, '—')}
                      </span>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* 5. Action Bar with 2-step Reset Confirmation */}
          <div className="mt-2.5 pt-2.5 border-t border-slate-100">
            {confirmReset ? (
              <div className="cortex-reveal flex items-center justify-between gap-2 rounded-xl bg-rose-50/90 border border-rose-200/80 px-2.5 py-2">
                <span className="text-[11px] font-medium text-rose-700">清空引擎上下文记忆？</span>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => setConfirmReset(false)}
                    className="px-2 py-1 rounded-lg bg-white border border-slate-200 text-[10px] font-medium text-slate-600 hover:bg-slate-50 cursor-pointer"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    onClick={handleResetClick}
                    className="px-2 py-1 rounded-lg bg-rose-600 hover:bg-rose-700 text-[10px] font-semibold text-white cursor-pointer"
                  >
                    确认清空
                  </button>
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-3 gap-1.5">
                <button
                  type="button"
                  onClick={() =>
                    void runAction(
                      'compact',
                      (sid) => cortexEngine.compactSession(sid),
                      () => '上下文已完成压缩'
                    )
                  }
                  disabled={actionsDisabled}
                  title={disabledHint || '将较早对话总结为紧凑摘要，释放上下文空间'}
                  className={`flex items-center justify-center gap-1 py-1.5 px-2 rounded-xl text-[11px] font-semibold transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                    health.tone === 'warning' || health.tone === 'critical'
                      ? 'bg-blue-600 hover:bg-blue-700 text-white shadow-xs'
                      : 'bg-slate-100 hover:bg-slate-200/80 text-slate-700'
                  }`}
                >
                  <span className="material-symbols-outlined text-[14px]">compress</span>
                  <span>{busy === 'compact' ? '压缩中' : '压缩'}</span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    void runAction(
                      'export',
                      (sid) => cortexEngine.exportSessionHtml(sid),
                      (result) => {
                        setExportPath(result?.path || null);
                        return result?.path ? `已导出至 ${result.path}` : '会话记录已导出';
                      }
                    )
                  }
                  disabled={actionsDisabled}
                  title={disabledHint || '将当前会话导出为独立 HTML 存档'}
                  className="flex items-center justify-center gap-1 py-1.5 px-2 rounded-xl bg-slate-100 hover:bg-slate-200/80 text-[11px] font-semibold text-slate-700 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  <span className="material-symbols-outlined text-[14px]">download</span>
                  <span>{busy === 'export' ? '导出中' : '导出'}</span>
                </button>
                <button
                  type="button"
                  onClick={handleResetClick}
                  disabled={actionsDisabled}
                  title={disabledHint || '清空引擎侧上下文（需二次确认）'}
                  className="flex items-center justify-center gap-1 py-1.5 px-2 rounded-xl bg-rose-50 hover:bg-rose-100 text-[11px] font-semibold text-rose-600 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  <span className="material-symbols-outlined text-[14px]">restart_alt</span>
                  <span>{busy === 'new' ? '清空中' : '清空'}</span>
                </button>
              </div>
            )}
          </div>

          {notice && (
            <div
              role="status"
              className={`cortex-reveal mt-2 flex items-start justify-between gap-2 rounded-xl border px-2.5 py-1.5 text-[10px] leading-relaxed ${
                notice.kind === 'error'
                  ? 'border-rose-200 bg-rose-50/90 text-rose-700'
                  : 'border-emerald-200 bg-emerald-50/80 text-emerald-700'
              }`}
            >
              <span className="min-w-0 break-all">
                {notice.text}
                {exportPath && (
                  <button
                    type="button"
                    onClick={() => void openExport()}
                    className="ml-1.5 text-blue-600 hover:text-blue-700 underline font-semibold cursor-pointer"
                  >
                    打开位置
                  </button>
                )}
              </span>
              <button
                type="button"
                onClick={() => {
                  setNotice(null);
                  setExportPath(null);
                }}
                aria-label="关闭提示"
                className="shrink-0 opacity-60 hover:opacity-100 cursor-pointer"
              >
                <span className="material-symbols-outlined text-[13px]">close</span>
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default SessionContextButton;
