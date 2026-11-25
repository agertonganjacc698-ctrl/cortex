import React, { useEffect, useMemo, useRef, useState } from 'react';
import { coreHttpBase } from '../chat/SupervisionDrawer';
import {
  SOURCE_META_KEYS,
  SOURCE_META_LABELS,
  classifyUnifiedViewState,
  createUnifiedTasksController,
  formatAttributionLabel,
  formatExecutionStatus,
  formatRecordTime,
  formatSourceLabel,
  formatVerificationStatus,
  resolveVerifiedLinks,
  type BadgeTone,
  type UnifiedTaskRecord,
  type UnifiedTasksController,
  type UnifiedTasksViewState,
} from '../../lib/unifiedTasks';

const TONE_CLASS: Record<BadgeTone, string> = {
  slate: 'bg-slate-100 text-slate-600 border-slate-200',
  blue: 'bg-blue-50 text-blue-700 border-blue-200',
  sky: 'bg-sky-50 text-sky-700 border-sky-200',
  amber: 'bg-amber-50 text-amber-700 border-amber-200',
  violet: 'bg-violet-50 text-violet-700 border-violet-200',
  emerald: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  rose: 'bg-rose-50 text-rose-700 border-rose-200',
};

const SOURCE_BADGE_CLASS: Record<string, string> = {
  kanban: 'bg-indigo-50 text-indigo-700 border-indigo-200',
  run: 'bg-blue-50 text-blue-700 border-blue-200',
  staged_workflow: 'bg-cyan-50 text-cyan-700 border-cyan-200',
  subagent: 'bg-amber-50 text-amber-800 border-amber-200',
  handoff: 'bg-purple-50 text-purple-700 border-purple-200',
};

const EVIDENCE_FIELD_LABELS: Record<string, string> = {
  refType: '引用类型',
  summary: '摘要',
  status: '状态',
  generatedAt: '生成时间',
  verificationStatus: '验证状态',
  passedChecks: '通过检查项',
  totalChecks: '检查项总数',
  manualApproved: '人工复核结论',
  approved: '复核通过',
  by: '复核方',
  assignee: '指派对象',
  currentAttemptId: '当前尝试 ID',
  latestAttemptStatus: '最近尝试状态',
  mode: '运行模式',
  approvedPlanVersion: '已批准计划版本',
  permissionMode: '权限模式',
  stageCount: '阶段数',
  taskCount: '阶段任务数',
  artifactCount: '产物数',
  role: '角色',
  sessionKey: '会话键',
  attemptId: '尝试 ID',
  attemptCount: '尝试次数',
  attemptRelation: '尝试归属',
  verdict: '验收结论',
  sourceSessionId: '声明的原会话 ID',
  declaredSourceRunId: '声明的来源 Run ID',
  sourceRunRelation: 'Run 关联状态',
  deliveredAttemptId: '已回传尝试 ID',
  deliverySessionId: '账本回传会话 ID',
  deliveredAt: '回传时间',
  fromProfileId: '发起 Profile',
  toProfileId: '接收 Profile',
};

