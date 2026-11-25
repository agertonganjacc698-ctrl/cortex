import { coreFetch } from '../../lib/coreAuth';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import { useProfileStore } from '../../store/useProfileStore';
import { useSettingsStore } from '../../store/useSettingsStore';
import { withProfileParam } from '../../lib/profiles';

type TimeRange = 'today' | '24h' | '7d' | '30d' | 'all';
type StatusFilter = 'all' | 'success' | 'error';
type ModelSortBy = 'tokens' | 'speed';
type HeatmapMetric = 'tokens' | 'requests';

interface UsageOverview {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  reasoningSharePct: number;
  totalRequests: number;
  successRequests: number;
  failedRequests: number;
  cancelledRequests: number;
  successRate: number | null;
  sessionCount: number;
  cacheHitRate: number | null;
  tokensPerSec: number | null;
  timedRequests: number;
  avgTtftMs: number | null;
  ttftSamples: number;
  avgDurationMs: number | null;
}

interface UsageModelRow {
  model: string;
  isRemoved?: boolean;
  requests: number;
  successRequests: number;
  failedRequests: number;
  cancelledRequests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  cacheHitRate: number | null;
  tokensPerSec: number | null;
  timedRequests: number;
  avgDurationMs: number | null;
  avgTtftMs: number | null;
  ttftSamples: number;
  sharePct: number;
}

interface HeatmapDay {
  date: string;
  month: number;
  dayOfMonth: number;
  weekday: number;
  tokens: number;
  requests: number;
}

interface UsageHeatmap {
  days: HeatmapDay[];
  activeDays: number;
  currentStreak: number;
  longestStreak: number;
  maxTokens: number;
  maxRequests: number;
  dailyAvgTokens: number;
}

interface UsageHealth {
  overallScore: number | null;
  grade: string;
  sessionCount: number;
  requestCount: number;
  dimensions: Array<{ key: string; label: string; score: number; max: number }>;
  tags: Array<{ label: string; tone: 'emerald' | 'blue' | 'indigo' | 'sky' | 'amber' | 'rose' }>;
  metrics: {
    typicalPromptTokens: number;
    maxPromptTokens: number;
    initialPromptTokens: number;
    growthPerTurnTokens: number;
    cacheHitRate: number | null;
    avgTurnsPerSession: number;
  };
  composition: Array<{ key: string; label: string; color: string; pct: number }>;
}

interface UsageAnalyticsPayload {
  generatedAt: number;
  filters: { range: TimeRange; model: string; status: string; includeRemoved?: boolean };
  removedModelCount?: number;
  availableModels: Array<{ id: string; requests: number; isRemoved?: boolean }>;
  overview: UsageOverview;
  models: UsageModelRow[];
  heatmap: UsageHeatmap;
  health: UsageHealth;
}

const RANGE_OPTIONS: Array<{ value: TimeRange; label: string }> = [
  { value: 'today', label: '今天' },
  { value: '24h', label: '24 小时' },
  { value: '7d', label: '7 天' },
  { value: '30d', label: '30 天' },
  { value: 'all', label: '全部' },
];

const STATUS_OPTIONS: Array<{ value: StatusFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'success', label: '成功' },
  { value: 'error', label: '失败' },
];

const IOS_SEGMENT_SPRING = {
  type: 'spring' as const,
  stiffness: 500,
  damping: 36,
  mass: 0.7,
};

const WEEKDAY_NAMES = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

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

