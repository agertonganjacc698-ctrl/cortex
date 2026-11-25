import React, { useEffect, useMemo, useState } from 'react';
import { useKanbanStore } from '../../store/useKanbanStore';
import { SelectMenu } from '../layout/SelectMenu';
import {
  KANBAN_BLOCK_KINDS,
  KANBAN_BLOCK_KIND_LABELS,
  KANBAN_RUN_PERMISSION_MODES,
  KANBAN_STATUS_LABELS,
  KANBAN_WORKSPACE_KIND_LABELS,
  acceptanceCriterionLabel,
  approveRunPlan,
  authorizeTask,
  canManuallyComplete,
  cancelRun,
  formatKanbanDuration,
  formatKanbanTime,
  getRun,
  goalReopen,
  goalRetry,
  goalStateLabel,
  manualMoveTargets,
  pauseRun,
  resumeRun,
  reviewRun,
} from '../../lib/kanban';
import type {
  KanbanBlockKind,
  KanbanGoalCheck,
  KanbanGoalRun,
  KanbanGoalVerification,
  KanbanRunPermissionMode,
  KanbanStatus,
  KanbanTask,
} from '../../lib/kanban';

const STATUS_CLASS: Record<KanbanStatus, string> = {
  triage: 'bg-slate-100 text-slate-600 border-slate-200',
  todo: 'bg-sky-50 text-sky-700 border-sky-200',
  ready: 'bg-blue-50 text-blue-700 border-blue-200',
  running: 'bg-amber-50 text-amber-700 border-amber-200',
  blocked: 'bg-rose-50 text-rose-700 border-rose-200',
  review: 'bg-violet-50 text-violet-700 border-violet-200',
  done: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  archived: 'bg-slate-100 text-slate-500 border-slate-200',
};

const RUN_STATUS_CLASS: Record<string, string> = {
  running: 'bg-amber-50 text-amber-700 border-amber-200',
  done: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  review: 'bg-violet-50 text-violet-700 border-violet-200',
  changes_requested: 'bg-orange-50 text-orange-700 border-orange-200',
  blocked: 'bg-rose-50 text-rose-700 border-rose-200',
  released: 'bg-slate-100 text-slate-600 border-slate-200',
  reclaimed: 'bg-slate-100 text-slate-600 border-slate-200',
  crashed: 'bg-rose-50 text-rose-700 border-rose-200',
  failed: 'bg-rose-50 text-rose-700 border-rose-200',
};

const inputClass =
  'w-full bg-white/80 border border-slate-200 rounded-xl px-3 py-2 text-[11px] text-slate-700 outline-none focus:ring-2 focus:ring-blue-500/30';

const smallButtonClass =
  'px-3 py-1.5 rounded-lg text-[10px] font-semibold transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer';

const SectionTitle: React.FC<{ icon: string; children: React.ReactNode }> = ({
  icon,
  children,
}) => (
  <h4 className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-slate-400">
    <span className="material-symbols-outlined text-[14px]">{icon}</span>
    {children}
  </h4>
);

function DependencyRow({
  id,
  direction,
  linkedTask,
  busy,
  onOpen,
  onUnlink,
}: {
  id: string;
  direction: 'parent' | 'child';
  linkedTask: KanbanTask | undefined;
  busy: boolean;
  onOpen: (id: string) => void;
  onUnlink: () => void;
}) {
  return (
    <div className="flex items-center gap-2 rounded-lg bg-white/70 border border-slate-200/80 px-2 py-1.5">
      <span className="material-symbols-outlined text-[13px] text-slate-400 shrink-0">
        {direction === 'parent' ? 'subdirectory_arrow_right' : 'call_split'}
      </span>
      <button
        type="button"
        onClick={() => onOpen(id)}
        className="flex-1 min-w-0 text-left text-[10px] font-mono text-slate-600 hover:text-blue-600 truncate cursor-pointer"
        title={id}
      >
        {id}
        {linkedTask ? ` · ${linkedTask.title}` : ''}
      </button>
      {linkedTask && (
        <span
          className={`shrink-0 text-[8.5px] font-bold border rounded-full px-1.5 py-0.5 ${
            STATUS_CLASS[linkedTask.status]
          }`}
        >
          {KANBAN_STATUS_LABELS[linkedTask.status]}
        </span>
      )}
      <button
        type="button"
        onClick={onUnlink}
        disabled={busy}
        className="w-5 h-5 shrink-0 rounded-md text-slate-400 hover:text-rose-500 hover:bg-rose-50 flex items-center justify-center disabled:opacity-40"
        title="移除依赖"
      >
        <span className="material-symbols-outlined text-[13px]">close</span>
      </button>
    </div>
  );
}

const GOAL_STATE_CLASS: Record<string, string> = {
  planning: 'bg-slate-100 text-slate-600 border-slate-200',
  pending_approval: 'bg-blue-50 text-blue-700 border-blue-200',
  running: 'bg-amber-50 text-amber-700 border-amber-200',
  verifying: 'bg-indigo-50 text-indigo-700 border-indigo-200',
  awaiting_review: 'bg-violet-50 text-violet-700 border-violet-200',
  blocked: 'bg-rose-50 text-rose-700 border-rose-200',
  paused: 'bg-slate-100 text-slate-600 border-slate-200',
  cancelled: 'bg-slate-100 text-slate-500 border-slate-200',
  failed: 'bg-rose-50 text-rose-700 border-rose-200',
  completed: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  reopened: 'bg-sky-50 text-sky-700 border-sky-200',
  invalid_completion: 'bg-rose-50 text-rose-700 border-rose-200',
};

const CHECK_STATUS_CLASS: Record<string, string> = {
  passed: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  failed: 'bg-rose-50 text-rose-700 border-rose-200',
  manual: 'bg-amber-50 text-amber-700 border-amber-200',
};

const GOAL_PERMISSION_LABELS: Record<KanbanRunPermissionMode, string> = {
  ask: '请求批准（ask）',
  smart: '帮我批准（smart）',
  full: '完全访问（full）',
};

/** Goal cards may only be archived from the ordinary move selector. */
function manualTargetsForTask(
  task: KanbanTask | null | undefined
): KanbanStatus[] {
  if (!task) return [];
  const targets = manualMoveTargets(task.status);
  return task.goal_mode
    ? targets.filter((status) => status === 'archived')
    : targets;
}

function formatGoalValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function GoalCheckRow({ check }: { check: KanbanGoalCheck }) {
  return (
    <div className="rounded-lg bg-white/80 border border-slate-200/80 px-2 py-1.5">
      <div className="flex items-center gap-1.5 flex-wrap">
        <span
          className={`text-[8.5px] font-bold border rounded-full px-1.5 py-0.5 ${
            CHECK_STATUS_CLASS[check.status] ||
            'bg-slate-100 text-slate-600 border-slate-200'
          }`}
        >
          {check.status}
        </span>
        <span className="text-[8.5px] font-mono text-slate-400">
          {check.type}
        </span>
        <span className="text-[9.5px] text-slate-700 break-words flex-1 min-w-0">
          {check.description || check.id}
        </span>
      </div>
      <div className="mt-1 space-y-0.5 text-[9px] text-slate-500">
        <div className="break-words">
          <span className="text-slate-400">预期：</span>
          {formatGoalValue(check.expected)}
        </div>
        <div className="break-words">
          <span className="text-slate-400">实际：</span>
          {formatGoalValue(check.actual)}
        </div>
        {check.evidence && (
          <div className="font-mono break-all">
            <span className="text-slate-400 font-body">证据：</span>
            {check.evidence}
          </div>
        )}
      </div>
    </div>
  );
}

