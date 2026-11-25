import { coreFetch } from '../../lib/coreAuth';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useUIStore } from '../../store/useUIStore';
import { useKanbanStore } from '../../store/useKanbanStore';
import { useProfileStore } from '../../store/useProfileStore';
import { SelectMenu } from '../layout/SelectMenu';
import { KanbanColumn } from './KanbanColumn';
import { KanbanCardDrawer } from './KanbanCardDrawer';
import {
  UnifiedTaskRecordsView,
  type UnifiedTaskRecordsHeaderMeta,
} from './UnifiedTaskRecordsView';
import { formatRecordTime } from '../../lib/unifiedTasks';
import { withProfileParam } from '../../lib/profiles';
import {
  SupervisionPanel,
  coreHttpBase,
  type SupervisionPayload,
} from '../chat/SupervisionDrawer';
import {
  BOARD_STATUSES,
  KANBAN_WORKSPACE_KIND_LABELS,
  KANBAN_WORKSPACE_KINDS,
} from '../../lib/kanban';
import type {
  KanbanStatus,
  KanbanTask,
  KanbanWorkspaceKind,
} from '../../lib/kanban';

const inputClass =
  'w-full bg-white/80 border border-slate-200 rounded-xl px-3 py-2 text-[11px] text-slate-700 outline-none focus:ring-2 focus:ring-blue-500/30';

const PRIORITY_OPTIONS = [
  { value: 0, label: 'P0 · 普通' },
  { value: 1, label: 'P1 · 低' },
  { value: 2, label: 'P2 · 中' },
  { value: 3, label: 'P3 · 高' },
  { value: 4, label: 'P4 · 紧急' },
];

function emptyColumns(): Record<KanbanStatus, KanbanTask[]> {
  return {
    triage: [],
    todo: [],
    ready: [],
    running: [],
    blocked: [],
    review: [],
    done: [],
    archived: [],
  };
}