function formatCompact(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(value >= 10_000_000_000 ? 1 : 2)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 100_000_000 ? 0 : value >= 10_000_000 ? 1 : 2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 100_000 ? 0 : 1)}K`;
  return Math.round(value).toLocaleString();
}

function formatSeconds(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return '—';
  const sec = ms / 1000;
  if (sec < 10) return `${sec.toFixed(1)} 秒`;
  return `${Math.round(sec)} 秒`;
}

function formatChineseDate(dateStr: string, weekday: number): string {
  const [y, m, d] = dateStr.split('-').map((n) => parseInt(n, 10));
  if (!y || !m || !d) return dateStr;
  return `${y}年${m}月${d}日 ${WEEKDAY_NAMES[weekday] || ''}`;
}

function tagClasses(tone: string): { pill: string; dot: string } {
  switch (tone) {
    case 'emerald':
      return { pill: 'bg-emerald-50/90 text-emerald-700 border-emerald-200/70', dot: 'bg-emerald-500' };
    case 'blue':
      return { pill: 'bg-blue-50/90 text-blue-700 border-blue-200/70', dot: 'bg-blue-500' };
    case 'indigo':
      return { pill: 'bg-indigo-50/90 text-indigo-700 border-indigo-200/70', dot: 'bg-indigo-500' };
    case 'sky':
      return { pill: 'bg-sky-50/90 text-sky-700 border-sky-200/70', dot: 'bg-sky-500' };
    case 'amber':
      return { pill: 'bg-amber-50/90 text-amber-700 border-amber-200/70', dot: 'bg-amber-500' };
    case 'rose':
      return { pill: 'bg-rose-50/90 text-rose-700 border-rose-200/70', dot: 'bg-rose-500' };
    default:
      return { pill: 'bg-slate-100 text-slate-600 border-slate-200/70', dot: 'bg-slate-400' };
  }
}

function scoreColor(score: number | null): { stroke: string; text: string; badge: string } {
  if (score === null) {
    return { stroke: '#cbd5e1', text: 'text-slate-400', badge: 'text-slate-400' };
  }
  if (score >= 82) {
    return { stroke: '#10b981', text: 'text-slate-900', badge: 'text-emerald-600' };
  }
  if (score >= 68) {
    return { stroke: '#3b82f6', text: 'text-slate-900', badge: 'text-blue-600' };
  }
  if (score >= 50) {
    return { stroke: '#f59e0b', text: 'text-slate-900', badge: 'text-amber-600' };
  }
  return { stroke: '#ef4444', text: 'text-slate-900', badge: 'text-rose-600' };
}

function dimensionBarColor(ratio: number): string {
  if (ratio >= 0.8) return 'bg-emerald-500';
  if (ratio >= 0.6) return 'bg-blue-500';
  if (ratio >= 0.4) return 'bg-amber-500';
  return 'bg-rose-500';
}

function heatmapLevel(value: number, max: number): number {
  if (value <= 0 || max <= 0) return 0;
  const ratio = value / max;
  if (ratio >= 0.72) return 4;
  if (ratio >= 0.42) return 3;
  if (ratio >= 0.16) return 2;
  return 1;
}

const HEATMAP_COLORS = [
  'bg-slate-200/55',
  'bg-indigo-200/80',
  'bg-indigo-300/90',
  'bg-indigo-500/85',
  'bg-blue-600',
];

export const UsageAnalyticsPanel: React.FC = () => {
  const currentProfileId = useProfileStore((state) => state.currentProfileId);
  const localTokenStats = useSettingsStore((state) => state.tokenStats);

  const [range, setRange] = useState<TimeRange>('30d');
  const [selectedModel, setSelectedModel] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [includeRemoved, setIncludeRemoved] = useState<boolean>(false);
  const [modelSort, setModelSort] = useState<ModelSortBy>('tokens');
  const [heatmapMetric, setHeatmapMetric] = useState<HeatmapMetric>('tokens');
  const [modelMenuOpen, setModelMenuOpen] = useState(false);

  const [data, setData] = useState<UsageAnalyticsPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [hoveredDay, setHoveredDay] = useState<{
    day: HeatmapDay;
    xPct: number;
    rowIndex: number;
  } | null>(null);

  const modelMenuRef = useRef<HTMLDivElement>(null);
  const requestSeqRef = useRef(0);

  // Close model selector popover on outside click
  useEffect(() => {
    if (!modelMenuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!modelMenuRef.current?.contains(event.target as Node)) {
        setModelMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [modelMenuOpen]);

  // Reset model filter when profile switches
  useEffect(() => {
    setSelectedModel('all');
  }, [currentProfileId]);

  const fetchAnalytics = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({
        range,
        model: selectedModel,
        status: statusFilter,
        includeRemoved: includeRemoved ? '1' : '0',
      }).toString();
      const url = `${coreHttpBase()}${withProfileParam(`/api/usage/analytics?${qs}`, currentProfileId)}`;
      const res = await coreFetch(url, { cache: 'no-store' });
      if (seq !== requestSeqRef.current) return;
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const payload = (await res.json()) as UsageAnalyticsPayload;
      if (seq !== requestSeqRef.current) return;
      setData(payload);
    } catch (err: any) {
      if (seq !== requestSeqRef.current) return;
      setError(err?.message || '无法加载用量统计');
    } finally {
      if (seq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, [currentProfileId, range, selectedModel, statusFilter, includeRemoved]);

  useEffect(() => {
    void fetchAnalytics();
  }, [fetchAnalytics]);

  // Sort models by user-chosen dimension (usage vs speed; NO provider tab)
  const sortedModels = useMemo(() => {
    const list = data?.models || [];
    const copy = [...list];
    if (modelSort === 'speed') {
      copy.sort((a, b) => (b.tokensPerSec || 0) - (a.tokensPerSec || 0) || b.totalTokens - a.totalTokens);
    } else {
      copy.sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests);
    }
    return copy;
  }, [data?.models, modelSort]);

  // Organize flat heatmap days into week columns (Mon..Sun) + month headers
  const heatmapGrid = useMemo(() => {
    const days = data?.heatmap?.days || [];
    if (days.length === 0) return { weeks: [] as Array<Array<HeatmapDay | null>>, monthLabels: [] as Array<{ col: number; label: string }> };

    const weeks: Array<Array<HeatmapDay | null>> = [];
    let currentWeek: Array<HeatmapDay | null> = Array(7).fill(null);

    for (const day of days) {
      if (day.weekday === 0 && currentWeek.some((c) => c !== null)) {
        weeks.push(currentWeek);
        currentWeek = Array(7).fill(null);
      }
      currentWeek[day.weekday] = day;
    }
    if (currentWeek.some((c) => c !== null)) {
      weeks.push(currentWeek);
    }

    const monthLabels: Array<{ col: number; label: string }> = [];
    let lastMonth = -1;
    weeks.forEach((week, colIdx) => {
      const firstValid = week.find((d) => d !== null);
      if (!firstValid) return;
      if (firstValid.month !== lastMonth) {
        // Skip a tiny partial tail of the starting month at col 0 so the next full month label isn't crowded out
        if (colIdx === 0 && firstValid.dayOfMonth > 18) {
          lastMonth = firstValid.month;
          return;
        }
        if (monthLabels.length === 0 || colIdx - monthLabels[monthLabels.length - 1].col >= 3) {
          monthLabels.push({ col: colIdx, label: `${firstValid.month}月` });
        }
        lastMonth = firstValid.month;
      }
    });

    return { weeks, monthLabels };
  }, [data?.heatmap?.days]);

  const overview = data?.overview;
  const health = data?.health;
  const heatmap = data?.heatmap;

  // Token split percentages for hero bar
  const tokenSplit = useMemo(() => {
    if (!overview || overview.totalTokens <= 0) {
      return { inputPct: 0, outputPct: 0, cachePct: 0 };
    }
    const total = Math.max(1, overview.inputTokens + overview.outputTokens + overview.cacheReadTokens);
    return {
      inputPct: (overview.inputTokens / total) * 100,
      outputPct: (overview.outputTokens / total) * 100,
      cachePct: (overview.cacheReadTokens / total) * 100,
    };
  }, [overview]);

  // Fallback local stats when core hasn't returned yet
  const fallbackHasLocal = !data && (localTokenStats.totalRequests > 0 || localTokenStats.promptTokens > 0);
  const ringColors = scoreColor(health?.overallScore ?? null);
  const ringRadius = 21;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const ringOffset =
    health?.overallScore != null
      ? ringCircumference * (1 - Math.max(0, Math.min(100, health.overallScore)) / 100)
      : ringCircumference;

  return (
    <div className="space-y-3.5 pb-2">
      {/* 1. Compact Floating Filter Bar (Time Range + Model + Status + Refresh) */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        {/* iOS Segmented Time Range Control */}
        <div
          role="tablist"
          aria-label="统计时间范围"
          className="inline-flex items-center p-0.5 rounded-xl bg-slate-200/55 border border-white/80"
        >
          {RANGE_OPTIONS.map((opt) => {
            const active = range === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setRange(opt.value)}
                className={`relative px-2.5 py-1 rounded-[9px] text-[11px] font-medium transition-colors duration-150 cursor-pointer select-none ${
                  active ? 'text-slate-900 font-semibold' : 'text-slate-500 hover:text-slate-800'
                }`}
              >
                {active && (
                  <motion.span
                    layoutId="usage-range-pill"
                    transition={IOS_SEGMENT_SPRING}
                    className="absolute inset-0 rounded-[9px] bg-white shadow-[0_1px_4px_rgba(15,23,42,0.08)] border border-white"
                  />
                )}
                <span className="relative z-10">{opt.label}</span>
              </button>
            );
          })}
        </div>

        {/* Right Controls: Model Filter + Status Filter + Refresh */}
        <div className="flex items-center gap-1.5 flex-wrap">
          {/* Model Filter Dropdown */}
          <div ref={modelMenuRef} className="relative">
            <button
              type="button"
              onClick={() => setModelMenuOpen((open) => !open)}
              className={`h-7 px-2.5 rounded-xl border text-[11px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer max-w-[168px] ${
                selectedModel !== 'all'
                  ? 'bg-blue-50/90 border-blue-200/80 text-blue-700'
                  : 'bg-white/80 hover:bg-white border-white/90 text-slate-600 shadow-2xs'
              }`}
              title={selectedModel === 'all' ? '筛选模型' : selectedModel}
            >
              <span className="material-symbols-outlined text-[14px] shrink-0">psychology</span>
              <span className="truncate">
                {selectedModel === 'all' ? '全部模型' : selectedModel}
              </span>
              <span className="material-symbols-outlined text-[14px] shrink-0 opacity-70">
                expand_more
              </span>
            </button>

            {modelMenuOpen && (
              <div className="absolute right-0 mt-1.5 w-56 max-h-60 overflow-y-auto no-scrollbar rounded-2xl bg-white/95 backdrop-blur-xl border border-slate-200/80 shadow-[0_12px_36px_rgba(15,23,42,0.14)] p-1.5 z-30 ios-spring-pop-tr">
                <button
                  type="button"
                  onClick={() => {
                    setSelectedModel('all');
                    setModelMenuOpen(false);
                  }}
                  className={`w-full px-2.5 py-1.5 rounded-xl text-[11px] flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                    selectedModel === 'all'
                      ? 'bg-blue-50 text-blue-600 font-semibold'
                      : 'text-slate-700 hover:bg-slate-100/80'
                  }`}
                >
                  <span>全部模型</span>
                  <span className="text-[10px] font-mono text-slate-400">
                    {data?.availableModels?.length || 0}
                  </span>
                </button>
                {(data?.availableModels || []).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => {
                      setSelectedModel(m.id);
                      setModelMenuOpen(false);
                    }}
                    className={`w-full px-2.5 py-1.5 rounded-xl text-[11px] flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                      selectedModel === m.id
                        ? 'bg-blue-50 text-blue-600 font-semibold'
                        : 'text-slate-700 hover:bg-slate-100/80'
                    }`}
                  >
                    <span className="flex items-center gap-1.5 min-w-0">
                      <span className="truncate font-mono text-[10.5px]">{m.id}</span>
                      {m.isRemoved && (
                        <span className="text-[9px] px-1 py-0.2 rounded bg-slate-100 text-slate-400 shrink-0">
                          已移除
                        </span>
                      )}
                    </span>
                    <span className="text-[10px] font-mono text-slate-400 shrink-0">{m.requests}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Toggle: Include Removed Historical Models */}
          {((data?.removedModelCount ?? 0) > 0 || includeRemoved) && (
            <button
              type="button"
              role="switch"
              aria-checked={includeRemoved}
              onClick={() => {
                const next = !includeRemoved;
                setIncludeRemoved(next);
                if (!next && selectedModel !== 'all') {
                  const chosen = data?.availableModels?.find((m) => m.id === selectedModel);
                  if (chosen?.isRemoved) setSelectedModel('all');
                }
              }}
              title={includeRemoved ? '点击切回仅看当前已配置模型' : '点击包含历史已移除模型的统计'}
              className={`h-7 px-2.5 rounded-xl border text-[11px] font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer ios-spring-press-subtle shrink-0 ${
                includeRemoved
                  ? 'bg-blue-50/90 border-blue-200/80 text-blue-700'
                  : 'bg-white/75 hover:bg-white border-white/90 text-slate-500 hover:text-slate-800 shadow-2xs'
              }`}
            >
              <span
                className={`w-1.5 h-1.5 rounded-full transition-colors ${
                  includeRemoved ? 'bg-blue-500' : 'bg-slate-300'
                }`}
              />
              <span>含已移除</span>
              {(data?.removedModelCount ?? 0) > 0 && (
                <span className="text-[10px] font-mono opacity-75">{data?.removedModelCount}</span>
              )}
            </button>
          )}

          {/* Status Segmented Filter */}
          <div className="inline-flex items-center p-0.5 rounded-xl bg-slate-200/55 border border-white/80">
            {STATUS_OPTIONS.map((opt) => {
              const active = statusFilter === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setStatusFilter(opt.value)}
                  className={`relative px-2 py-1 rounded-[8px] text-[11px] font-medium transition-colors duration-150 cursor-pointer select-none ${
                    active ? 'text-slate-900 font-semibold' : 'text-slate-500 hover:text-slate-800'
                  }`}
                >
                  {active && (
                    <motion.span
                      layoutId="usage-status-pill"
                      transition={IOS_SEGMENT_SPRING}
                      className="absolute inset-0 rounded-[8px] bg-white shadow-[0_1px_3px_rgba(15,23,42,0.08)]"
                    />
                  )}
                  <span className="relative z-10">{opt.label}</span>
                </button>
              );
            })}
          </div>

          {/* Refresh Button */}
          <button
            type="button"
            onClick={() => void fetchAnalytics()}
            disabled={loading}
            aria-label="刷新用量统计"
            title="刷新用量统计"
            className="w-7 h-7 rounded-xl bg-white/80 hover:bg-white border border-white/90 text-slate-500 hover:text-slate-800 shadow-2xs flex items-center justify-center transition-colors cursor-pointer ios-spring-press shrink-0 disabled:opacity-60"
          >
            <span
              className={`material-symbols-outlined text-[15px] ${loading ? 'animate-spin' : ''}`}
            >
              refresh
            </span>
          </button>
        </div>
      </div>

      {/* Offline / Error Fallback Banner */}
      {error && (
        <div className="rounded-2xl bg-amber-50/90 border border-amber-200/80 px-3.5 py-2.5 text-[11px] text-amber-800 flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5">
            <span className="material-symbols-outlined text-[15px]">info</span>
            无法读取本地会话统计（{error}）{fallbackHasLocal ? '，当前展示本地缓存摘要' : ''}
          </span>
          <button
            type="button"
            onClick={() => void fetchAnalytics()}
            className="px-2 py-0.5 rounded-lg bg-white border border-amber-200 text-amber-700 font-medium cursor-pointer"
          >
            重试
          </button>
        </div>
      )}

      {/* 2. Unified 2x2 Bento Hero Overview Card */}
      <div className="liquid-glass rounded-2xl border border-white/90 overflow-hidden">
        <div className="grid grid-cols-1 sm:grid-cols-2 divide-y sm:divide-y-0 sm:divide-x divide-slate-200/55">
          {/* Quadrant 1: Token Total & Split */}
          <div className="p-4 flex flex-col justify-between gap-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold text-slate-500">Token 总量</span>
              {overview && overview.reasoningTokens > 0 && (
                <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-md bg-indigo-50/90 text-indigo-600 border border-indigo-100/80">
                  含思考 {overview.reasoningSharePct}%
                </span>
              )}
            </div>
            <div
              className="text-[26px] leading-none font-bold text-slate-900 font-mono tabular-nums tracking-tight"
              title={overview ? `${overview.totalTokens.toLocaleString()} tokens` : undefined}
            >
              {overview
                ? formatCompact(overview.totalTokens)
                : fallbackHasLocal
                ? formatCompact(localTokenStats.promptTokens + localTokenStats.completionTokens)
                : '0'}
            </div>
            <div className="space-y-1.5">
              {/* Thin proportional bar */}
              <div className="h-1.5 w-full rounded-full bg-slate-100 overflow-hidden flex gap-[1.5px]">
                {tokenSplit.cachePct > 0 && (
                  <div
                    style={{ width: `${tokenSplit.cachePct}%` }}
                    className="h-full bg-emerald-400 transition-[width] duration-300"
                  />
                )}
                {tokenSplit.inputPct > 0 && (
                  <div
                    style={{ width: `${tokenSplit.inputPct}%` }}
                    className="h-full bg-blue-500 transition-[width] duration-300"
                  />
                )}
                {tokenSplit.outputPct > 0 && (
                  <div
                    style={{ width: `${tokenSplit.outputPct}%` }}
                    className="h-full bg-indigo-500 transition-[width] duration-300"
                  />
                )}
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10.5px] text-slate-500 font-mono tabular-nums">
                <span className="inline-flex items-center gap-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-blue-500" />
                  输入 {formatCompact(overview?.inputTokens ?? localTokenStats.promptTokens)}
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-indigo-500" />
                  输出 {formatCompact(overview?.outputTokens ?? localTokenStats.completionTokens)}
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                  缓存 {formatCompact(overview?.cacheReadTokens ?? 0)}
                </span>
              </div>
            </div>
          </div>

          {/* Quadrant 2: Requests & Reliability */}
          <div className="p-4 flex flex-col justify-between gap-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold text-slate-500">请求</span>
              {overview && overview.successRate !== null && (
                <span
                  className={`text-[10px] font-semibold px-1.5 py-0.5 rounded-md font-mono tabular-nums ${
                    overview.successRate >= 95
                      ? 'bg-emerald-50 text-emerald-700 border border-emerald-200/70'
                      : overview.successRate >= 85
                      ? 'bg-blue-50 text-blue-700 border border-blue-200/70'
                      : 'bg-rose-50 text-rose-700 border border-rose-200/70'
                  }`}
                >
                  成功 {overview.successRate}%
                </span>
              )}
            </div>
            <div className="text-[26px] leading-none font-bold text-slate-900 font-mono tabular-nums tracking-tight">
              {(overview?.totalRequests ?? localTokenStats.totalRequests).toLocaleString()}
            </div>
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[10.5px] text-slate-500">
              {overview && overview.failedRequests > 0 ? (
                <span className="text-rose-600 font-medium font-mono tabular-nums">
                  {overview.failedRequests} 次失败
                </span>
              ) : (
                <span className="text-emerald-600 font-medium">0 次失败</span>
              )}
              {overview && overview.cancelledRequests > 0 && (
                <>
                  <span className="text-slate-300">·</span>
                  <span className="text-slate-500 font-mono tabular-nums">
                    {overview.cancelledRequests} 次已取消
                  </span>
                </>
              )}
              {overview && (
                <>
                  <span className="text-slate-300">·</span>
                  <span className="font-mono tabular-nums">{overview.sessionCount} 个会话</span>
                </>
              )}
            </div>
          </div>
        </div>

        {/* Bottom Half of 2x2 Bento */}
        <div className="grid grid-cols-1 sm:grid-cols-2 divide-y sm:divide-y-0 sm:divide-x divide-slate-200/55 border-t border-slate-200/55">
          {/* Quadrant 3: Cache Hit Rate */}
          <div className="p-4 flex flex-col justify-between gap-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold text-slate-500">缓存命中率</span>
              {overview && overview.cacheReadTokens > 0 && (
                <span className="text-[10px] font-medium text-emerald-700 bg-emerald-50/90 border border-emerald-200/60 px-1.5 py-0.5 rounded-md font-mono tabular-nums">
                  省 {formatCompact(overview.cacheReadTokens)} 输入
                </span>
              )}
            </div>
            <div className="text-[24px] leading-none font-bold text-slate-900 font-mono tabular-nums tracking-tight">
              {overview?.cacheHitRate !== null && overview?.cacheHitRate !== undefined
                ? `${overview.cacheHitRate.toFixed(overview.cacheHitRate >= 10 ? 1 : 2)}%`
                : '—'}
            </div>
            <div className="h-2 w-full rounded-full bg-slate-100/90 overflow-hidden">
              <div
                style={{
                  width: `${Math.max(0, Math.min(100, overview?.cacheHitRate ?? 0))}%`,
                }}
                className="h-full rounded-full bg-gradient-to-r from-emerald-400 to-emerald-500 transition-[width] duration-500 ease-out"
              />
            </div>
          </div>

          {/* Quadrant 4: Output Speed & Latency */}
          <div className="p-4 flex flex-col justify-between gap-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold text-slate-500">输出速度</span>
              {overview && overview.timedRequests > 0 && (
                <span className="text-[10px] font-mono tabular-nums text-slate-400">
                  {overview.timedRequests} 次计时
                </span>
              )}
            </div>
            <div className="flex items-baseline gap-1.5">
              <span className="text-[24px] leading-none font-bold text-slate-900 font-mono tabular-nums tracking-tight">
                {overview?.tokensPerSec != null ? overview.tokensPerSec : '—'}
              </span>
              {overview?.tokensPerSec != null && (
                <span className="text-[11px] font-medium text-slate-500">token/秒</span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[10.5px] text-slate-500 font-mono tabular-nums">
              {overview?.avgTtftMs != null ? (
                <>
                  <span>首字平均 {formatSeconds(overview.avgTtftMs)}</span>
                  <span className="text-slate-300">·</span>
                </>
              ) : null}
              <span>
                单轮均耗时 {formatSeconds(overview?.avgDurationMs ?? null)}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* 3. Model Speed & Usage Ranking (NO provider tab!) */}
      <div className="liquid-glass rounded-2xl p-4 border border-white/90 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <h4 className="text-xs font-bold text-slate-800">模型速度与用量</h4>
            {selectedModel !== 'all' ? (
              <button
                type="button"
                onClick={() => setSelectedModel('all')}
                className="text-[10px] px-1.5 py-0.5 rounded-md bg-blue-50 text-blue-600 hover:bg-blue-100 border border-blue-200/70 inline-flex items-center gap-0.5 cursor-pointer transition-colors"
              >
                <span className="truncate max-w-[130px] font-mono">{selectedModel}</span>
                <span className="material-symbols-outlined text-[12px]">close</span>
              </button>
            ) : (
              <span className="text-[10px] text-slate-400">点击模型可快速筛选</span>
            )}
          </div>

          <div className="inline-flex items-center p-0.5 rounded-lg bg-slate-200/55 border border-white/80 shrink-0">
            {(
              [
                { value: 'tokens', label: '按用量' },
                { value: 'speed', label: '按速度' },
              ] as const
            ).map((opt) => {
              const active = modelSort === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setModelSort(opt.value)}
                  className={`relative px-2 py-0.5 rounded-[6px] text-[10.5px] font-medium transition-colors cursor-pointer ${
                    active ? 'text-slate-900 font-semibold' : 'text-slate-500 hover:text-slate-800'
                  }`}
                >
                  {active && (
                    <motion.span
                      layoutId="usage-model-sort-pill"
                      transition={IOS_SEGMENT_SPRING}
                      className="absolute inset-0 rounded-[6px] bg-white shadow-2xs"
                    />
                  )}
                  <span className="relative z-10">{opt.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {sortedModels.length === 0 ? (
          <div className="py-6 text-center text-[11px] text-slate-400">
            当前筛选范围内暂无模型调用记录
          </div>
        ) : (
          <div className="overflow-x-auto no-scrollbar">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="text-[10px] font-semibold text-slate-400 border-b border-slate-200/60">
                  <th className="pb-2 pr-3 font-medium">模型</th>
                  <th className="pb-2 px-2 text-right font-medium whitespace-nowrap">速度</th>
                  <th className="pb-2 px-2 text-right font-medium whitespace-nowrap">
                    {overview?.avgTtftMs != null ? '首字 / 均耗时' : '均耗时'}
                  </th>
                  <th className="pb-2 px-2 text-right font-medium whitespace-nowrap">缓存命中</th>
                  <th className="pb-2 px-2 text-right font-medium whitespace-nowrap">Token</th>
                  <th className="pb-2 pl-2 text-right font-medium whitespace-nowrap">请求</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/45 text-[11.5px]">
                {sortedModels.map((row) => {
                  const isSelected = selectedModel === row.model;
                  return (
                    <tr
                      key={row.model}
                      onClick={() => setSelectedModel(isSelected ? 'all' : row.model)}
                      className={`group cursor-pointer transition-colors ${
                        isSelected ? 'bg-blue-50/70' : 'hover:bg-slate-50/80'
                      }`}
                    >
                      <td className="py-2.5 pr-3 max-w-[220px]">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span
                            className={`font-semibold truncate ${
                              isSelected ? 'text-blue-700' : 'text-slate-800'
                            }`}
                            title={row.model}
                          >
                            {row.model}
                          </span>
                          {row.isRemoved && (
                            <span className="text-[9.5px] px-1.5 py-0.2 rounded bg-slate-100 text-slate-400 shrink-0">
                              已移除
                            </span>
                          )}
                          {row.failedRequests > 0 && (
                            <span
                              className="w-1.5 h-1.5 rounded-full bg-rose-400 shrink-0"
                              title={`${row.failedRequests} 次失败`}
                            />
                          )}
                        </div>
                        <div className="mt-1 h-1 w-28 rounded-full bg-slate-100 overflow-hidden">
                          <div
                            style={{ width: `${Math.max(4, Math.min(100, row.sharePct))}%` }}
                            className="h-full rounded-full bg-gradient-to-r from-blue-500 to-indigo-400"
                          />
                        </div>
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono tabular-nums text-slate-700 whitespace-nowrap">
                        {row.tokensPerSec != null ? (
                          <span>
                            <strong className="font-semibold text-slate-900">{row.tokensPerSec}</strong>
                            <span className="text-[10px] text-slate-400 ml-0.5">tok/s</span>
                          </span>
                        ) : (
                          <span className="text-slate-300">—</span>
                        )}
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono tabular-nums text-slate-600 whitespace-nowrap">
                        {row.avgTtftMs != null
                          ? `${(row.avgTtftMs / 1000).toFixed(1)}s`
                          : row.avgDurationMs != null
                          ? `${(row.avgDurationMs / 1000).toFixed(1)}s`
                          : '—'}
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono tabular-nums whitespace-nowrap">
                        {row.cacheHitRate != null ? (
                          <span
                            className={`px-1.5 py-0.5 rounded-md text-[10.5px] font-medium ${
                              row.cacheHitRate >= 70
                                ? 'bg-emerald-50 text-emerald-700'
                                : row.cacheHitRate >= 30
                                ? 'bg-blue-50 text-blue-700'
                                : 'bg-slate-100 text-slate-500'
                            }`}
                          >
                            {row.cacheHitRate}%
                          </span>
                        ) : (
                          <span className="text-slate-300">—</span>
                        )}
                      </td>
                      <td
                        className="py-2.5 px-2 text-right font-mono tabular-nums text-slate-800 font-medium whitespace-nowrap"
                        title={`输入 ${row.inputTokens.toLocaleString()} · 输出 ${row.outputTokens.toLocaleString()} · 缓存 ${row.cacheReadTokens.toLocaleString()}`}
                      >
                        {formatCompact(row.totalTokens)}
                      </td>
                      <td className="py-2.5 pl-2 text-right font-mono tabular-nums text-slate-600 whitespace-nowrap">
                        {row.requests}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* 4. 53-Week Activity Heatmap */}
      <div className="liquid-glass rounded-2xl p-4 border border-white/90 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h4 className="text-xs font-bold text-slate-800">用量热力图</h4>
            <p className="text-[10.5px] text-slate-400 mt-0.5">
              最近 53 周每日活跃
              {heatmap && heatmap.activeDays > 0
                ? ` · 活跃 ${heatmap.activeDays} 天 · 连续 ${heatmap.currentStreak} 天`
                : ''}
            </p>
          </div>
          <div className="inline-flex items-center p-0.5 rounded-lg bg-slate-200/55 border border-white/80 shrink-0">
            {(
              [
                { value: 'tokens', label: 'Token' },
                { value: 'requests', label: '请求' },
              ] as const
            ).map((opt) => {
              const active = heatmapMetric === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setHeatmapMetric(opt.value)}
                  className={`relative px-2 py-0.5 rounded-[6px] text-[10.5px] font-medium transition-colors cursor-pointer ${
                    active ? 'text-slate-900 font-semibold' : 'text-slate-500 hover:text-slate-800'
                  }`}
                >
                  {active && (
                    <motion.span
                      layoutId="usage-heatmap-metric-pill"
                      transition={IOS_SEGMENT_SPRING}
                      className="absolute inset-0 rounded-[6px] bg-white shadow-2xs"
                    />
                  )}
                  <span className="relative z-10">{opt.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Heatmap Matrix */}
        <div
          className="relative select-none"
          onMouseLeave={() => setHoveredDay(null)}
        >
          {/* Floating Hover Tooltip (crisp Apple frosted card, never covers legend) */}
          {hoveredDay && (
            <div
              style={{
                left: `${Math.max(14, Math.min(86, hoveredDay.xPct))}%`,
                bottom: 'calc(100% + 6px)',
              }}
              className="pointer-events-none absolute -translate-x-1/2 z-30 px-2.5 py-1.5 rounded-xl bg-white/95 backdrop-blur-md text-slate-900 shadow-[0_8px_24px_rgba(15,23,42,0.14)] border border-slate-200/90 whitespace-nowrap"
            >
              <div className="text-[11px] font-semibold text-slate-900">
                {formatChineseDate(hoveredDay.day.date, hoveredDay.day.weekday)}
              </div>
              <div className="text-[10.5px] text-slate-500 font-mono tabular-nums mt-0.5">
                {hoveredDay.day.requests > 0
                  ? `${formatCompact(hoveredDay.day.tokens)} Token · ${hoveredDay.day.requests} 次请求`
                  : '无请求'}
              </div>
            </div>
          )}

          {/* Month Header Row */}
          <div className="flex items-center pl-[30px] mb-1">
            <div
              className="flex-1 grid text-[9.5px] text-slate-400 leading-none"
              style={{
                gridTemplateColumns: `repeat(${Math.max(1, heatmapGrid.weeks.length)}, minmax(0, 1fr))`,
              }}
            >
              {heatmapGrid.weeks.map((_, colIdx) => {
                const found = heatmapGrid.monthLabels.find((m) => m.col === colIdx);
                return (
                  <span key={colIdx} className="whitespace-nowrap overflow-visible">
                    {found ? found.label : ''}
                  </span>
                );
              })}
            </div>
          </div>

          {/* Weekday Labels + 53-Column Cell Grid */}
          <div className="flex gap-1.5 items-stretch">
            <div className="w-[24px] flex flex-col justify-between text-[9px] text-slate-400 leading-none py-[1px] shrink-0">
              <span>周一</span>
              <span>周三</span>
              <span>周五</span>
              <span>周日</span>
            </div>

            <div
              className="flex-1 grid gap-[2.5px]"
              style={{
                gridTemplateColumns: `repeat(${Math.max(1, heatmapGrid.weeks.length)}, minmax(0, 1fr))`,
              }}
            >
              {heatmapGrid.weeks.map((week, colIdx) => (
                <div key={colIdx} className="flex flex-col gap-[2.5px]">
                  {week.map((day, rowIdx) => {
                    if (!day) {
                      return <div key={rowIdx} className="aspect-square rounded-[2.5px]" />;
                    }
                    const val = heatmapMetric === 'tokens' ? day.tokens : day.requests;
                    const max =
                      heatmapMetric === 'tokens'
                        ? heatmap?.maxTokens || 0
                        : heatmap?.maxRequests || 0;
                    const lvl = heatmapLevel(val, max);
                    const isHovered = hoveredDay?.day.date === day.date;
                    return (
                      <div
                        key={day.date}
                        onMouseEnter={() =>
                          setHoveredDay({
                            day,
                            xPct: ((colIdx + 0.5) / Math.max(1, heatmapGrid.weeks.length)) * 100,
                            rowIndex: rowIdx,
                          })
                        }
                        className={`aspect-square rounded-[2.5px] transition-transform duration-100 ${
                          HEATMAP_COLORS[lvl]
                        } ${isHovered ? 'ring-1 ring-slate-800/70 scale-125 relative z-10' : ''}`}
                      />
                    );
                  })}
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* Heatmap Footer Summary & Legend */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-[10px] text-slate-400">
          <div className="flex items-center gap-3 font-mono tabular-nums">
            <span>活跃日均 {formatCompact(heatmap?.dailyAvgTokens || 0)} Token</span>
            <span>最长连续 {heatmap?.longestStreak || 0} 天</span>
          </div>
          <div className="flex items-center gap-1">
            <span>少</span>
            {HEATMAP_COLORS.map((cls, idx) => (
              <span key={idx} className={`w-2.5 h-2.5 rounded-[2.5px] ${cls}`} />
            ))}
            <span>多</span>
          </div>
        </div>
      </div>

      {/* 5. Context Health & Prompt Composition Card */}
      <div className="liquid-glass rounded-2xl p-4 border border-white/90 space-y-4">
        {/* Header with Health Score Ring */}
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1.5 min-w-0">
            <div className="flex items-center gap-2">
              <div className="w-6 h-6 rounded-lg bg-blue-50 border border-blue-100 text-blue-600 flex items-center justify-center shrink-0">
                <span className="material-symbols-outlined text-[15px]">monitoring</span>
              </div>
              <h4 className="text-xs font-bold text-slate-800">上下文健康度</h4>
              <span className="text-[10.5px] text-slate-400 font-mono tabular-nums">
                {health?.requestCount || 0} 次请求 · {health?.sessionCount || 0} 个会话
              </span>
            </div>

            {health && health.tags.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                {health.tags.map((tag) => {
                  const cls = tagClasses(tag.tone);
                  return (
                    <span
                      key={tag.label}
                      className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10.5px] font-medium border ${cls.pill}`}
                    >
                      <span className={`w-1.5 h-1.5 rounded-full ${cls.dot}`} />
                      {tag.label}
                    </span>
                  );
                })}
              </div>
            )}
          </div>

          {/* Animated Circular Health Ring */}
          <div className="flex flex-col items-center shrink-0">
            <div className="relative w-[54px] h-[54px] flex items-center justify-center">
              <svg className="w-full h-full -rotate-90" viewBox="0 0 54 54">
                <circle
                  cx="27"
                  cy="27"
                  r={ringRadius}
                  fill="none"
                  stroke="#e2e8f0"
                  strokeWidth="4.2"
                />
                <circle
                  cx="27"
                  cy="27"
                  r={ringRadius}
                  fill="none"
                  stroke={ringColors.stroke}
                  strokeWidth="4.2"
                  strokeLinecap="round"
                  strokeDasharray={ringCircumference}
                  strokeDashoffset={ringOffset}
                  className="transition-[stroke-dashoffset] duration-700 ease-out"
                />
              </svg>
              <span
                className={`absolute text-sm font-bold font-mono tabular-nums ${ringColors.text}`}
              >
                {health?.overallScore != null ? health.overallScore : '—'}
              </span>
            </div>
            <span className={`text-[10px] font-semibold mt-0.5 ${ringColors.badge}`}>
              {health?.grade || '暂无'}
            </span>
          </div>
        </div>

        {/* 4 Dimension Score Bars (2x2) */}
        <div className="grid grid-cols-2 gap-x-6 gap-y-2.5">
          {(health?.dimensions || []).map((dim) => {
            const ratio = dim.max > 0 ? dim.score / dim.max : 0;
            return (
              <div key={dim.key} className="flex items-center gap-2.5">
                <span className="text-[11px] text-slate-600 w-11 shrink-0">{dim.label}</span>
                <div className="flex-1 h-1.5 rounded-full bg-slate-100 overflow-hidden">
                  <div
                    style={{ width: `${Math.max(0, Math.min(100, ratio * 100))}%` }}
                    className={`h-full rounded-full transition-[width] duration-500 ease-out ${dimensionBarColor(
                      ratio
                    )}`}
                  />
                </div>
                <span className="text-[10.5px] font-mono tabular-nums text-slate-500 w-9 text-right shrink-0">
                  {dim.score}/{dim.max}
                </span>
              </div>
            );
          })}
        </div>

        {/* 6 Context Metrics Grid (3x2) */}
        <div className="grid grid-cols-3 gap-3 pt-3 border-t border-slate-200/55">
          <div>
            <div className="text-[10px] text-slate-400">典型提示词</div>
            <div className="text-sm font-bold text-slate-800 font-mono tabular-nums mt-0.5">
              {health?.metrics.typicalPromptTokens ? formatCompact(health.metrics.typicalPromptTokens) : '—'}
            </div>
          </div>
          <div>
            <div className="text-[10px] text-slate-400">最大上下文</div>
            <div className="text-sm font-bold text-slate-800 font-mono tabular-nums mt-0.5">
              {health?.metrics.maxPromptTokens ? formatCompact(health.metrics.maxPromptTokens) : '—'}
            </div>
          </div>
          <div>
            <div className="text-[10px] text-slate-400">起步大小</div>
            <div className="text-sm font-bold text-slate-800 font-mono tabular-nums mt-0.5">
              {health?.metrics.initialPromptTokens ? formatCompact(health.metrics.initialPromptTokens) : '—'}
            </div>
          </div>
          <div>
            <div className="text-[10px] text-slate-400">每轮增长</div>
            <div className="text-sm font-bold text-slate-800 font-mono tabular-nums mt-0.5">
              {health?.metrics.growthPerTurnTokens
                ? `+${formatCompact(health.metrics.growthPerTurnTokens)}`
                : '—'}
            </div>
          </div>
          <div>
            <div className="text-[10px] text-slate-400">缓存命中</div>
            <div className="text-sm font-bold text-slate-800 font-mono tabular-nums mt-0.5">
              {health?.metrics.cacheHitRate != null ? `${health.metrics.cacheHitRate}%` : '—'}
            </div>
          </div>
          <div>
            <div className="text-[10px] text-slate-400">平均深度</div>
            <div className="text-sm font-bold text-slate-800 font-mono tabular-nums mt-0.5">
              {health?.metrics.avgTurnsPerSession ? `${health.metrics.avgTurnsPerSession} 轮` : '—'}
            </div>
          </div>
        </div>

        {/* Prompt Composition Stacked Bar */}
        {health && health.composition.length > 0 && (
          <div className="space-y-2 pt-3 border-t border-slate-200/55">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold text-slate-600">提示词构成</span>
              <span className="text-[10px] text-slate-400">基于历史会话消息分布</span>
            </div>
            <div className="h-2.5 w-full rounded-full bg-slate-100 overflow-hidden flex gap-[2px]">
              {health.composition.map((seg) => (
                <div
                  key={seg.key}
                  style={{ width: `${seg.pct}%`, backgroundColor: seg.color }}
                  title={`${seg.label} ${seg.pct}%`}
                  className="h-full first:rounded-l-full last:rounded-r-full transition-[width] duration-500 ease-out"
                />
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1 text-[10.5px] text-slate-600">
              {health.composition.map((seg) => (
                <span key={seg.key} className="inline-flex items-center gap-1.5 font-mono tabular-nums">
                  <span
                    className="w-2 h-2 rounded-full shrink-0"
                    style={{ backgroundColor: seg.color }}
                  />
                  <span className="font-sans text-slate-600">{seg.label}</span>
                  <span className="text-slate-800 font-semibold">{seg.pct}%</span>
                </span>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