function formatEvidenceValue(key: string, value: unknown): string {
  if (value === null || value === undefined || value === '') return '暂无';
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (key === 'generatedAt' && typeof value === 'string') return formatRecordTime(value);
  if (typeof value === 'number') return String(value);
  if (key === 'attemptRelation' && typeof value === 'string') return ({ current: '当前尝试', stale: '过期尝试', unscoped: '尝试不明', legacy_unscoped: '历史记录，尝试不明' } as Record<string, string>)[value] || value;
  if (key === 'sourceRunRelation' && value === 'unverified') return '未验证';
  if (key === 'sourceRunRelation' && value === 'verified') return '已验证';
  if (key === 'sourceRunRelation' && value === 'absent') return '无声明';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

const EvidenceBlock: React.FC<{
  title: string;
  data: Record<string, unknown> | null;
}> = ({ title, data }) => {
  const entries = data
    ? Object.entries(data).filter(([, value]) => value !== undefined)
    : [];

  return (
    <div className="rounded-xl bg-slate-50/80 border border-slate-200/70 px-3 py-2.5 space-y-1.5">
      <div className="text-[10px] font-semibold text-slate-600">{title}</div>
      {!data || entries.length === 0 ? (
        <div className="text-[10px] text-slate-400">暂无</div>
      ) : (
        <dl className="space-y-1 text-[10px]">
          {entries.map(([key, value]) => (
            <div key={key} className="flex items-start justify-between gap-3">
              <dt className="text-slate-400 shrink-0">
                {EVIDENCE_FIELD_LABELS[key] || key}
              </dt>
              <dd className="text-slate-700 text-right break-words whitespace-pre-wrap font-mono text-[9.5px]">
                {formatEvidenceValue(key, value)}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
};

export interface UnifiedTaskRecordsHeaderMeta {
  loading: boolean;
  includeArchived: boolean;
  totalReturned: number | null;
  generatedAt: string | null;
  isTruncated: boolean;
  hasSelection: boolean;
  refresh: () => void;
  toggleIncludeArchived: () => void;
  clearSelection: () => void;
}

interface UnifiedTaskRecordsViewProps {
  active: boolean;
  profileId: string;
  onHeaderMetaChange?: (meta: UnifiedTaskRecordsHeaderMeta) => void;
}

export const UnifiedTaskRecordsView: React.FC<UnifiedTaskRecordsViewProps> = ({
  active,
  profileId,
  onHeaderMetaChange,
}) => {
  const controllerRef = useRef<UnifiedTasksController | null>(null);
  const ensureController = (): UnifiedTasksController => {
    if (!controllerRef.current) {
      controllerRef.current = createUnifiedTasksController({
        initialProfileId: profileId,
        getBaseUrl: coreHttpBase,
      });
    }
    return controllerRef.current;
  };

  const [viewState, setViewState] = useState<UnifiedTasksViewState>(() =>
    ensureController().getState()
  );
  const [sourceFilter, setSourceFilter] = useState<string>('all');

  useEffect(() => {
    const controller = ensureController();
    const unsubscribe = controller.subscribe(setViewState);
    setViewState(controller.getState());
    return () => {
      unsubscribe();
      controller.dispose();
      controllerRef.current = null;
    };
  }, []);

  // Synchronously drop old Profile data on switch; load only when view is active.
  useEffect(() => {
    const controller = ensureController();
    setSourceFilter('all');
    if (controller.getState().profileId !== profileId) {
      controller.setProfile(profileId, { autoLoad: active });
      return;
    }
    if (active && !controller.getState().data && !controller.getState().loading) {
      void controller.refresh();
    }
  }, [active, profileId]);

  const classification = useMemo(
    () =>
      classifyUnifiedViewState({
        loading: viewState.loading,
        error: viewState.error,
        data: viewState.data,
      }),
    [viewState.loading, viewState.error, viewState.data]
  );

  // Publish lightweight read-only controls to parent modal header/footer.
  useEffect(() => {
    if (!onHeaderMetaChange) return;
    const controller = controllerRef.current;
    onHeaderMetaChange({
      loading: viewState.loading,
      includeArchived: viewState.includeArchived,
      totalReturned: viewState.data ? viewState.data.totalReturned : null,
      generatedAt: viewState.data?.generatedAt || null,
      isTruncated: classification.isTruncated,
      hasSelection: viewState.selectedRecordKey !== null,
      refresh: () => {
        if (controller) void controller.refresh();
      },
      toggleIncludeArchived: () => {
        if (!controller) return;
        controller.setIncludeArchived(!controller.getState().includeArchived, {
          autoLoad: active,
        });
      },
      clearSelection: () => {
        if (controller) controller.selectRecord(null);
      },
    });
  }, [
    active,
    classification.isTruncated,
    onHeaderMetaChange,
    viewState.data,
    viewState.includeArchived,
    viewState.loading,
    viewState.selectedRecordKey,
  ]);

  const records = viewState.data?.records ?? [];
  const filteredRecords = useMemo(() => {
    if (sourceFilter === 'all') return records;
    return records.filter((item) => item.source === sourceFilter);
  }, [records, sourceFilter]);

  const selectedRecord: UnifiedTaskRecord | null = useMemo(() => {
    if (!viewState.selectedRecordKey) return null;
    return (
      records.find((item) => item.recordKey === viewState.selectedRecordKey) || null
    );
  }, [records, viewState.selectedRecordKey]);

  const resolvedLinks = useMemo(() => {
    if (!selectedRecord) return [];
    return resolveVerifiedLinks(selectedRecord, records);
  }, [selectedRecord, records]);

  const handleRefresh = () => {
    void controllerRef.current?.refresh();
  };

  const handleSelect = (recordKey: string | null) => {
    controllerRef.current?.selectRecord(recordKey);
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
      {/* Status & diagnostic banners */}
      <div className="px-4 pt-2.5 space-y-2 shrink-0">
        {classification.kind === 'request_error' && viewState.error && (
          <div className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50/95 px-3 py-2 text-[10.5px] leading-relaxed text-rose-700">
            <span className="material-symbols-outlined text-[15px] shrink-0">error</span>
            <div className="flex-1 min-w-0 break-words">
              <div className="font-semibold">任务记录加载失败（当前未展示任何旧 Profile 数据）</div>
              <div className="mt-0.5 text-rose-600">{viewState.error}</div>
            </div>
            <button
              type="button"
              onClick={handleRefresh}
              className="px-2.5 py-1 rounded-lg bg-white border border-rose-200 text-rose-600 text-[10px] font-semibold shrink-0 cursor-pointer hover:bg-rose-50"
            >
              重试
            </button>
          </div>
        )}

        {(classification.kind === 'partial_error' ||
          classification.kind === 'all_sources_error') &&
          classification.erroredSources.length > 0 && (
            <div className="rounded-xl border border-amber-200 bg-amber-50/95 px-3 py-2 text-[10.5px] leading-relaxed text-amber-800 space-y-1">
              <div className="flex items-center gap-1.5 font-semibold">
                <span className="material-symbols-outlined text-[15px] shrink-0">warning</span>
                <span>
                  {classification.kind === 'all_sources_error'
                    ? '当前可用数据源全部读取失败或受限'
                    : '部分数据源读取受限或失败，已继续展示其余健康来源的记录'}
                </span>
              </div>
              <ul className="pl-5 list-disc space-y-0.5 text-[10px] text-amber-900/90">
                {classification.erroredSources.map((item) => (
                  <li key={item.key}>{item.hint}</li>
                ))}
              </ul>
            </div>
          )}

        {classification.isTruncated && (
          <div className="flex items-center gap-2 rounded-xl border border-blue-200 bg-blue-50/90 px-3 py-1.5 text-[10px] text-blue-700">
            <span className="material-symbols-outlined text-[15px] shrink-0">info</span>
            <span>
              当前返回结果已发生截断（共返回 {viewState.data?.totalReturned ?? records.length}{' '}
              条记录，不代表当前 Profile 的完整历史集合
              {classification.truncatedSources.length > 0
                ? `；截断来源：${classification.truncatedSources
                    .map((key) => SOURCE_META_LABELS[key])
                    .join('、')}`
                : ''}
              ）。
            </span>
          </div>
        )}

        {/* Source summary strip */}
        {viewState.data && (
          <div className="flex items-center gap-1.5 flex-wrap">
            <button
              type="button"
              onClick={() => setSourceFilter('all')}
              className={`px-2 py-1 rounded-lg text-[10px] font-semibold border transition-colors cursor-pointer ${
                sourceFilter === 'all'
                  ? 'bg-slate-800 text-white border-slate-800'
                  : 'bg-white/75 text-slate-600 border-slate-200 hover:bg-white'
              }`}
            >
              全部来源 · {viewState.data.totalReturned} 条记录
            </button>
            {SOURCE_META_KEYS.map((metaKey) => {
              const meta = viewState.data!.sources[metaKey];
              const sourceValue =
                metaKey === 'runs'
                  ? 'run'
                  : metaKey === 'stagedWorkflows'
                    ? 'staged_workflow'
                    : metaKey === 'subagents'
                      ? 'subagent'
                      : metaKey === 'handoffs'
                        ? 'handoff'
                        : 'kanban';
              const activeFilter = sourceFilter === sourceValue;
              const statusText =
                meta.status === 'not_initialized'
                  ? '未初始化'
                  : meta.status === 'error'
                    ? meta.error?.code === 'WAL_COMPANION_MISSING'
                      ? '只读受限'
                      : meta.partial
                        ? `${meta.count} 条·部分异常`
                        : '读取失败'
                    : `${meta.count} 条`;

              return (
                <button
                  key={metaKey}
                  type="button"
                  onClick={() => setSourceFilter(activeFilter ? 'all' : sourceValue)}
                  className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[10px] font-medium border transition-colors cursor-pointer ${
                    activeFilter
                      ? 'bg-blue-600 text-white border-blue-600'
                      : meta.status === 'error'
                        ? 'bg-amber-50/90 text-amber-800 border-amber-200 hover:bg-amber-100/80'
                        : meta.status === 'not_initialized'
                          ? 'bg-slate-50/80 text-slate-400 border-slate-200/70 hover:bg-white'
                          : 'bg-white/75 text-slate-600 border-slate-200 hover:bg-white'
                  }`}
                  title={
                    meta.status === 'error' && meta.error
                      ? `${SOURCE_META_LABELS[metaKey]}：${meta.error.message}`
                      : `${SOURCE_META_LABELS[metaKey]}（${statusText}）`
                  }
                >
                  <span>{SOURCE_META_LABELS[metaKey]}</span>
                  <span className="opacity-80 tabular-nums">{statusText}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Main list area */}
      <div className="flex-1 min-h-0 overflow-y-auto no-scrollbar px-4 py-3">
        {viewState.loading && !viewState.data && (
          <div className="rounded-2xl border border-blue-100 bg-blue-50/80 px-4 py-6 text-[11px] text-blue-700 flex items-center justify-center gap-2">
            <span className="material-symbols-outlined text-[17px] animate-spin">
              progress_activity
            </span>
            正在只读加载 Profile「{profileId}」的任务记录…
          </div>
        )}

        {!viewState.loading && classification.kind === 'not_initialized' && (
          <div className="rounded-2xl border border-slate-200/80 bg-white/70 px-5 py-10 text-center space-y-1.5">
            <span className="material-symbols-outlined text-[28px] text-slate-300">
              inventory_2
            </span>
            <div className="text-xs font-semibold text-slate-700">
              当前 Profile 尚未初始化任何任务数据源
            </div>
            <p className="text-[10.5px] text-slate-500 max-w-md mx-auto leading-relaxed">
              看板、运行记录、阶段工作流、子 Agent 与跨 Profile 交接均尚未建立存储。
              本视图为严格只读查询，不会自动建库、修复或启动调度。
            </p>
          </div>
        )}

        {!viewState.loading && classification.kind === 'empty' && (
          <div className="rounded-2xl border border-slate-200/80 bg-white/70 px-5 py-10 text-center space-y-1.5">
            <span className="material-symbols-outlined text-[28px] text-slate-300">
              inbox
            </span>
            <div className="text-xs font-semibold text-slate-700">
              当前 Profile 暂无任务记录
            </div>
            <p className="text-[10.5px] text-slate-500">
              已初始化的数据源当前均为空（共 0 条记录
              {viewState.includeArchived ? '，已包含归档' : '，未包含归档'}）。
            </p>
          </div>
        )}

        {viewState.data && records.length > 0 && filteredRecords.length === 0 && (
          <div className="rounded-2xl border border-slate-200/80 bg-white/70 px-5 py-8 text-center text-[11px] text-slate-500">
            当前筛选来源下暂无记录（全部来源共 {records.length} 条记录）。
          </div>
        )}

        {filteredRecords.length > 0 && (
          <div className="rounded-2xl border border-white/80 bg-white/75 backdrop-blur-sm overflow-hidden shadow-xs">
            <div className="grid grid-cols-[minmax(0,1.8fr)_120px_115px_125px_138px] gap-2 px-3.5 py-2 border-b border-slate-200/70 bg-slate-50/70 text-[9.5px] font-bold uppercase tracking-wider text-slate-400">
              <span>标题</span>
              <span>来源类型</span>
              <span>执行状态</span>
              <span>验证状态</span>
              <span className="text-right">最近更新时间</span>
            </div>
            <ul className="divide-y divide-slate-200/60 m-0 p-0 list-none">
              {filteredRecords.map((record) => {
                const execStatus = formatExecutionStatus(record.rawStatus);
                const verifyStatus = formatVerificationStatus(record.verificationStatus);
                const isSelected = viewState.selectedRecordKey === record.recordKey;
                return (
                  <li key={record.recordKey}>
                    <button
                      type="button"
                      onClick={() => handleSelect(record.recordKey)}
                      className={`w-full grid grid-cols-[minmax(0,1.8fr)_120px_115px_125px_138px] gap-2 items-center px-3.5 py-2.5 text-left transition-colors cursor-pointer ${
                        isSelected
                          ? 'bg-blue-50/80'
                          : 'hover:bg-white/95'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="text-[11.5px] font-semibold text-slate-800 truncate">
                          {record.title || '未知'}
                        </div>
                        <div className="mt-0.5 flex items-center gap-1.5 text-[9px] text-slate-400 font-mono truncate">
                          <span className="truncate" title={record.recordKey}>
                            {record.rawId}
                          </span>
                          {record.verifiedLinks.length > 0 && (
                            <span className="shrink-0 font-sans text-blue-600">
                              · {record.verifiedLinks.length} 条已确认关联
                            </span>
                          )}
                        </div>
                      </div>

                      <div>
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded-full text-[9.5px] font-semibold border ${
                            SOURCE_BADGE_CLASS[record.source] ||
                            'bg-slate-100 text-slate-600 border-slate-200'
                          }`}
                        >
                          {formatSourceLabel(record.source)}
                        </span>
                      </div>

                      <div>
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded-full text-[9.5px] font-semibold border ${
                            TONE_CLASS[execStatus.tone]
                          }`}
                          title={`原始状态：${record.rawStatus}`}
                        >
                          {execStatus.label}
                        </span>
                      </div>

                      <div>
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded-full text-[9.5px] font-semibold border ${
                            TONE_CLASS[verifyStatus.tone]
                          }`}
                          title={`验证状态：${record.verificationStatus}`}
                        >
                          {verifyStatus.label}
                        </span>
                      </div>

                      <div className="text-right font-mono text-[9.5px] text-slate-500 tabular-nums">
                        {formatRecordTime(record.updatedAt)}
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>

      {/* Read-only record detail slide-over drawer (matches KanbanCardDrawer style) */}
      {selectedRecord && (
        <div className="fixed inset-0 z-[170] font-body select-none">
          <div
            className="absolute inset-0 bg-slate-900/20 backdrop-blur-xs"
            onClick={() => handleSelect(null)}
          />
          <aside className="absolute right-0 top-0 h-full w-[480px] max-w-[94vw] bg-white/95 backdrop-blur-xl border-l border-white/80 shadow-2xl flex flex-col animate-in slide-in-from-right duration-200">
            <header className="px-5 py-4 border-b border-slate-200/70 shrink-0">
              <div className="flex items-start gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span
                      className={`text-[9px] font-bold border rounded-full px-2 py-0.5 ${
                        SOURCE_BADGE_CLASS[selectedRecord.source] ||
                        'bg-slate-100 text-slate-600 border-slate-200'
                      }`}
                    >
                      {formatSourceLabel(selectedRecord.source)}
                    </span>
                    <span
                      className={`text-[9px] font-bold border rounded-full px-2 py-0.5 ${
                        TONE_CLASS[formatExecutionStatus(selectedRecord.rawStatus).tone]
                      }`}
                    >
                      执行：{formatExecutionStatus(selectedRecord.rawStatus).label}
                    </span>
                    <span
                      className={`text-[9px] font-bold border rounded-full px-2 py-0.5 ${
                        TONE_CLASS[
                          formatVerificationStatus(selectedRecord.verificationStatus).tone
                        ]
                      }`}
                    >
                      验证：{formatVerificationStatus(selectedRecord.verificationStatus).label}
                    </span>
                  </div>
                  <h3 className="mt-1.5 text-sm font-bold text-slate-800 leading-snug break-words">
                    {selectedRecord.title || '未知'}
                  </h3>
                </div>
                <button
                  type="button"
                  onClick={() => handleSelect(null)}
                  className="w-7 h-7 shrink-0 rounded-full hover:bg-slate-100 text-slate-500 flex items-center justify-center cursor-pointer"
                  title="关闭详情"
                >
                  <span className="material-symbols-outlined text-[17px]">close</span>
                </button>
              </div>
            </header>

            <div className="flex-1 min-h-0 overflow-y-auto no-scrollbar px-5 py-4 space-y-5">
              {/* Section 1: Basic Info */}
              <section className="space-y-2">
                <h4 className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-slate-400">
                  <span className="material-symbols-outlined text-[14px]">badge</span>
                  基本信息（只读）
                </h4>
                <div className="grid grid-cols-2 gap-2 text-[10px]">
                  <div className="col-span-2 rounded-xl bg-slate-50/80 border border-slate-200/70 px-2.5 py-2">
                    <div className="text-[9px] text-slate-400">统一记录标识（recordKey）</div>
                    <div className="mt-0.5 font-mono text-[9.5px] text-slate-700 break-all">
                      {selectedRecord.recordKey}
                    </div>
                  </div>
                  <div className="rounded-xl bg-slate-50/80 border border-slate-200/70 px-2.5 py-2">
                    <div className="text-[9px] text-slate-400">原始 ID（rawId）</div>
                    <div className="mt-0.5 font-mono text-[9.5px] text-slate-700 break-all">
                      {selectedRecord.rawId || '未知'}
                    </div>
                  </div>
                  <div className="rounded-xl bg-slate-50/80 border border-slate-200/70 px-2.5 py-2">
                    <div className="text-[9px] text-slate-400">最近更新时间</div>
                    <div className="mt-0.5 font-mono text-[9.5px] text-slate-700">
                      {formatRecordTime(selectedRecord.updatedAt)}
                    </div>
                  </div>
                  <div className="rounded-xl bg-slate-50/80 border border-slate-200/70 px-2.5 py-2">
                    <div className="text-[9px] text-slate-400">所属 Profile</div>
                    <div className="mt-0.5 font-semibold text-slate-700 truncate">
                      {selectedRecord.profileScope || '未知'}
                    </div>
                  </div>
                  <div className="rounded-xl bg-slate-50/80 border border-slate-200/70 px-2.5 py-2">
                    <div className="text-[9px] text-slate-400">归属判定</div>
                    <div className="mt-0.5 text-slate-700 truncate">
                      {formatAttributionLabel(selectedRecord.profileAttribution)}
                    </div>
                  </div>
                  <div className="rounded-xl bg-slate-50/80 border border-slate-200/70 px-2.5 py-2">
                    <div className="text-[9px] text-slate-400">执行状态（原始值）</div>
                    <div className="mt-0.5 text-slate-700">
                      {formatExecutionStatus(selectedRecord.rawStatus).label}
                      <span className="ml-1 font-mono text-[9px] text-slate-400">
                        ({selectedRecord.rawStatus || 'unknown'})
                      </span>
                    </div>
                  </div>
                  <div className="rounded-xl bg-slate-50/80 border border-slate-200/70 px-2.5 py-2">
                    <div className="text-[9px] text-slate-400">验证状态（独立判定）</div>
                    <div className="mt-0.5 text-slate-700">
                      {formatVerificationStatus(selectedRecord.verificationStatus).label}
                      <span className="ml-1 font-mono text-[9px] text-slate-400">
                        ({selectedRecord.verificationStatus || 'unknown'})
                      </span>
                    </div>
                  </div>
                </div>
              </section>

              {/* Section 2: Verified Links */}
              <section className="space-y-2">
                <h4 className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-slate-400">
                  <span className="material-symbols-outlined text-[14px]">link</span>
                  已确认关联记录（{resolvedLinks.length}）
                </h4>
                {resolvedLinks.length === 0 ? (
                  <div className="rounded-xl bg-slate-50/80 border border-slate-200/70 px-3 py-2.5 text-[10px] text-slate-400">
                    暂无代码外键确认的关联记录（不根据标题、时间或 traceId 猜测关联）。
                  </div>
                ) : (
                  <ul className="space-y-1.5 m-0 p-0 list-none">
                    {resolvedLinks.map((item, idx) => (
                      <li
                        key={`${item.link.relation}:${item.link.targetRecordKey}:${idx}`}
                        className="rounded-xl border border-slate-200/80 bg-white/80 px-3 py-2 space-y-1"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[10px] font-semibold text-slate-700">
                            {item.relationLabel}
                          </span>
                          <span className="font-mono text-[9px] text-slate-400">
                            依据：{item.link.evidenceField}
                          </span>
                        </div>
                        {item.available && item.targetRecord ? (
                          <button
                            type="button"
                            onClick={() => handleSelect(item.targetRecord!.recordKey)}
                            className="w-full flex items-center justify-between gap-2 rounded-lg bg-blue-50/70 hover:bg-blue-100/70 border border-blue-200/70 px-2.5 py-1.5 text-left transition-colors cursor-pointer"
                          >
                            <div className="min-w-0">
                              <div className="text-[10.5px] font-semibold text-blue-800 truncate">
                                {item.targetRecord.title || item.targetRecord.rawId}
                              </div>
                              <div className="font-mono text-[9px] text-blue-600/80 truncate">
                                {formatSourceLabel(item.targetRecord.source)} ·{' '}
                                {item.targetRecord.recordKey}
                              </div>
                            </div>
                            <span className="material-symbols-outlined text-[14px] text-blue-600 shrink-0">
                              chevron_right
                            </span>
                          </button>
                        ) : (
                          <div className="rounded-lg bg-slate-50 border border-slate-200/70 px-2.5 py-1.5 space-y-0.5">
                            <div className="font-mono text-[9px] text-slate-500 break-all">
                              {item.link.targetRecordKey}
                            </div>
                            <div className="text-[9.5px] text-amber-700">
                              {item.unavailableReason}
                            </div>
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              {/* Section 3: Evidence Refs */}
              <section className="space-y-2">
                <h4 className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-slate-400">
                  <span className="material-symbols-outlined text-[14px]">fact_check</span>
                  已有报告与验证证据（仅展示接口实际返回）
                </h4>
                <div className="space-y-2">
                  <EvidenceBlock
                    title="执行/分派信息（assignment）"
                    data={selectedRecord.evidenceRefs.assignment}
                  />
                  <EvidenceBlock
                    title="结果/报告摘要（report）"
                    data={selectedRecord.evidenceRefs.report}
                  />
                  <EvidenceBlock
                    title="验证/复核证据（review）"
                    data={selectedRecord.evidenceRefs.review}
                  />
                </div>
                <p className="text-[9.5px] text-slate-400 leading-relaxed">
                  说明：仅展示接口实际提供的字段与摘要；若无完整报告正文或可访问引用，不生成虚假打开链接。
                </p>
              </section>

              {/* Section 4: Extra Source Metadata */}
              {Object.keys(selectedRecord.meta || {}).length > 0 && (
                <section className="space-y-2">
                  <h4 className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-slate-400">
                    <span className="material-symbols-outlined text-[14px]">data_object</span>
                    来源附加信息（meta）
                  </h4>
                  <EvidenceBlock title="只读元数据" data={selectedRecord.meta} />
                </section>
              )}
            </div>
          </aside>
        </div>
      )}
    </div>
  );
};

export default UnifiedTaskRecordsView;