export const KanbanBoardModal: React.FC = () => {
  const { isKanbanOpen, kanbanView, setKanbanOpen, setKanbanView } = useUIStore();
  const {
    profileId,
    tasks,
    includeArchived,
    createOpen,
    loading,
    detailLoading,
    error,
    actionKey,
    lastEventId,
    selectedTaskId,
    setBoardOpen,
    setIncludeArchived,
    setCreateOpen,
    clearError,
    load,
    openTask,
    createTask,
    tick,
  } = useKanbanStore();
  const currentProfileId = useProfileStore((state) => state.currentProfileId);
  const profiles = useProfileStore((state) => state.profiles);
  const isBoardView = kanbanView === 'board';
  const isRecordsView = kanbanView === 'records';
  const isPendingView = kanbanView === 'pending';
  const [supervisionData, setSupervisionData] = useState<SupervisionPayload | null>(null);
  const [supervisionLoading, setSupervisionLoading] = useState(false);

  const loadSupervision = useCallback(async () => {
    const profileSnapshot = currentProfileId;
    setSupervisionLoading(true);
    try {
      const res = await coreFetch(
        `${coreHttpBase()}${withProfileParam('/api/supervision', profileSnapshot)}`,
        { cache: 'no-store' }
      );
      if (!res.ok) return;
      const payload = (await res.json()) as SupervisionPayload;
      if (useProfileStore.getState().currentProfileId === profileSnapshot) {
        setSupervisionData(payload);
      }
    } catch {
      // Quietly ignore when Core bridge is restarting.
    } finally {
      setSupervisionLoading(false);
    }
  }, [currentProfileId]);

  useEffect(() => {
    if (!isKanbanOpen) return;
    void loadSupervision();
  }, [isKanbanOpen, isPendingView, loadSupervision]);

  const pendingCount = supervisionData?.pendingCount ?? 0;

  const [recordsMeta, setRecordsMeta] =
    useState<UnifiedTaskRecordsHeaderMeta | null>(null);
  const recordsMetaRef = useRef<UnifiedTaskRecordsHeaderMeta | null>(null);
  const handleRecordsMetaChange = useCallback(
    (meta: UnifiedTaskRecordsHeaderMeta) => {
      recordsMetaRef.current = meta;
      setRecordsMeta(meta);
    },
    []
  );

  // Create form state.
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [assignee, setAssignee] = useState(currentProfileId);
  const [priority, setPriority] = useState(0);
  const [workspaceKind, setWorkspaceKind] =
    useState<KanbanWorkspaceKind>('scratch');
  const [workspacePath, setWorkspacePath] = useState('');
  const [workspaceRepoRoot, setWorkspaceRepoRoot] = useState('');
  const [workspaceBaseRef, setWorkspaceBaseRef] = useState('');
  const [branch, setBranch] = useState('');
  const [maxRuntime, setMaxRuntime] = useState('');
  const [maxRetries, setMaxRetries] = useState('');

  // Polling and initial loading only run while the Kanban board view itself is open.
  // Opening the read-only "任务记录" or "待处理" view must NOT touch /api/kanban/* or create kanban.db.
  useEffect(() => {
    setBoardOpen(isKanbanOpen && isBoardView);
    return () => setBoardOpen(false);
  }, [isKanbanOpen, isBoardView, setBoardOpen]);

  // Reset the create form each time the dialog is opened.
  useEffect(() => {
    if (!createOpen) return;
    setTitle('');
    setBody('');
    setAssignee(currentProfileId);
    setPriority(0);
    setWorkspaceKind('scratch');
    setWorkspacePath('');
    setWorkspaceRepoRoot('');
    setWorkspaceBaseRef('');
    setBranch('');
    setMaxRuntime('');
    setMaxRetries('');
  }, [createOpen, currentProfileId]);

  useEffect(() => {
    if (!isKanbanOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (isRecordsView) {
        if (recordsMetaRef.current?.hasSelection) {
          recordsMetaRef.current.clearSelection();
          return;
        }
        setKanbanOpen(false);
        return;
      }
      const state = useKanbanStore.getState();
      if (state.createOpen) {
        state.setCreateOpen(false);
        return;
      }
      if (state.selectedTaskId) {
        state.closeTask();
        return;
      }
      setKanbanOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isKanbanOpen, isRecordsView, setKanbanOpen]);

  const tasksByStatus = useMemo(() => {
    const grouped = emptyColumns();
    for (const task of tasks) {
      if (grouped[task.status]) grouped[task.status].push(task);
    }
    return grouped;
  }, [tasks]);

  const assigneeOptions = useMemo(() => {
    const ids = profiles.map((profile) => profile.id);
    if (currentProfileId && !ids.includes(currentProfileId)) {
      ids.unshift(currentProfileId);
    }
    return ids;
  }, [profiles, currentProfileId]);

  const busy = actionKey !== null;
  const runtimeNumber = maxRuntime.trim() ? Number(maxRuntime) : undefined;
  const retriesNumber = maxRetries.trim() ? Number(maxRetries) : undefined;
  const runtimeInvalid =
    runtimeNumber !== undefined &&
    (!Number.isInteger(runtimeNumber) || runtimeNumber < 1);
  const retriesInvalid =
    retriesNumber !== undefined &&
    (!Number.isInteger(retriesNumber) || retriesNumber < 0);
  const dirPathMissing =
    workspaceKind === 'dir' && !workspacePath.trim();
  const pathNotAbsolute =
    (workspaceKind === 'dir' ||
      (workspaceKind === 'worktree' && workspacePath.trim().length > 0)) &&
    !workspacePath.trim().startsWith('/');
  // New worktree cards must name the source Git top-level so the dispatcher
  // can bind a managed worktree. Legacy unbound cards are still readable.
  const repoRootMissing =
    workspaceKind === 'worktree' && !workspaceRepoRoot.trim();
  const repoRootNotAbsolute =
    workspaceKind === 'worktree' &&
    workspaceRepoRoot.trim().length > 0 &&
    !workspaceRepoRoot.trim().startsWith('/');
  const canCreate =
    Boolean(title.trim()) &&
    !busy &&
    !runtimeInvalid &&
    !retriesInvalid &&
    !dirPathMissing &&
    !pathNotAbsolute &&
    !repoRootMissing &&
    !repoRootNotAbsolute;

  const activeProfileId = isBoardView ? profileId : currentProfileId;
  const profileLabel =
    profiles.find((profile) => profile.id === activeProfileId)?.description ||
    activeProfileId;

  const handleCreate = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canCreate) return;
    const created = await createTask({
      title: title.trim(),
      body: body.trim() || undefined,
      assignee: assignee || currentProfileId || profileId,
      priority,
      workspace_kind: workspaceKind,
      workspace_path:
        workspaceKind === 'scratch' ? undefined : workspacePath.trim() || undefined,
      workspace_repo_root:
        workspaceKind === 'worktree'
          ? workspaceRepoRoot.trim() || undefined
          : undefined,
      workspace_base_ref:
        workspaceKind === 'worktree'
          ? workspaceBaseRef.trim() || undefined
          : undefined,
      branch: workspaceKind === 'worktree' ? branch.trim() || undefined : undefined,
      max_runtime_seconds: runtimeNumber,
      max_retries: retriesNumber,
    });
    if (!created) return;
    setCreateOpen(false);
    void openTask(created.id);
  };

  if (!isKanbanOpen) return null;

  return (
    <div className="fixed inset-0 z-[130] flex items-center justify-center font-body select-none">
      <div
        className="absolute inset-0 bg-slate-900/25 backdrop-blur-md"
        onClick={() => setKanbanOpen(false)}
      />

      <div className="relative z-10 w-[96vw] max-w-[1560px] h-[88vh] max-h-[940px] liquid-glass-extreme rounded-3xl border border-white/80 shadow-2xl flex flex-col overflow-hidden">
        <header className="px-5 py-3.5 border-b border-white/70 flex items-center gap-3 shrink-0">
          <span className="material-symbols-outlined text-[22px] text-blue-600">
            {isRecordsView ? 'receipt_long' : isPendingView ? 'inbox' : 'view_kanban'}
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-bold text-slate-800">
                {isRecordsView ? '任务记录' : isPendingView ? '待处理' : '任务板'}
              </h2>
              <span className="text-[9px] font-semibold uppercase tracking-wider text-slate-400">
                {isRecordsView ? 'Unified · Read-Only' : isPendingView ? 'Supervision' : 'Kanban'}
              </span>
            </div>
            <p className="text-[10px] text-slate-500 truncate">
              当前 Agent：
              <span className="font-semibold text-slate-600">{activeProfileId}</span>
              {profileLabel && profileLabel !== activeProfileId && (
                <span className="text-slate-400"> · {profileLabel}</span>
              )}
              {isRecordsView ? (
                <span className="text-slate-400">
                  {' '}
                  ·{' '}
                  {recordsMeta?.totalReturned !== null &&
                  recordsMeta?.totalReturned !== undefined
                    ? `${recordsMeta.totalReturned} 条记录${
                        recordsMeta.isTruncated ? '（已截断）' : ''
                      }`
                    : recordsMeta?.loading
                      ? '加载中…'
                      : '只读视图'}
                </span>
              ) : isPendingView ? (
                <span className="text-slate-400"> · {pendingCount} 项待介入</span>
              ) : (
                <span className="text-slate-400"> · {tasks.length} 张卡片</span>
              )}
            </p>
          </div>

          {/* Unified view switcher: Kanban board / Task Records / Pending Supervision */}
          <div
            role="tablist"
            aria-label="任务视图切换"
            className="flex items-center gap-0.5 p-0.5 rounded-xl bg-white/70 border border-slate-200/80 shrink-0"
          >
            <button
              type="button"
              role="tab"
              aria-selected={isBoardView}
              onClick={() => setKanbanView('board')}
              className={`px-2.5 py-1 rounded-lg text-[10px] font-semibold transition-colors cursor-pointer ${
                isBoardView
                  ? 'bg-blue-600 text-white shadow-xs'
                  : 'text-slate-600 hover:bg-white'
              }`}
            >
              看板
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={isRecordsView}
              onClick={() => setKanbanView('records')}
              className={`px-2.5 py-1 rounded-lg text-[10px] font-semibold transition-colors cursor-pointer ${
                isRecordsView
                  ? 'bg-blue-600 text-white shadow-xs'
                  : 'text-slate-600 hover:bg-white'
              }`}
            >
              任务记录
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={isPendingView}
              onClick={() => setKanbanView('pending')}
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[10px] font-semibold transition-colors cursor-pointer ${
                isPendingView
                  ? 'bg-blue-600 text-white shadow-xs'
                  : 'text-slate-600 hover:bg-white'
              }`}
            >
              <span>待处理</span>
              {pendingCount > 0 && (
                <span
                  className={`rounded-full px-1.5 text-[9px] font-bold leading-4 tabular-nums ${
                    isPendingView
                      ? 'bg-white/25 text-white'
                      : 'bg-amber-500 text-white'
                  }`}
                >
                  {pendingCount}
                </span>
              )}
            </button>
          </div>

          <div className="ml-auto flex items-center gap-1.5">
            {isRecordsView ? (
              <>
                <button
                  type="button"
                  onClick={() => recordsMeta?.toggleIncludeArchived()}
                  disabled={recordsMeta?.loading}
                  className={`flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-[10px] font-semibold border cursor-pointer disabled:opacity-40 ${
                    recordsMeta?.includeArchived
                      ? 'bg-slate-700 text-white border-slate-700'
                      : 'bg-white/70 text-slate-600 border-slate-200 hover:bg-white'
                  }`}
                  title={
                    recordsMeta?.includeArchived
                      ? '隐藏已归档看板卡片'
                      : '包含已归档看板卡片'
                  }
                >
                  <span className="material-symbols-outlined text-[15px]">
                    archive
                  </span>
                  {recordsMeta?.includeArchived ? '隐藏归档' : '含归档'}
                </button>
                <button
                  type="button"
                  onClick={() => recordsMeta?.refresh()}
                  disabled={recordsMeta?.loading}
                  className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-white/70 hover:bg-white text-slate-600 text-[10px] font-semibold border border-slate-200 disabled:opacity-40 cursor-pointer"
                  title="手动刷新任务记录（无后台轮询）"
                >
                  <span
                    className={`material-symbols-outlined text-[15px] ${
                      recordsMeta?.loading ? 'animate-spin' : ''
                    }`}
                  >
                    refresh
                  </span>
                  刷新
                </button>
              </>
            ) : isPendingView ? (
              <button
                type="button"
                onClick={() => void loadSupervision()}
                disabled={supervisionLoading}
                className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-white/70 hover:bg-white text-slate-600 text-[10px] font-semibold border border-slate-200 disabled:opacity-40 cursor-pointer"
                title="刷新待处理列表"
              >
                <span
                  className={`material-symbols-outlined text-[15px] ${
                    supervisionLoading ? 'animate-spin' : ''
                  }`}
                >
                  refresh
                </span>
                刷新
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => setCreateOpen(true)}
                  disabled={busy}
                  className="flex items-center gap-1 px-3 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-[10px] font-semibold shadow-sm disabled:opacity-40 cursor-pointer"
                  title="新建任务"
                >
                  <span className="material-symbols-outlined text-[15px]">add</span>
                  新建任务
                </button>
                <button
                  type="button"
                  onClick={() => setIncludeArchived(!includeArchived)}
                  className={`flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-[10px] font-semibold border cursor-pointer ${
                    includeArchived
                      ? 'bg-slate-700 text-white border-slate-700'
                      : 'bg-white/70 text-slate-600 border-slate-200 hover:bg-white'
                  }`}
                  title={includeArchived ? '隐藏归档列' : '显示归档列'}
                >
                  <span className="material-symbols-outlined text-[15px]">
                    archive
                  </span>
                  {includeArchived ? '隐藏归档' : '显示归档'}
                </button>
                <button
                  type="button"
                  onClick={() => void tick()}
                  disabled={busy || loading}
                  className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-white/70 text-slate-600 text-[10px] font-semibold border border-slate-200 hover:bg-white disabled:opacity-40 cursor-pointer"
                  title="立即运行一次 dispatcher（领取 ready / review 卡片）"
                >
                  <span
                    className={`material-symbols-outlined text-[15px] ${
                      actionKey === 'tick' ? 'animate-pulse text-blue-600' : ''
                    }`}
                  >
                    bolt
                  </span>
                  调度
                </button>
                <button
                  type="button"
                  onClick={() => void load()}
                  disabled={loading || busy}
                  className="w-7 h-7 rounded-full bg-white/70 hover:bg-white text-slate-600 border border-slate-200 flex items-center justify-center disabled:opacity-40 cursor-pointer"
                  title="刷新任务板"
                >
                  <span
                    className={`material-symbols-outlined text-[16px] ${
                      loading ? 'animate-spin' : ''
                    }`}
                  >
                    refresh
                  </span>
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => setKanbanOpen(false)}
              className="w-7 h-7 rounded-full hover:bg-white/80 text-slate-500 flex items-center justify-center cursor-pointer"
              title="关闭窗口"
            >
              <span className="material-symbols-outlined text-[17px]">close</span>
            </button>
          </div>
        </header>

        {isRecordsView ? (
          <>
            <UnifiedTaskRecordsView
              active={isKanbanOpen && isRecordsView}
              profileId={currentProfileId}
              onHeaderMetaChange={handleRecordsMetaChange}
            />
            <footer className="px-5 py-2 border-t border-white/70 flex items-center justify-between gap-3 shrink-0 text-[9px] text-slate-400">
              <span className="flex items-center gap-3">
                <span>只读聚合查询 · 手动刷新（无自动轮询）</span>
                {recordsMeta?.generatedAt && (
                  <span className="font-mono">
                    快照：{formatRecordTime(recordsMeta.generatedAt)}
                  </span>
                )}
              </span>
              <span>
                数量按来源记录数统计，不擅自合并去重；执行完成与验证通过分别展示。
              </span>
            </footer>
          </>
        ) : isPendingView ? (
          <>
            <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 no-scrollbar">
              <SupervisionPanel
                profileId={currentProfileId}
                data={supervisionData}
                loading={supervisionLoading}
                onRefresh={() => void loadSupervision()}
                onClose={() => setKanbanOpen(false)}
                wideLayout
              />
            </div>
            <footer className="px-5 py-2 border-t border-white/70 flex items-center justify-between gap-3 shrink-0 text-[9px] text-slate-400">
              <span>汇总当前 Agent 的待审批计划、交接提问与人工验收项</span>
              <span>点击「前往处理」可直接跳转对应会话或任务板</span>
            </footer>
          </>
        ) : (
          <>
            {error && (
              <div className="mx-4 mt-2 flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50/95 px-3 py-2 text-[10.5px] leading-relaxed text-rose-700 shrink-0">
                <span className="material-symbols-outlined text-[15px] shrink-0">
                  error
                </span>
                <span className="flex-1 break-words">{error}</span>
                <button
                  type="button"
                  onClick={() => void load()}
                  className="px-2 py-0.5 rounded-md bg-white border border-rose-200 text-rose-600 text-[9px] font-semibold shrink-0 cursor-pointer"
                >
                  重试
                </button>
                <button
                  type="button"
                  onClick={() => clearError()}
                  className="text-rose-400 hover:text-rose-600 shrink-0 cursor-pointer"
                  title="关闭错误"
                >
                  <span className="material-symbols-outlined text-[14px]">close</span>
                </button>
              </div>
            )}

            {loading && tasks.length === 0 && (
              <div className="mx-4 mt-2 rounded-xl border border-blue-100 bg-blue-50/90 px-3 py-2 text-[10.5px] text-blue-700 flex items-center gap-2 shrink-0">
                <span className="material-symbols-outlined text-[15px] animate-spin">
                  progress_activity
                </span>
                正在加载当前 Profile 的任务板…
              </div>
            )}

            {!loading && tasks.length === 0 && (
              <div className="mx-4 mt-2 rounded-xl border border-slate-200 bg-white/60 px-3 py-2 text-[10.5px] text-slate-500 flex items-center gap-2 shrink-0">
                <span className="material-symbols-outlined text-[15px] text-slate-400">
                  info
                </span>
                当前 Agent 暂无任务
                {includeArchived ? '（含归档）' : '（或仅有已归档任务）'}。点击
                「新建任务」创建第一张卡片。
              </div>
            )}

            <div className="kanban-board-scroll flex-1 min-h-0 overflow-x-auto overflow-y-hidden px-4 py-3">
              <div className="flex gap-2 h-full min-w-full">
                {BOARD_STATUSES.map((status) => (
                  <KanbanColumn
                    key={status}
                    status={status}
                    tasks={tasksByStatus[status]}
                    selectedTaskId={selectedTaskId}
                    onOpenTask={(taskId) => void openTask(taskId)}
                  />
                ))}
                {includeArchived && (
                  <KanbanColumn
                    status="archived"
                    tasks={tasksByStatus.archived}
                    selectedTaskId={selectedTaskId}
                    onOpenTask={(taskId) => void openTask(taskId)}
                  />
                )}
              </div>
            </div>

            <footer className="px-5 py-2 border-t border-white/70 flex items-center justify-between gap-3 shrink-0 text-[9px] text-slate-400">
              <span className="flex items-center gap-3">
                <span className="inline-flex items-center gap-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                  每 2 秒同步事件
                </span>
                <span className="font-mono">
                  event #{lastEventId}
                  {detailLoading ? ' · detail…' : ''}
                </span>
                {actionKey && (
                  <span className="text-blue-500 font-mono">{actionKey}</span>
                )}
              </span>
              <span>
                移动 / 阻塞 / 评审请在卡片详情中操作；重复 claim 与依赖由服务器裁决。
              </span>
            </footer>
          </>
        )}

        {/* Create task dialog */}
        {isBoardView && createOpen && (
          <div className="absolute inset-0 z-30 flex items-center justify-center p-4">
            <div
              className="absolute inset-0 bg-slate-900/25 backdrop-blur-sm"
              onClick={() => {
                if (!busy) setCreateOpen(false);
              }}
            />
            <form
              onSubmit={(event) => void handleCreate(event)}
              className="relative z-10 w-[580px] max-w-full max-h-full overflow-y-auto no-scrollbar rounded-3xl bg-white/95 border border-white shadow-2xl"
            >
              <header className="px-5 py-3.5 border-b border-slate-200/70 flex items-center gap-2 sticky top-0 bg-white/95 backdrop-blur z-10">
                <span className="material-symbols-outlined text-[19px] text-blue-600">
                  add_task
                </span>
                <div className="min-w-0 flex-1">
                  <h3 className="text-xs font-bold text-slate-800">新建任务</h3>
                  <p className="text-[9px] text-slate-400">
                    写入 Profile「{profileId}」的任务板
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setCreateOpen(false)}
                  disabled={busy}
                  className="w-7 h-7 rounded-full hover:bg-slate-100 text-slate-500 flex items-center justify-center disabled:opacity-40 cursor-pointer"
                  title="关闭"
                >
                  <span className="material-symbols-outlined text-[16px]">
                    close
                  </span>
                </button>
              </header>

              <div className="px-5 py-4 space-y-3">
                <div>
                  <label className="block text-[10px] font-semibold text-slate-500 mb-1">
                    标题 <span className="text-rose-500">*</span>
                  </label>
                  <input
                    value={title}
                    onChange={(event) => setTitle(event.target.value)}
                    placeholder="例如：修复登录超时并补充回归测试"
                    className={inputClass}
                    autoFocus
                  />
                </div>

                <div>
                  <label className="block text-[10px] font-semibold text-slate-500 mb-1">
                    说明 / Body
                  </label>
                  <textarea
                    value={body}
                    onChange={(event) => setBody(event.target.value)}
                    rows={3}
                    placeholder="目标、验收条件、上下文…"
                    className={`${inputClass} resize-none`}
                  />
                </div>

                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-[10px] font-semibold text-slate-500 mb-1">
                      Assignee
                    </label>
                    <SelectMenu
                      value={assignee}
                      options={assigneeOptions.map((id) => ({
                        value: id,
                        label: `${id}${id === currentProfileId ? '（当前）' : ''}`,
                      }))}
                      onChange={(value) => setAssignee(value)}
                      ariaLabel="Assignee"
                      className={inputClass}
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-semibold text-slate-500 mb-1">
                      优先级
                    </label>
                    <SelectMenu
                      value={priority}
                      options={PRIORITY_OPTIONS}
                      onChange={(value) => setPriority(value)}
                      ariaLabel="优先级"
                      className={inputClass}
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-[10px] font-semibold text-slate-500 mb-1">
                    工作区
                  </label>
                  <SelectMenu
                    value={workspaceKind}
                    options={KANBAN_WORKSPACE_KINDS.map((kind) => ({
                      value: kind,
                      label: KANBAN_WORKSPACE_KIND_LABELS[kind],
                    }))}
                    onChange={(value) => setWorkspaceKind(value)}
                    ariaLabel="工作区类型"
                    className={inputClass}
                  />
                  <p className="mt-1 text-[9px] text-slate-400">
                    {workspaceKind === 'scratch'
                      ? '由服务器分配临时目录，任务完成后清理。'
                      : workspaceKind === 'dir'
                        ? '共享现有目录，路径必须是绝对路径。'
                        : '为任务创建独立 git worktree；branch 留空时自动生成。'}
                  </p>
                </div>

                {workspaceKind !== 'scratch' && (
                  <div>
                    <label className="block text-[10px] font-semibold text-slate-500 mb-1">
                      {workspaceKind === 'worktree' ? '旧版工作区路径' : '工作区路径'}
                      {workspaceKind === 'dir' ? (
                        <span className="text-rose-500"> *</span>
                      ) : (
                        <span className="text-slate-400">（可选）</span>
                      )}
                    </label>
                    <input
                      value={workspacePath}
                      onChange={(event) => setWorkspacePath(event.target.value)}
                      placeholder={
                        workspaceKind === 'worktree'
                          ? '通常留空；源仓库请填写下方「源仓库根目录」'
                          : '/absolute/path/to/dir'
                      }
                      className={`${inputClass} font-mono ${
                        pathNotAbsolute || dirPathMissing
                          ? 'border-rose-300 ring-1 ring-rose-200'
                          : ''
                      }`}
                    />
                    {(pathNotAbsolute || dirPathMissing) && (
                      <p className="mt-1 text-[9px] text-rose-500">
                        需要绝对路径（以 / 开头）。
                      </p>
                    )}
                  </div>
                )}

                {workspaceKind === 'worktree' && (
                  <>
                    <div>
                      <label className="block text-[10px] font-semibold text-slate-500 mb-1">
                        源仓库根目录（Git 顶层）
                        <span className="text-rose-500"> *</span>
                      </label>
                      <input
                        value={workspaceRepoRoot}
                        onChange={(event) =>
                          setWorkspaceRepoRoot(event.target.value)
                        }
                        placeholder="/absolute/path/to/source-repo"
                        className={`${inputClass} font-mono ${
                          repoRootMissing || repoRootNotAbsolute
                            ? 'border-rose-300 ring-1 ring-rose-200'
                            : ''
                        }`}
                      />
                      <p className="mt-1 text-[9px] text-slate-400">
                        必须是源 Git 仓库工作树的顶层绝对路径；派发时会在此仓库下绑定受管 worktree。
                      </p>
                      {(repoRootMissing || repoRootNotAbsolute) && (
                        <p className="mt-1 text-[9px] text-rose-500">
                          需要源仓库顶层绝对路径（以 / 开头）。
                        </p>
                      )}
                    </div>
                    <div>
                      <label className="block text-[10px] font-semibold text-slate-500 mb-1">
                        Base Ref（可选）
                      </label>
                      <input
                        value={workspaceBaseRef}
                        onChange={(event) =>
                          setWorkspaceBaseRef(event.target.value)
                        }
                        placeholder="留空则使用源仓库 HEAD，例如 main 或提交 SHA"
                        className={`${inputClass} font-mono`}
                      />
                    </div>
                  </>
                )}

                {workspaceKind === 'worktree' && (
                  <div>
                    <label className="block text-[10px] font-semibold text-slate-500 mb-1">
                      Branch（可选）
                    </label>
                    <input
                      value={branch}
                      onChange={(event) => setBranch(event.target.value)}
                      placeholder="留空则自动生成 wt/<task-id>"
                      className={`${inputClass} font-mono`}
                    />
                  </div>
                )}

                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-[10px] font-semibold text-slate-500 mb-1">
                      最长运行时间（秒，可选）
                    </label>
                    <input
                      value={maxRuntime}
                      onChange={(event) => setMaxRuntime(event.target.value)}
                      inputMode="numeric"
                      placeholder="例如 3600"
                      className={`${inputClass} ${
                        runtimeInvalid ? 'border-rose-300 ring-1 ring-rose-200' : ''
                      }`}
                    />
                    {runtimeInvalid && (
                      <p className="mt-1 text-[9px] text-rose-500">
                        必须是 ≥ 1 的整数。
                      </p>
                    )}
                  </div>
                  <div>
                    <label className="block text-[10px] font-semibold text-slate-500 mb-1">
                      最大重试次数（可选）
                    </label>
                    <input
                      value={maxRetries}
                      onChange={(event) => setMaxRetries(event.target.value)}
                      inputMode="numeric"
                      placeholder="例如 2"
                      className={`${inputClass} ${
                        retriesInvalid ? 'border-rose-300 ring-1 ring-rose-200' : ''
                      }`}
                    />
                    {retriesInvalid && (
                      <p className="mt-1 text-[9px] text-rose-500">
                        必须是 ≥ 0 的整数。
                      </p>
                    )}
                  </div>
                </div>

                {error && (
                  <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-[10px] text-rose-700 whitespace-pre-wrap break-words">
                    {error}
                  </div>
                )}
              </div>

              <footer className="px-5 py-3 border-t border-slate-200/70 flex items-center justify-end gap-2 sticky bottom-0 bg-white/95 backdrop-blur">
                <button
                  type="button"
                  onClick={() => setCreateOpen(false)}
                  disabled={busy}
                  className="px-3.5 py-1.5 rounded-xl text-[10px] font-medium text-slate-600 hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={!canCreate}
                  className="px-4 py-1.5 rounded-xl text-[10px] font-semibold bg-blue-600 hover:bg-blue-500 text-white shadow-sm disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  {actionKey === 'create' ? '创建中…' : '创建任务'}
                </button>
              </footer>
            </form>
          </div>
        )}
      </div>

      {isBoardView && <KanbanCardDrawer />}
    </div>
  );
};

export default KanbanBoardModal;