export const KanbanCardDrawer: React.FC = () => {
  const {
    profileId,
    selectedTask: task,
    selectedTaskId: taskId,
    comments,
    runs,
    tasks,
    detailLoading,
    actionKey,
    error,
    closeTask,
    moveTask,
    addComment,
    blockTask,
    unblockTask,
    requestReview,
    requestChanges,
    completeTask,
    linkDependency,
    unlinkDependency,
    openTask,
    clearError,
  } = useKanbanStore();

  const [moveTarget, setMoveTarget] = useState<KanbanStatus | ''>('');
  const [note, setNote] = useState('');
  const [blockKind, setBlockKind] = useState<KanbanBlockKind>('needs_input');
  const [blockReason, setBlockReason] = useState('');
  const [changesReason, setChangesReason] = useState('');
  const [commentBody, setCommentBody] = useState('');
  const [newParentId, setNewParentId] = useState('');
  const [goalNote, setGoalNote] = useState('');
  const [goalBusy, setGoalBusy] = useState(false);
  const [goalError, setGoalError] = useState<string | null>(null);
  const [cardPermission, setCardPermission] = useState<KanbanRunPermissionMode>('ask');
  const [cardAuthBusy, setCardAuthBusy] = useState(false);
  const [cardAuthError, setCardAuthError] = useState<string | null>(null);
  const [runDetail, setRunDetail] = useState<KanbanGoalRun | null>(null);
  const [runDetailLoading, setRunDetailLoading] = useState(false);
  const [runDetailError, setRunDetailError] = useState<string | null>(null);
  // G2 approval binds the displayed plan version to an explicit permission
  // mode. Default to the least permissive mode; `full` needs an extra check.
  const [goalPermissionMode, setGoalPermissionMode] =
    useState<KanbanRunPermissionMode>('ask');
  const [goalFullConfirmed, setGoalFullConfirmed] = useState(false);

  // Reset transient form state when the drawer switches cards.
  useEffect(() => {
    setNote('');
    setBlockReason('');
    setChangesReason('');
    setCommentBody('');
    setNewParentId('');
    setBlockKind('needs_input');
    setGoalNote('');
    setGoalBusy(false);
    setGoalError(null);
    setRunDetail(null);
    setRunDetailError(null);
    setRunDetailLoading(false);
    setGoalPermissionMode('ask');
    setGoalFullConfirmed(false);
  }, [taskId]);

  // Keep the move selector inside the server's manual-transition matrix.
  // Goal cards only offer archive; completion comes from Run acceptance.
  useEffect(() => {
    if (!task) {
      setMoveTarget('');
      return;
    }
    const targets = manualTargetsForTask(task);
    setMoveTarget(targets[0] || '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task?.id, task?.status, task?.goal_mode]);

  // P1c: Run APIs are scoped to the executing Profile, never the board
  // Profile. A goal binding records `goal_run_profile`; the card assignee is
  // the same explicit identity for older links.
  const taskRunProfile =
    task?.goal_run_profile || task?.assignee || null;

  // A Run detail belongs to one Run id. When a reopen replaces the binding,
  // drop the old detail before any action can use the previous plan version.
  useEffect(() => {
    setRunDetail(null);
    setRunDetailError(null);
    setRunDetailLoading(false);
  }, [task?.goal_run_id]);

  // Load the linked goal Run for plan/authorization/verification details.
  useEffect(() => {
    if (!task?.goal_mode || !task.goal_run_id) {
      setRunDetail(null);
      setRunDetailError(null);
      setRunDetailLoading(false);
      return;
    }
    const runId = task.goal_run_id;
    const profileForRun = taskRunProfile;
    if (!profileForRun) {
      setRunDetail(null);
      setRunDetailLoading(false);
      setRunDetailError('缺少执行 Profile，无法安全读取验收 Run');
      return;
    }
    const boardProfileAtLoad = useKanbanStore.getState().profileId;
    let cancelled = false;
    setRunDetailLoading(true);
    setRunDetailError(null);
    void getRun(runId, profileForRun)
      .then((run) => {
        if (cancelled) return;
        const now = useKanbanStore.getState();
        if (now.profileId !== boardProfileAtLoad) return;
        // The card may have reopened onto a different Run while this GET was
        // in flight; never attach the old Run detail to the new binding.
        if (now.selectedTask?.goal_run_id !== runId) return;
        setRunDetail(run);
        if (!run) setRunDetailError('验收 Run 不存在或已被删除');
      })
      .catch((error) => {
        if (cancelled) return;
        if (useKanbanStore.getState().profileId !== boardProfileAtLoad) return;
        setRunDetail(null);
        setRunDetailError(
          error instanceof Error ? error.message : '加载验收 Run 失败'
        );
      })
      .finally(() => {
        if (!cancelled) setRunDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    task?.id,
    task?.goal_mode,
    task?.goal_run_id,
    task?.goal_state,
    task?.updated_at,
    taskRunProfile,
  ]);

  const taskById = useMemo(
    () => new Map(tasks.map((item) => [item.id, item])),
    [tasks]
  );

  if (!taskId) return null;

  const busy = actionKey !== null;
  const isGoal = Boolean(task?.goal_mode);
  const targets = manualTargetsForTask(task);
  const moveOptions: { value: KanbanStatus | ''; label: string }[] =
    targets.length
      ? targets.map((status) => ({
          value: status,
          label: KANBAN_STATUS_LABELS[status],
        }))
      : [{ value: '', label: '没有可移动的状态' }];
  const canBlock = task?.status === 'running' || task?.status === 'ready';
  const canUnblock = task?.status === 'blocked';
  const canRequestReview = canBlock && !isGoal;
  const canComplete = Boolean(
    task &&
      !task.goal_mode &&
      ['running', 'ready', 'blocked', 'review'].includes(task.status)
  );
  const currentRun = task
    ? runs.find((run) => run.id === task.current_run_id)
    : undefined;
  // The store only accepts changes while a review-lane run is in progress.
  const canRequestChanges =
    task?.status === 'running' &&
    currentRun?.claimed_from === 'review' &&
    !isGoal;

  // Goal Run state (task fields are authoritative fallbacks for old servers).
  const goalState = task?.goal_state ?? null;
  const goalStateText = goalStateLabel(goalState);
  const goalRunId = task?.goal_run_id ?? null;
  // The executing Profile owns the Run; the board Profile may be different.
  const executingProfile =
    task?.goal_run_profile || runDetail?.profileId || task?.assignee || null;
  const goalStateSummary =
    goalStateText || (goalRunId ? '状态未知' : '未绑定验收');
  const goalAcceptance =
    task?.goal_acceptance && task.goal_acceptance.length > 0
      ? task.goal_acceptance
      : runDetail?.plan?.acceptance ?? [];
  const goalVerification: KanbanGoalVerification | null =
    runDetail?.verification ?? task?.goal_verification ?? null;
  const goalChecks = goalVerification?.checks ?? [];
  const manualChecks = goalChecks.filter(
    (check) => check.type === 'manual' || check.status === 'manual'
  );
  const manualCheckIds = manualChecks.map((check) => check.id).filter(Boolean);
  const effectiveGoalState = runDetail?.status || goalState;
  const runDetailStale = Boolean(
    goalRunId && runDetail && runDetail.id !== goalRunId
  );
  const goalDisabled = busy || goalBusy || runDetailStale;
  const displayedPlanVersion =
    runDetail?.plan && Number.isInteger(runDetail.plan.version)
      ? runDetail.plan.version
      : null;
  const fullPermissionConfirmed =
    goalPermissionMode !== 'full' || goalFullConfirmed;
  const hasFailedPlanSteps = Boolean(
    runDetail?.plan?.tasks?.some(
      (step) => step.status === 'failed' || step.status === 'cancelled'
    )
  );
  const canRequestApproval =
    Boolean(goalRunId) &&
    Boolean(executingProfile) &&
    !goalDisabled &&
    displayedPlanVersion !== null &&
    displayedPlanVersion > 0 &&
    !hasFailedPlanSteps &&
    ['pending_approval', 'blocked', 'paused', 'failed'].includes(
      effectiveGoalState || ''
    );
  const canApprovePlan = canRequestApproval && fullPermissionConfirmed;
  const canPauseGoal =
    Boolean(goalRunId) &&
    Boolean(executingProfile) &&
    !goalDisabled &&
    (effectiveGoalState === 'running' || effectiveGoalState === 'verifying');
  const canCancelGoal = canPauseGoal;
  const canResumeGoal =
    Boolean(goalRunId) &&
    Boolean(executingProfile) &&
    !goalDisabled &&
    effectiveGoalState === 'paused' &&
    displayedPlanVersion !== null &&
    Number(runDetail?.authorization?.planVersion) === displayedPlanVersion &&
    Number(runDetail?.approvedPlanVersion) === displayedPlanVersion;
  const canRetryGoal =
    Boolean(goalRunId) &&
    Boolean(executingProfile) &&
    !goalDisabled &&
    (['blocked', 'failed'].includes(effectiveGoalState || '') ||
      (effectiveGoalState === 'paused' && !canResumeGoal));
  const canReopenGoal =
    Boolean(goalRunId) &&
    Boolean(executingProfile) &&
    !goalDisabled &&
    ['completed', 'cancelled', 'invalid_completion'].includes(
      effectiveGoalState || ''
    );
  const canReviewGoal =
    Boolean(goalRunId) &&
    Boolean(executingProfile) &&
    !goalDisabled &&
    effectiveGoalState === 'awaiting_review';
  const approvedPlanVersion =
    runDetail?.authorization?.planVersion ??
    runDetail?.approvedPlanVersion ??
    null;
  const goalPlanVersion =
    runDetail?.plan?.version ?? task?.goal_plan_version ?? null;

  const refreshGoalTask = async (
    targetTaskId: string,
    expectedBoardProfile: string
  ) => {
    const store = useKanbanStore.getState();
    // Board or card changed while the action was in flight: never apply the
    // stale response to a different board/profile.
    if (store.profileId !== expectedBoardProfile) return;
    if (store.selectedTaskId === targetTaskId) {
      await store.openTask(targetTaskId);
    }
    await store.load();
    const latestState = useKanbanStore.getState();
    if (latestState.profileId !== expectedBoardProfile) return;
    // The user may have closed the drawer or switched cards while the action
    // was in flight; never overwrite the newly selected card's Run view.
    if (latestState.selectedTaskId !== targetTaskId) return;
    const latest = latestState.selectedTask;
    const latestRunId = latest ? latest.goal_run_id : null;
    if (!latestRunId) {
      setRunDetail(null);
      return;
    }
    // P1c: scope the Run read to the executing Profile, not the board Profile.
    const latestRunProfile =
      latest?.goal_run_profile || latest?.assignee || null;
    if (!latestRunProfile) {
      setRunDetail(null);
      setRunDetailError('缺少执行 Profile，无法安全读取验收 Run');
      return;
    }
    try {
      const run = await getRun(latestRunId, latestRunProfile);
      const after = useKanbanStore.getState();
      if (after.profileId !== expectedBoardProfile) return;
      if (after.selectedTaskId !== targetTaskId) return;
      if (after.selectedTask?.goal_run_id !== latestRunId) return;
      setRunDetail(run);
      setRunDetailError(run ? null : '验收 Run 不存在或已被删除');
    } catch (error) {
      if (useKanbanStore.getState().profileId !== expectedBoardProfile) return;
      if (useKanbanStore.getState().selectedTaskId !== targetTaskId) return;
      setRunDetailError(
        error instanceof Error ? error.message : '加载验收 Run 失败'
      );
    }
  };

  const runGoalAction = async (
    label: string,
    action: () => Promise<unknown>,
    options: { clearNote?: boolean } = {}
  ) => {
    if (!task || goalBusy) return;
    const targetTaskId = task.id;
    const boardProfileAtStart = useKanbanStore.getState().profileId;
    setGoalBusy(true);
    setGoalError(null);
    try {
      await action();
      const current = useKanbanStore.getState();
      if (current.profileId !== boardProfileAtStart) return;
      if (current.selectedTaskId !== targetTaskId) return;
      if (options.clearNote) setGoalNote('');
      await refreshGoalTask(targetTaskId, boardProfileAtStart);
    } catch (error) {
      const current = useKanbanStore.getState();
      if (
        current.profileId === boardProfileAtStart &&
        current.selectedTaskId === targetTaskId
      ) {
        setGoalError(
          error instanceof Error
            ? `${label}失败：${error.message}`
            : `${label}失败`
        );
      }
    } finally {
      setGoalBusy(false);
    }
  };

  const handleApprovePlan = () => {
    if (!task?.goal_run_id || !executingProfile) return;
    if (displayedPlanVersion === null || displayedPlanVersion < 1) return;
    if (goalPermissionMode === 'full' && !goalFullConfirmed) return;
    const runId = task.goal_run_id;
    const planVersion = displayedPlanVersion;
    const permissionMode = goalPermissionMode;
    void runGoalAction('批准计划', async () => {
      await approveRunPlan(
        runId,
        { planVersion, permissionMode },
        executingProfile
      );
      setGoalFullConfirmed(false);
    });
  };

  const handlePauseGoal = () => {
    if (!task?.goal_run_id || !executingProfile) return;
    const runId = task.goal_run_id;
    void runGoalAction('暂停运行', () => pauseRun(runId, executingProfile));
  };

  const handleResumeGoal = () => {
    // Resume reuses the Run's existing authorized plan version; it never
    // creates a new approval or changes permissionMode.
    if (!task?.goal_run_id || !executingProfile || !canResumeGoal) return;
    const runId = task.goal_run_id;
    void runGoalAction('恢复运行', () => resumeRun(runId, executingProfile));
  };

  const handleCancelGoal = () => {
    if (!task?.goal_run_id || !executingProfile) return;
    const runId = task.goal_run_id;
    void runGoalAction('取消运行', () => cancelRun(runId, executingProfile));
  };

  const handleRetryGoal = () => {
    if (!task) return;
    const profile = useKanbanStore.getState().profileId || profileId;
    const targetTaskId = task.id;
    void runGoalAction('重试目标', () =>
      goalRetry(profile, targetTaskId)
    );
  };

  const handleReopenGoal = () => {
    if (!task) return;
    const profile = useKanbanStore.getState().profileId || profileId;
    const targetTaskId = task.id;
    const reason = goalNote.trim() || undefined;
    void runGoalAction(
      '重新打开目标',
      () => goalReopen(profile, targetTaskId, reason),
      { clearNote: true }
    );
  };

  const handleGoalReview = (approved: boolean) => {
    if (!task?.goal_run_id || !executingProfile || !goalNote.trim()) return;
    const runId = task.goal_run_id;
    const note = goalNote.trim();
    void runGoalAction(
      approved ? '人工验收通过' : '人工驳回',
      () =>
        reviewRun(
          runId,
          {
            approved,
            note,
            goalVersion: runDetail?.goalVersion ?? null,
            planVersion: runDetail?.plan?.version ?? null,
            verification: runDetail?.verificationSnapshot ?? null,
            ...(manualCheckIds.length > 0
              ? { criterionIds: manualCheckIds }
              : {}),
          },
          executingProfile
        ),
      { clearNote: true }
    );
  };

  const handleMove = async () => {
    if (!task || !moveTarget) return;
    // Goal cards may only be archived; never move them to done/review.
    if (task.goal_mode && moveTarget !== 'archived') return;
    const ok = await moveTask(
      task.id,
      moveTarget as KanbanStatus,
      note.trim() || undefined
    );
    if (ok) {
      setNote('');
      setMoveTarget('');
    }
  };

  const handleBlock = async () => {
    if (!task) return;
    const ok = await blockTask(
      task.id,
      blockReason.trim() || undefined,
      blockKind
    );
    if (ok) {
      setBlockReason('');
      setBlockKind('needs_input');
    }
  };

  const handleReview = async () => {
    if (!task || task.goal_mode) return;
    const ok = await requestReview(task.id, note.trim() || undefined);
    if (ok) setNote('');
  };

  const handleComplete = async () => {
    // Goal cards may only be completed by a Run whose acceptance passes.
    if (!task || !canManuallyComplete(task)) return;
    const ok = await completeTask(task.id, note.trim() || undefined);
    if (ok) setNote('');
  };

  const handleChanges = async () => {
    if (!task || task.goal_mode || !changesReason.trim()) return;
    const ok = await requestChanges(task.id, changesReason.trim());
    if (ok) setChangesReason('');
  };

  const handleComment = async () => {
    if (!commentBody.trim()) return;
    const ok = await addComment(commentBody.trim(), 'user');
    if (ok) setCommentBody('');
  };

  const handleLinkParent = async () => {
    if (!task || !newParentId.trim()) return;
    const ok = await linkDependency(newParentId.trim(), task.id);
    if (ok) setNewParentId('');
  };

  return (
    <div className="fixed inset-0 z-[170] font-body select-none">
      <div
        className="absolute inset-0 bg-slate-900/20 backdrop-blur-xs"
        onClick={() => closeTask()}
      />
      <aside className="absolute right-0 top-0 h-full w-[480px] max-w-[94vw] bg-white/95 backdrop-blur-xl border-l border-white/80 shadow-2xl flex flex-col animate-in slide-in-from-right duration-200">
        <header className="px-5 py-4 border-b border-slate-200/70 shrink-0">
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 flex-wrap">
                {task ? (
                  <span
                    className={`text-[9px] font-bold border rounded-full px-2 py-0.5 ${
                      STATUS_CLASS[task.status]
                    }`}
                  >
                    {KANBAN_STATUS_LABELS[task.status]}
                  </span>
                ) : (
                  <span className="text-[9px] text-slate-400">加载中…</span>
                )}
                {task?.goal_mode ? (
                  <span className="text-[9px] font-bold border rounded-full px-2 py-0.5 bg-violet-50 text-violet-700 border-violet-200">
                    goal · {goalStateSummary}
                  </span>
                ) : null}
                <span className="font-mono text-[9px] text-slate-400 truncate">
                  {taskId}
                </span>
                {detailLoading && (
                  <span className="text-[9px] text-blue-500">同步中…</span>
                )}
              </div>
              <h3 className="mt-1 text-sm font-bold text-slate-800 leading-snug break-words">
                {task?.title || '任务详情'}
              </h3>
            </div>
            <button
              type="button"
              onClick={() => closeTask()}
              className="w-7 h-7 shrink-0 rounded-full hover:bg-slate-100 text-slate-500 flex items-center justify-center cursor-pointer"
              title="关闭详情"
            >
              <span className="material-symbols-outlined text-[17px]">close</span>
            </button>
          </div>
        </header>

        {error && (
          <div className="mx-5 mt-3 flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-[10.5px] leading-relaxed text-rose-700 shrink-0">
            <span className="material-symbols-outlined text-[15px] shrink-0">
              error
            </span>
            <span className="flex-1 break-words">{error}</span>
            <button
              type="button"
              onClick={() => clearError()}
              className="text-rose-400 hover:text-rose-600 cursor-pointer"
              title="关闭错误"
            >
              <span className="material-symbols-outlined text-[14px]">close</span>
            </button>
          </div>
        )}

        <div className="flex-1 min-h-0 overflow-y-auto no-scrollbar px-5 py-4 space-y-5">
          {!task ? (
            <div className="py-16 text-center text-xs text-slate-400">
              {detailLoading ? '正在加载任务详情…' : '任务不存在或已被删除'}
            </div>
          ) : (
            <>
              {/* Meta */}
              <section className="grid grid-cols-2 gap-2 text-[10px]">
                <div className="rounded-xl bg-slate-50/80 border border-slate-200/70 px-2.5 py-2">
                  <div className="text-[9px] text-slate-400">Assignee</div>
                  <div className="mt-0.5 font-semibold text-slate-700 truncate">
                    {task.assignee || '未指派'}
                  </div>
                </div>
                <div className="rounded-xl bg-slate-50/80 border border-slate-200/70 px-2.5 py-2">
                  <div className="text-[9px] text-slate-400">Priority</div>
                  <div className="mt-0.5 font-semibold text-slate-700">
                    P{task.priority}
                  </div>
                </div>
                <div className="col-span-2 rounded-xl bg-slate-50/80 border border-slate-200/70 px-2.5 py-2">
                  <div className="text-[9px] text-slate-400">Workspace</div>
                  <div className="mt-0.5 font-semibold text-slate-700">
                    {KANBAN_WORKSPACE_KIND_LABELS[task.workspace_kind]}
                  </div>
                  {task.workspace_path && (
                    <div className="mt-0.5 font-mono text-[9px] text-slate-500 break-all">
                      {task.workspace_path}
                    </div>
                  )}
                  {task.workspace_kind === 'worktree' && (
                    <>
                      <div className="mt-0.5 font-mono text-[9px] text-slate-500 break-all">
                        repo: {task.workspace_repo_root || '未绑定（调度时会被阻塞）'}
                      </div>
                      {task.workspace_base_ref && (
                        <div className="mt-0.5 font-mono text-[9px] text-emerald-600 break-all">
                          base ref: {task.workspace_base_ref}
                        </div>
                      )}
                    </>
                  )}
                  {task.branch && (
                    <div className="mt-0.5 font-mono text-[9px] text-indigo-500 break-all">
                      branch: {task.branch}
                    </div>
                  )}
                </div>
                <div className="col-span-2 rounded-xl bg-slate-50/80 border border-slate-200/70 px-2.5 py-2">
                  <div className="text-[9px] text-slate-400">
                    Claim / Worker / Run
                  </div>
                  <div className="mt-1 flex flex-wrap gap-1 font-mono text-[9px]">
                    <span className="rounded-md bg-white border border-slate-200 px-1.5 py-0.5 text-slate-500">
                      run: {task.run_id || (task.current_run_id !== null ? `#${task.current_run_id}` : '—')}
                    </span>
                    <span className="rounded-md bg-white border border-slate-200 px-1.5 py-0.5 text-slate-500">
                      pid: {task.worker_pid ?? '—'}
                    </span>
                    <span className="rounded-md bg-white border border-slate-200 px-1.5 py-0.5 text-slate-500">
                      claim: {task.claim_lock || '—'}
                    </span>
                  </div>
                  <div className="mt-1 text-[9px] text-slate-400">
                    heartbeat {formatKanbanTime(task.last_heartbeat_at)} · claim
                    expires {formatKanbanTime(task.claim_expires)}
                  </div>
                </div>
                <div className="col-span-2 grid grid-cols-2 gap-2">
                  <div className="rounded-xl bg-slate-50/80 border border-slate-200/70 px-2.5 py-2">
                    <div className="text-[9px] text-slate-400">Created</div>
                    <div className="mt-0.5 text-slate-600">
                      {formatKanbanTime(task.created_at)}
                    </div>
                  </div>
                  <div className="rounded-xl bg-slate-50/80 border border-slate-200/70 px-2.5 py-2">
                    <div className="text-[9px] text-slate-400">Updated</div>
                    <div className="mt-0.5 text-slate-600">
                      {formatKanbanTime(task.updated_at)}
                    </div>
                  </div>
                </div>
                {(task.max_runtime_seconds !== null ||
                  task.max_retries !== null ||
                  task.consecutive_failures > 0 ||
                  task.block_kind ||
                  task.goal_mode) && (
                  <div className="col-span-2 flex flex-wrap gap-1.5 text-[9px]">
                    {task.goal_mode ? (
                      <span className="rounded-md bg-violet-50 text-violet-600 border border-violet-200 px-1.5 py-0.5 font-semibold">
                        goal mode
                      </span>
                    ) : null}
                    {task.max_runtime_seconds !== null && (
                      <span className="rounded-md bg-white border border-slate-200 px-1.5 py-0.5 text-slate-500">
                        runtime ≤ {task.max_runtime_seconds}s
                      </span>
                    )}
                    {task.max_retries !== null && (
                      <span className="rounded-md bg-white border border-slate-200 px-1.5 py-0.5 text-slate-500">
                        retries ≤ {task.max_retries}
                      </span>
                    )}
                    {task.consecutive_failures > 0 && (
                      <span className="rounded-md bg-rose-50 text-rose-600 border border-rose-200 px-1.5 py-0.5">
                        连续失败 {task.consecutive_failures}
                      </span>
                    )}
                    {task.block_kind && (
                      <span className="rounded-md bg-rose-50 text-rose-600 border border-rose-200 px-1.5 py-0.5">
                        {KANBAN_BLOCK_KIND_LABELS[task.block_kind]}
                        {task.block_recurrences > 1
                          ? ` ×${task.block_recurrences}`
                          : ''}
                      </span>
                    )}
                  </div>
                )}
                {task.last_failure_error && (
                  <div className="col-span-2 rounded-xl bg-rose-50/80 border border-rose-200 px-2.5 py-2 text-[9.5px] text-rose-700 whitespace-pre-wrap break-words">
                    {task.last_failure_error}
                  </div>
                )}
              </section>

              {/* Body */}
              <section className="space-y-1.5">
                <SectionTitle icon="notes">任务说明</SectionTitle>
                <div className="rounded-xl bg-white/80 border border-slate-200/80 px-3 py-2 text-[11px] leading-relaxed text-slate-600 whitespace-pre-wrap break-words min-h-[44px]">
                  {task.body || '（无说明）'}
                </div>
              </section>

              {task.result && (
                <section className="space-y-1.5">
                  <SectionTitle icon="output">结果</SectionTitle>
                  <pre className="max-h-40 overflow-y-auto no-scrollbar rounded-xl bg-slate-900 text-slate-200 text-[10px] p-2.5 whitespace-pre-wrap break-words font-mono">
                    {task.result}
                  </pre>
                </section>
              )}

              {/* Goal acceptance Run */}
              {task.goal_mode ? (
                <section className="space-y-2">
                  <SectionTitle icon="verified_user">目标验收（Run）</SectionTitle>
                  <div className="rounded-xl bg-violet-50/40 border border-violet-200/70 p-2.5 space-y-2">
                    <div className="flex flex-wrap items-center gap-1.5 text-[9px]">
                      <span className="inline-flex items-center gap-1 rounded-md border border-violet-200 bg-white px-1.5 py-0.5 font-semibold text-violet-700">
                        <span className="material-symbols-outlined text-[11px]">
                          flag
                        </span>
                        goal
                      </span>
                      <span
                        className={`rounded-full border px-1.5 py-0.5 font-bold ${
                          GOAL_STATE_CLASS[goalState || ''] ||
                          'bg-slate-100 text-slate-600 border-slate-200'
                        }`}
                      >
                        {goalStateText || '状态未知'}
                      </span>
                      {runDetail?.status && runDetail.status !== goalState && (
                        <span className="rounded-md border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-slate-500">
                          run: {runDetail.status}
                        </span>
                      )}
                      {runDetailLoading && (
                        <span className="text-violet-500">同步 Run…</span>
                      )}
                    </div>

                    {!goalRunId ? (
                      <div className="rounded-lg border border-dashed border-violet-200 bg-white/70 px-2.5 py-2 text-[10px] text-slate-500">
                        <div className="font-semibold text-slate-600">
                          未绑定验收 Run
                        </div>
                        <p className="mt-0.5 text-[9px] leading-relaxed">
                          服务器尚未为该目标卡片创建验收 Run（旧版服务端可能不支持）。在
                          Run 通过验收前不能手动完成；请等待调度或刷新任务板。
                        </p>
                      </div>
                    ) : (
                      <>
                        <div className="grid grid-cols-2 gap-1.5 text-[9px]">
                          <div className="rounded-lg bg-white/80 border border-slate-200/80 px-2 py-1.5">
                            <div className="text-slate-400">Run ID</div>
                            <div className="mt-0.5 font-mono text-slate-600 break-all">
                              {goalRunId}
                            </div>
                          </div>
                          <div className="rounded-lg bg-white/80 border border-slate-200/80 px-2 py-1.5">
                            <div className="text-slate-400">Profile</div>
                            <div className="mt-0.5 font-mono text-slate-600 break-all">
                              {task.goal_run_profile ||
                                runDetail?.profileId ||
                                '—'}
                            </div>
                          </div>
                          <div className="col-span-2 rounded-lg bg-white/80 border border-slate-200/80 px-2 py-1.5">
                            <div className="text-slate-400">Workspace</div>
                            <div className="mt-0.5 font-mono text-slate-600 break-all">
                              {task.goal_workspace_path ||
                                runDetail?.workspacePath ||
                                task.workspace_path ||
                                '—'}
                            </div>
                          </div>
                        </div>

                        <div className="flex flex-wrap gap-1.5 text-[9px]">
                          <span className="rounded-md bg-white border border-slate-200 px-1.5 py-0.5 text-slate-500">
                            计划版本：
                            {goalPlanVersion !== null
                              ? `v${goalPlanVersion}`
                              : '—'}
                          </span>
                          <span
                            className={`rounded-md border px-1.5 py-0.5 ${
                              approvedPlanVersion !== null
                                ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                : 'bg-amber-50 text-amber-700 border-amber-200'
                            }`}
                          >
                            {approvedPlanVersion !== null
                              ? `已批准 v${approvedPlanVersion}`
                              : '计划未批准'}
                          </span>
                          {runDetail?.authorization?.approvedBy && (
                            <span className="rounded-md bg-white border border-slate-200 px-1.5 py-0.5 text-slate-500">
                              批准人：{runDetail.authorization.approvedBy}
                            </span>
                          )}
                          {runDetail?.authorization?.permissionMode && (
                            <span className="rounded-md bg-white border border-slate-200 px-1.5 py-0.5 text-slate-500">
                              权限：
                              {runDetail.authorization.permissionMode}
                            </span>
                          )}
                        </div>

                        {goalAcceptance.length > 0 && (
                          <div className="rounded-lg bg-white/80 border border-slate-200/80 px-2 py-1.5">
                            <div className="text-[9px] font-semibold text-slate-500">
                              验收条件 · {goalAcceptance.length}
                            </div>
                            <ul className="mt-1 space-y-0.5 text-[9.5px] text-slate-600">
                              {goalAcceptance.map((criterion, index) => (
                                <li
                                  key={criterion.id || `criterion-${index}`}
                                  className="flex gap-1"
                                >
                                  <span className="shrink-0 font-mono text-slate-400">
                                    {index + 1}.
                                  </span>
                                  <span className="break-words">
                                    {acceptanceCriterionLabel(criterion)}
                                    <span className="ml-1 text-slate-400">
                                      ({criterion.type || 'manual'})
                                    </span>
                                  </span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}

                        {goalVerification ? (
                          <div className="rounded-lg bg-white/80 border border-slate-200/80 px-2 py-1.5">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[9px] font-semibold text-slate-500">
                                验收结果
                              </span>
                              <span className="text-[9px] text-slate-500">
                                通过{' '}
                                <span className="font-semibold text-emerald-600">
                                  {goalVerification.passed}
                                </span>
                                {' · '}失败{' '}
                                <span className="font-semibold text-rose-600">
                                  {goalVerification.failed}
                                </span>
                                {' · '}人工{' '}
                                <span className="font-semibold text-amber-600">
                                  {goalVerification.manual}
                                </span>
                              </span>
                            </div>
                            {goalVerification.status && (
                              <div className="mt-0.5 text-[9px] text-slate-400">
                                整体状态：{goalVerification.status}
                                {goalVerification.at
                                  ? ` · ${formatKanbanTime(
                                      Date.parse(goalVerification.at)
                                    )}`
                                  : ''}
                              </div>
                            )}
                            {goalChecks.length > 0 ? (
                              <details className="mt-1">
                                <summary className="cursor-pointer text-[9px] font-semibold text-violet-600">
                                  展开 {goalChecks.length} 项检查
                                </summary>
                                <div className="mt-1 space-y-1">
                                  {goalChecks.map((check) => (
                                    <GoalCheckRow
                                      key={check.id}
                                      check={check}
                                    />
                                  ))}
                                </div>
                              </details>
                            ) : (
                              <p className="mt-0.5 text-[9px] text-slate-400">
                                尚无逐项检查结果。
                              </p>
                            )}
                          </div>
                        ) : (
                          <p className="text-[9px] text-slate-400">
                            尚无验收结果。
                          </p>
                        )}

                        {runDetail?.stopReason?.message && (
                          <div className="rounded-lg bg-amber-50/90 border border-amber-200 px-2 py-1.5 text-[9.5px] leading-relaxed text-amber-700 whitespace-pre-wrap break-words">
                            <div>
                              <span className="font-mono text-[9px] text-amber-500">
                                {runDetail.stopReason.code || 'stop'}
                              </span>
                              {' · '}
                              {runDetail.stopReason.message}
                            </div>
                            {runDetail.stopReason.minimalNext && (
                              <div className="mt-0.5">
                                继续所需：{runDetail.stopReason.minimalNext}
                              </div>
                            )}
                          </div>
                        )}

                        {runDetail?.review && (
                          <div
                            className={`rounded-lg border px-2 py-1.5 text-[9.5px] whitespace-pre-wrap break-words ${
                              runDetail.review.approved
                                ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                : 'bg-rose-50 text-rose-700 border-rose-200'
                            }`}
                          >
                            人工验收
                            {runDetail.review.approved ? '通过' : '驳回'}
                            {runDetail.review.note
                              ? ` · ${runDetail.review.note}`
                              : ''}
                          </div>
                        )}

                        {(runDetail?.error || runDetailError) && (
                          <div className="rounded-lg bg-rose-50 border border-rose-200 px-2 py-1.5 text-[9.5px] text-rose-700 whitespace-pre-wrap break-words">
                            {runDetail?.error || runDetailError}
                          </div>
                        )}

                        {canReviewGoal && (
                          <div className="rounded-lg bg-amber-50/80 border border-amber-200 px-2 py-1.5">
                            <div className="text-[9px] font-semibold text-amber-700">
                              人工验收项 · {manualChecks.length}
                            </div>
                            {manualChecks.length === 0 ? (
                              <p className="mt-0.5 text-[9px] text-slate-500">
                                没有 manual 验收项；填写备注后仍可通过或驳回。
                              </p>
                            ) : (
                              <ul className="mt-1 space-y-0.5 text-[9.5px] text-slate-600">
                                {manualChecks.map((check) => (
                                  <li
                                    key={`manual-${check.id}`}
                                    className="flex gap-1"
                                  >
                                    <span className="shrink-0 font-mono text-amber-500">
                                      {check.status}
                                    </span>
                                    <span className="break-words">
                                      {check.description || check.id}
                                    </span>
                                  </li>
                                ))}
                              </ul>
                            )}
                          </div>
                        )}

                        <div className="space-y-1.5">
                          <textarea
                            value={goalNote}
                            onChange={(event) =>
                              setGoalNote(event.target.value)
                            }
                            rows={2}
                            placeholder="验收备注（人工验收必填；重新打开时可选）"
                            className={`${inputClass} resize-none`}
                            disabled={goalBusy}
                          />
                          {canRequestApproval && (
                            <div className="rounded-lg bg-violet-50/80 border border-violet-200 px-2 py-1.5 space-y-1">
                              <div className="text-[9px] font-semibold text-violet-700">
                                批准计划 v{displayedPlanVersion} · 权限模式
                              </div>
                              <SelectMenu
                                value={goalPermissionMode}
                                options={KANBAN_RUN_PERMISSION_MODES.map(
                                  (mode) => ({
                                    value: mode,
                                    label: GOAL_PERMISSION_LABELS[mode],
                                  })
                                )}
                                onChange={(value) => {
                                  setGoalPermissionMode(value);
                                  setGoalFullConfirmed(false);
                                }}
                                disabled={goalDisabled}
                                ariaLabel="权限模式"
                                className={`${inputClass} py-1.5`}
                              />
                              {goalPermissionMode === 'full' && (
                                <label className="flex items-start gap-1.5 rounded-lg bg-orange-50 border border-orange-200 px-2 py-1.5 text-[9px] leading-relaxed text-orange-700 cursor-pointer">
                                  <input
                                    type="checkbox"
                                    checked={goalFullConfirmed}
                                    onChange={(event) =>
                                      setGoalFullConfirmed(event.target.checked)
                                    }
                                    disabled={goalDisabled}
                                    className="mt-0.5 accent-orange-600"
                                  />
                                  <span>
                                    我明确确认本次批准使用完全访问（full）。这不会被自动选择或自动放宽。
                                  </span>
                                </label>
                              )}
                              <p className="text-[8.5px] leading-relaxed text-violet-500">
                                将提交 planVersion={displayedPlanVersion} ·
                                permissionMode={goalPermissionMode}。执行只会在你点击批准后开始；创建、重试与同步都不会自动批准计划。
                              </p>
                            </div>
                          )}
                          <div className="grid grid-cols-2 gap-1.5">
                            {canRequestApproval && (
                              <button
                                type="button"
                                onClick={handleApprovePlan}
                                disabled={goalDisabled || !canApprovePlan}
                                className={`${smallButtonClass} col-span-2 bg-blue-600 text-white hover:bg-blue-500`}
                                title={
                                  canApprovePlan
                                    ? `批准计划 v${displayedPlanVersion}（${goalPermissionMode}）并执行`
                                    : '选择 full 时需要先勾选明确确认'
                                }
                              >
                                批准计划 v{displayedPlanVersion} 并执行
                                （{goalPermissionMode}）
                              </button>
                            )}
                            {canPauseGoal && (
                              <button
                                type="button"
                                onClick={handlePauseGoal}
                                disabled={goalDisabled}
                                className={`${smallButtonClass} bg-amber-50 text-amber-700 border border-amber-200 hover:bg-amber-100`}
                              >
                                暂停
                              </button>
                            )}
                            {canCancelGoal && (
                              <button
                                type="button"
                                onClick={handleCancelGoal}
                                disabled={goalDisabled}
                                className={`${smallButtonClass} bg-rose-50 text-rose-700 border border-rose-200 hover:bg-rose-100`}
                              >
                                取消
                              </button>
                            )}
                            {canResumeGoal && (
                              <button
                                type="button"
                                onClick={handleResumeGoal}
                                disabled={goalDisabled}
                                className={`${smallButtonClass} bg-blue-50 text-blue-700 border border-blue-200 hover:bg-blue-100`}
                                title="沿用已批准的同一计划版本与权限模式恢复执行"
                              >
                                恢复
                              </button>
                            )}
                            {canRetryGoal && (
                              <button
                                type="button"
                                onClick={handleRetryGoal}
                                disabled={goalDisabled}
                                className={`${smallButtonClass} bg-blue-50 text-blue-700 border border-blue-200 hover:bg-blue-100`}
                              >
                                重试
                              </button>
                            )}
                            {canReopenGoal && (
                              <button
                                type="button"
                                onClick={handleReopenGoal}
                                disabled={goalDisabled}
                                className={`${smallButtonClass} bg-slate-50 text-slate-700 border border-slate-200 hover:bg-slate-100 ${
                                  canReopenGoal && !canReviewGoal
                                    ? 'col-span-2'
                                    : ''
                                }`}
                              >
                                重新打开
                              </button>
                            )}
                            {canReviewGoal && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => handleGoalReview(true)}
                                  disabled={goalDisabled || !goalNote.trim()}
                                  className={`${smallButtonClass} bg-emerald-50 text-emerald-700 border border-emerald-200 hover:bg-emerald-100`}
                                  title={
                                    goalNote.trim()
                                      ? '人工验收通过'
                                      : '请先填写验收备注'
                                  }
                                >
                                  人工验收通过
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleGoalReview(false)}
                                  disabled={goalDisabled || !goalNote.trim()}
                                  className={`${smallButtonClass} bg-rose-50 text-rose-700 border border-rose-200 hover:bg-rose-100`}
                                  title={
                                    goalNote.trim()
                                      ? '人工驳回'
                                      : '请先填写验收备注'
                                  }
                                >
                                  人工驳回
                                </button>
                              </>
                            )}
                          </div>
                          {canReviewGoal && (
                            <p className="text-[9px] text-slate-400">
                              人工验收需要填写备注，只会处理 manual 验收项。
                            </p>
                          )}
                          {!goalBusy &&
                            !canRequestApproval &&
                            !canPauseGoal &&
                            !canResumeGoal &&
                            !canRetryGoal &&
                            !canReopenGoal &&
                            !canReviewGoal && (
                              <p className="text-[9px] text-slate-400">
                                当前状态没有可用的目标操作；可等待服务器状态同步。
                              </p>
                            )}
                          {goalBusy && (
                            <p className="flex items-center gap-1 text-[9px] text-violet-600">
                              <span className="material-symbols-outlined text-[12px] animate-spin">
                                progress_activity
                              </span>
                              正在提交…
                            </p>
                          )}
                          {goalError && (
                            <div className="rounded-lg border border-rose-200 bg-rose-50 px-2 py-1.5 text-[9.5px] text-rose-700 whitespace-pre-wrap break-words">
                              {goalError}
                            </div>
                          )}
                        </div>
                      </>
                    )}

                    <p className="text-[9px] leading-relaxed text-violet-500/90">
                      目标卡片不能手动完成、请求评审或移入评审/完成列；完成只能来自
                      Run 的验收结果。
                    </p>
                  </div>
                </section>
              ) : null}

              {/* Move & lifecycle */}
              <section className="space-y-2">
                <SectionTitle icon="swap_horiz">移动 / 生命周期</SectionTitle>
                <div className="rounded-xl bg-white/70 border border-slate-200/80 p-2.5 space-y-2">
                  <div className="flex items-center gap-1.5">
                    <SelectMenu
                      value={moveTarget}
                      options={moveOptions}
                      onChange={(value) => setMoveTarget(value)}
                      disabled={busy || targets.length === 0}
                      ariaLabel="移动到状态"
                      className={`${inputClass} py-1.5 flex-1`}
                    />
                    <button
                      type="button"
                      onClick={() => void handleMove()}
                      disabled={busy || !moveTarget}
                      className={`${smallButtonClass} bg-blue-600 text-white hover:bg-blue-500 ${
                        actionKey?.startsWith('move:') ? 'opacity-60' : ''
                      }`}
                    >
                      {actionKey?.startsWith('move:') ? '移动中…' : '移动'}
                    </button>
                  </div>
                  <input
                    value={note}
                    onChange={(event) => setNote(event.target.value)}
                    placeholder={
                      task.goal_mode
                        ? '归档备注（可选）'
                        : '备注 / 摘要（完成、评审、移动时可选）'
                    }
                    className={inputClass}
                  />
                  {task.goal_mode ? (
                    <p className="rounded-lg bg-violet-50/70 border border-violet-200 px-2 py-1.5 text-[9px] leading-relaxed text-violet-600">
                      目标卡片只允许归档；完成由 Run 验收决定，不提供手动完成或请求评审，也不能移动到评审/完成列。
                    </p>
                  ) : (
                    <div className="grid grid-cols-2 gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handleReview()}
                        disabled={busy || !canRequestReview}
                        className={`${smallButtonClass} bg-violet-50 text-violet-700 border border-violet-200 hover:bg-violet-100 ${
                          actionKey?.startsWith('review:') ? 'opacity-60' : ''
                        }`}
                        title={
                          canRequestReview
                            ? '把任务交给评审'
                            : '只有 running / ready 状态可以请求评审'
                        }
                      >
                        请求评审
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleComplete()}
                        disabled={busy || !canComplete}
                        className={`${smallButtonClass} bg-emerald-50 text-emerald-700 border border-emerald-200 hover:bg-emerald-100 ${
                          actionKey?.startsWith('complete:') ? 'opacity-60' : ''
                        }`}
                        title={
                          canComplete
                            ? '标记完成'
                            : '当前状态不能直接完成'
                        }
                      >
                        完成
                      </button>
                    </div>
                  )}
                </div>
              </section>

              {/* Blocking */}
              <section className="space-y-2">
                <SectionTitle icon="block">阻塞</SectionTitle>
                <div className="rounded-xl bg-white/70 border border-slate-200/80 p-2.5 space-y-2">
                  <div className="grid grid-cols-[116px_1fr] gap-1.5">
                    <SelectMenu
                      value={blockKind}
                      options={KANBAN_BLOCK_KINDS.map((kind) => ({
                        value: kind,
                        label: KANBAN_BLOCK_KIND_LABELS[kind],
                      }))}
                      onChange={(value) => setBlockKind(value)}
                      disabled={busy || !canBlock}
                      ariaLabel="阻塞类型"
                      className={`${inputClass} py-1.5`}
                    />
                    <input
                      value={blockReason}
                      onChange={(event) => setBlockReason(event.target.value)}
                      placeholder="阻塞原因（建议填写）"
                      disabled={busy || !canBlock}
                      className={inputClass}
                    />
                  </div>
                  {(!task.execution_scope || task.execution_scope.profileId !== (task.assignee || profileId) || (task.status === 'blocked' && task.execution_scope.permissionMode === 'ask')) && task.status !== 'running' && (
                    <div className="space-y-1 rounded-lg border border-amber-200 bg-amber-50 p-2">
                      <p className="text-[10px] text-amber-800">此任务需要当前执行人的权限。请选择此卡权限并确认，然后解除阻塞；ask 模式不能无人值守执行。</p>
                      <SelectMenu value={cardPermission} options={KANBAN_RUN_PERMISSION_MODES.map((mode) => ({ value: mode, label: mode }))}
                        onChange={(value) => setCardPermission(value as KanbanRunPermissionMode)} ariaLabel="此卡权限" disabled={cardAuthBusy} />
                      <button type="button" className={smallButtonClass} disabled={cardAuthBusy} onClick={() => {
                        setCardAuthBusy(true); setCardAuthError(null);
                        void authorizeTask(profileId, task.id, cardPermission).then(() => openTask(task.id))
                          .catch((error) => setCardAuthError(error instanceof Error ? error.message : String(error)))
                          .finally(() => setCardAuthBusy(false));
                      }}>确认此卡权限</button>
                      {cardAuthError && <p className="text-[10px] text-rose-700">{cardAuthError}</p>}
                    </div>
                  )}
                  <div className="grid grid-cols-2 gap-1.5">
                    <button
                      type="button"
                      onClick={() => void handleBlock()}
                      disabled={busy || !canBlock}
                      className={`${smallButtonClass} bg-rose-50 text-rose-700 border border-rose-200 hover:bg-rose-100 ${
                        actionKey?.startsWith('block:') ? 'opacity-60' : ''
                      }`}
                      title={
                        canBlock
                          ? '阻塞任务'
                          : '只有 running / ready 状态可以阻塞'
                      }
                    >
                      {actionKey?.startsWith('block:') ? '阻塞中…' : '阻塞任务'}
                    </button>
                    <button
                      type="button"
                      onClick={() => void unblockTask(task.id)}
                      disabled={busy || !canUnblock}
                      className={`${smallButtonClass} bg-slate-50 text-slate-700 border border-slate-200 hover:bg-slate-100 ${
                        actionKey?.startsWith('unblock:') ? 'opacity-60' : ''
                      }`}
                      title={
                        canUnblock ? '解除阻塞' : '只有 blocked 状态可以解除'
                      }
                    >
                      解除阻塞
                    </button>
                  </div>
                  {task.block_sticky ? (
                    <p className="text-[9px] text-rose-500">
                      强制阻塞：必须显式解除阻塞后才能继续。
                    </p>
                  ) : null}
                </div>
              </section>

              {/* Request changes (not available for goal cards) */}
              {!task.goal_mode && (
              <section className="space-y-2">
                <SectionTitle icon="edit_note">请求修改</SectionTitle>
                <div className="rounded-xl bg-white/70 border border-slate-200/80 p-2.5 space-y-2">
                  <textarea
                    value={changesReason}
                    onChange={(event) => setChangesReason(event.target.value)}
                    rows={2}
                    placeholder="说明需要修改的内容（必填）"
                    className={`${inputClass} resize-none`}
                  />
                  <button
                    type="button"
                    onClick={() => void handleChanges()}
                    disabled={busy || !canRequestChanges || !changesReason.trim()}
                    className={`${smallButtonClass} w-full bg-orange-50 text-orange-700 border border-orange-200 hover:bg-orange-100 ${
                      actionKey?.startsWith('changes:') ? 'opacity-60' : ''
                    }`}
                    title={
                      canRequestChanges
                        ? '退回给实现者'
                        : '只有评审 lane 正在运行（running + 来自 review 的 run）时可以请求修改'
                    }
                  >
                    {actionKey?.startsWith('changes:')
                      ? '提交中…'
                      : '请求修改'}
                  </button>
                  {!canRequestChanges && (
                    <p className="text-[9px] text-slate-400">
                      请求修改要求任务处于 running，且当前 run 从 review lane
                      领取。
                    </p>
                  )}
                </div>
              </section>
              )}

              {/* Dependencies */}
              <section className="space-y-2">
                <SectionTitle icon="account_tree">依赖关系</SectionTitle>
                <div className="space-y-1.5">
                  {task.parents.length === 0 && task.children.length === 0 ? (
                    <p className="text-[10px] text-slate-400 px-1">
                      没有依赖。子任务在所有 parent 完成前不会被提升到 ready。
                    </p>
                  ) : null}
                  {task.parents.map((parentId) => (
                    <DependencyRow
                      key={`parent:${parentId}`}
                      id={parentId}
                      direction="parent"
                      linkedTask={taskById.get(parentId)}
                      busy={busy}
                      onOpen={(id) => void openTask(id)}
                      onUnlink={() => void unlinkDependency(parentId, task.id)}
                    />
                  ))}
                  {task.children.map((childId) => (
                    <DependencyRow
                      key={`child:${childId}`}
                      id={childId}
                      direction="child"
                      linkedTask={taskById.get(childId)}
                      busy={busy}
                      onOpen={(id) => void openTask(id)}
                      onUnlink={() => void unlinkDependency(task.id, childId)}
                    />
                  ))}
                </div>
                <div className="flex items-center gap-1.5">
                  <input
                    value={newParentId}
                    onChange={(event) => setNewParentId(event.target.value)}
                    placeholder="添加 parent 任务 ID"
                    className={`${inputClass} font-mono`}
                  />
                  <button
                    type="button"
                    onClick={() => void handleLinkParent()}
                    disabled={busy || !newParentId.trim() || newParentId.trim() === task.id}
                    className={`${smallButtonClass} bg-blue-50 text-blue-700 border border-blue-200 hover:bg-blue-100 shrink-0 ${
                      actionKey?.startsWith('link:') ? 'opacity-60' : ''
                    }`}
                  >
                    添加
                  </button>
                </div>
              </section>

              {/* Comments */}
              <section className="space-y-2">
                <SectionTitle icon="forum">
                  评论 · {comments.length}
                </SectionTitle>
                <div className="space-y-1.5">
                  {comments.length === 0 ? (
                    <p className="text-[10px] text-slate-400 px-1">
                      暂无评论。
                    </p>
                  ) : (
                    comments.map((comment) => (
                      <div
                        key={comment.id}
                        className="rounded-xl bg-white/80 border border-slate-200/80 px-3 py-2"
                      >
                        <div className="flex items-center justify-between gap-2 text-[9px] text-slate-400">
                          <span className="font-semibold text-slate-600">
                            {comment.author}
                          </span>
                          <span>{formatKanbanTime(comment.created_at)}</span>
                        </div>
                        <p className="mt-1 text-[10.5px] leading-relaxed text-slate-600 whitespace-pre-wrap break-words">
                          {comment.body}
                        </p>
                      </div>
                    ))
                  )}
                </div>
                <div className="space-y-1.5">
                  <textarea
                    value={commentBody}
                    onChange={(event) => setCommentBody(event.target.value)}
                    rows={2}
                    placeholder="以 user 身份添加评论…"
                    className={`${inputClass} resize-none`}
                  />
                  <button
                    type="button"
                    onClick={() => void handleComment()}
                    disabled={busy || !commentBody.trim()}
                    className={`${smallButtonClass} w-full bg-blue-600 text-white hover:bg-blue-500 ${
                      actionKey === 'comment' ? 'opacity-60' : ''
                    }`}
                  >
                    {actionKey === 'comment' ? '提交中…' : '添加评论'}
                  </button>
                </div>
              </section>

              {/* Runs */}
              <section className="space-y-2">
                <SectionTitle icon="history">运行历史 · {runs.length}</SectionTitle>
                <div className="space-y-1.5">
                  {runs.length === 0 ? (
                    <p className="text-[10px] text-slate-400 px-1">
                      还没有 run 记录。
                    </p>
                  ) : (
                    runs
                      .slice()
                      .reverse()
                      .map((run) => (
                        <div
                          key={run.id}
                          className="rounded-xl bg-white/80 border border-slate-200/80 px-3 py-2"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span
                                className={`text-[9px] font-bold border rounded-full px-1.5 py-0.5 ${
                                  RUN_STATUS_CLASS[run.status] ||
                                  'bg-slate-100 text-slate-600 border-slate-200'
                                }`}
                              >
                                {run.status}
                              </span>
                              {run.claimed_from && (
                                <span className="text-[9px] text-slate-400">
                                  from {run.claimed_from}
                                </span>
                              )}
                              <span className="font-mono text-[9px] text-slate-400">
                                run #{run.id}
                                {run.run_id ? ` · ${run.run_id}` : ''}
                              </span>
                            </div>
                            <span className="text-[9px] text-slate-400 shrink-0">
                              {formatKanbanDuration(run.started_at, run.ended_at)}
                            </span>
                          </div>
                          <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[9px] text-slate-400">
                            <span>profile: {run.profile || '—'}</span>
                            <span>pid: {run.worker_pid ?? '—'}</span>
                            <span>
                              {formatKanbanTime(run.started_at)} →{' '}
                              {run.ended_at
                                ? formatKanbanTime(run.ended_at)
                                : 'running'}
                            </span>
                          </div>
                          {run.outcome && (
                            <div className="mt-1 text-[9.5px] text-slate-500">
                              outcome: {run.outcome}
                            </div>
                          )}
                          {run.summary && (
                            <p className="mt-1 text-[10px] text-slate-600 whitespace-pre-wrap break-words">
                              {run.summary}
                            </p>
                          )}
                          {run.error && (
                            <p className="mt-1 text-[10px] text-rose-600 whitespace-pre-wrap break-words">
                              {run.error}
                            </p>
                          )}
                        </div>
                      ))
                  )}
                </div>
              </section>
            </>
          )}
        </div>

        <footer className="px-5 py-2.5 border-t border-slate-200/70 bg-white/50 shrink-0 flex items-center justify-between gap-2 text-[9px] text-slate-400">
          <span>所有修改写入当前 Profile 的任务板</span>
          <span className="font-mono">{taskId}</span>
        </footer>
      </aside>
    </div>
  );
};

export default KanbanCardDrawer;
