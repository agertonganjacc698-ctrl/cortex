import { useEffect, useRef, useState, type FC } from 'react';
import { useChatStore } from '../../store/useChatStore';
import { useProfileStore } from '../../store/useProfileStore';
import {
  GOAL_STATUS_LABELS,
  useGoalRunStore,
  type GoalRunAction,
  type GoalRunTarget,
} from '../../store/useGoalRunStore';
import { DEFAULT_PROFILE_ID } from '../../lib/profiles';
import { WorkingDots } from './TurnStepsCard';

/** Standalone Plans hide once closed. */
const CLOSED_PLAN_STATUSES = new Set<string>(['completed', 'cancelled']);

const ACTIVE_TIMER_STATUSES = new Set<string>(['draft', 'planning', 'running', 'verifying']);

const GOAL_STATUS_PILL: Record<string, string> = {
  draft: 'bg-slate-100 text-slate-600',
  planning: 'bg-blue-50 text-blue-600',
  pending_approval: 'bg-amber-50 text-amber-700',
  running: 'bg-blue-50 text-blue-600',
  verifying: 'bg-indigo-50 text-indigo-600',
  paused: 'bg-slate-100 text-slate-600',
  blocked: 'bg-amber-50 text-amber-700',
  failed: 'bg-rose-50 text-rose-600',
  awaiting_review: 'bg-violet-50 text-violet-600',
  completed: 'bg-emerald-50 text-emerald-700',
  cancelled: 'bg-slate-100 text-slate-500',
};

const PLAN_STATUS_LABELS: Record<string, string> = {
  draft: '准备中',
  planning: '生成计划',
  pending_approval: '待审阅',
  running: '执行中',
  verifying: '正在验证',
  paused: '已暂停',
  blocked: '已阻塞',
  failed: '失败',
  completed: '已完成',
  cancelled: '已取消',
  awaiting_review: '待验收',
};

const formatElapsed = (startedAt?: string, nowMs?: number): string => {
  if (!startedAt) return '0s';
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return '0s';
  const totalSec = Math.max(0, Math.floor(((nowMs ?? Date.now()) - start) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return `${mins}m ${String(secs).padStart(2, '0')}s`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h ${String(remMins).padStart(2, '0')}m`;
};

const ICON_BTN =
  'inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer';

/** Circular target icon inspired by modern docked Goal status trays. */
const GoalTargetIcon: FC<{ active?: boolean; tone?: string }> = ({
  active = false,
  tone = 'text-slate-400',
}) => (
  <svg
    aria-hidden="true"
    viewBox="0 0 20 20"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={`h-[16px] w-[16px] shrink-0 ${tone} ${active ? 'animate-pulse' : ''}`}
  >
    <circle cx="10" cy="10" r="7" strokeDasharray="32 10" />
    <circle cx="10" cy="10" r="3.6" />
    <circle cx="10" cy="10" r="1.1" fill="currentColor" stroke="none" />
    <path d="M14.2 5.8L17 3m0 0h-2.5M17 3v2.5" />
  </svg>
);

const PauseCircleIcon: FC = () => (
  <svg
    aria-hidden="true"
    viewBox="0 0 20 20"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    className="h-[14px] w-[14px]"
  >
    <circle cx="10" cy="10" r="7.2" />
    <path d="M8.3 7.3v5.4M11.7 7.3v5.4" />
  </svg>
);

const PlayCircleIcon: FC = () => (
  <svg
    aria-hidden="true"
    viewBox="0 0 20 20"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    className="h-[14px] w-[14px]"
  >
    <circle cx="10" cy="10" r="7.2" />
    <path d="M8.6 7.4l4.2 2.6-4.2 2.6V7.4z" fill="currentColor" stroke="none" />
  </svg>
);

const ExpandCornersIcon: FC = () => (
  <svg
    aria-hidden="true"
    viewBox="0 0 20 20"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    className="h-[14px] w-[14px]"
  >
    <path d="M12.5 4.5h3v3M7.5 15.5h-3v-3" />
  </svg>
);

const iconToneForStatus = (status: string): string => {
  switch (status) {
    case 'planning':
    case 'running':
    case 'verifying':
      return 'text-blue-500';
    case 'blocked':
    case 'pending_approval':
      return 'text-amber-500';
    case 'awaiting_review':
      return 'text-violet-500';
    case 'failed':
      return 'text-rose-500';
    case 'completed':
      return 'text-emerald-500';
    case 'paused':
    default:
      return 'text-slate-400';
  }
};

/**
 * Compact Goal / Plan status bar docked directly onto the top edge of the input
 * capsule. For Goal mode this is the ONLY dedicated UI control: it shows the
 * goal summary, real status, Pause/Continue, and a lightweight overflow menu
 * for Edit Goal and Cancel Goal. Progress and deliverables live in normal chat.
 */
export const GoalStatusStrip: FC = () => {
  const goal = useGoalRunStore((state) => state.goal);
  const plan = useGoalRunStore((state) => state.plan);
  const busy = useGoalRunStore((state) => state.busy);
  const error = useGoalRunStore((state) => state.error);
  const act = useGoalRunStore((state) => state.act);
  const editGoal = useGoalRunStore((state) => state.editGoal);
  const openDetails = useGoalRunStore((state) => state.openDetails);
  const dismissError = useGoalRunStore((state) => state.dismissError);

  const currentProfileId =
    useProfileStore((state) => state.currentProfileId) || DEFAULT_PROFILE_ID;
  const activeSessionId = useChatStore((state) => state.activeSessionId) || 'default';
  const planMode = useChatStore((state) => {
    const sessionId = state.activeSessionId;
    if (!sessionId) return false;
    return Boolean(state.sessions.find((session) => session.id === sessionId)?.planMode);
  });

  const [dismissedCompletedId, setDismissedCompletedId] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const [editingGoal, setEditingGoal] = useState(false);
  const [editDraft, setEditDraft] = useState('');
  const [editConstraintsDraft, setEditConstraintsDraft] = useState('');
  const [nowMs, setNowMs] = useState(() => Date.now());
  const menuContainerRef = useRef<HTMLDivElement>(null);

  const scopedGoal =
    goal && goal.profileId === currentProfileId && goal.sessionId === activeSessionId
      ? goal
      : null;
  const scopedPlan =
    plan && plan.profileId === currentProfileId && plan.sessionId === activeSessionId
      ? plan
      : null;

  const visibleGoal =
    scopedGoal &&
    scopedGoal.status !== 'cancelled' &&
    !(scopedGoal.status === 'completed' && dismissedCompletedId === scopedGoal.id)
      ? scopedGoal
      : null;
  const visiblePlan =
    scopedPlan && !CLOSED_PLAN_STATUSES.has(scopedPlan.status) ? scopedPlan : null;

  const heldByPlanning = planMode && visibleGoal?.status === 'paused';

  useEffect(() => {
    if (dismissedCompletedId && scopedGoal?.id !== dismissedCompletedId) {
      setDismissedCompletedId(null);
    }
  }, [dismissedCompletedId, scopedGoal?.id]);

  useEffect(() => {
    setMenuOpen(false);
    setConfirmingCancel(false);
    setEditingGoal(false);
  }, [visibleGoal?.id, currentProfileId, activeSessionId]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (
        menuContainerRef.current &&
        !menuContainerRef.current.contains(event.target as Node)
      ) {
        setMenuOpen(false);
        setConfirmingCancel(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMenuOpen(false);
        setConfirmingCancel(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  const shouldTick = Boolean(
    visibleGoal && ACTIVE_TIMER_STATUSES.has(visibleGoal.status)
  );
  useEffect(() => {
    if (!shouldTick) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [shouldTick, visibleGoal?.id, visibleGoal?.startedAt]);

  if (!visibleGoal && !visiblePlan) return null;

  const goalTarget: GoalRunTarget | null = visibleGoal
    ? {
        profileId: visibleGoal.profileId,
        sessionId: visibleGoal.sessionId,
        id: visibleGoal.id,
      }
    : null;
  const planTarget: GoalRunTarget | null = visiblePlan
    ? {
        profileId: visiblePlan.profileId,
        sessionId: visiblePlan.sessionId,
        id: visiblePlan.id,
      }
    : null;

  const goalTitle = visibleGoal ? visibleGoal.title || '未命名目标' : '';
  const goalStatusLabel = visibleGoal
    ? visibleGoal.status === 'blocked' &&
      visibleGoal.stopReasonCode === 'clarification_needed'
      ? '等待回复'
      : GOAL_STATUS_LABELS[visibleGoal.status] ||
        visibleGoal.statusLabel ||
        visibleGoal.status
    : '';
  const goalStatusPillCls = visibleGoal
    ? GOAL_STATUS_PILL[visibleGoal.status] || 'bg-slate-100 text-slate-600'
    : '';
  const showElapsed = Boolean(
    visibleGoal && ACTIVE_TIMER_STATUSES.has(visibleGoal.status)
  );
  const goalElapsed = visibleGoal
    ? formatElapsed(visibleGoal.startedAt, nowMs)
    : '0s';
  const goalStepProgress =
    visibleGoal && visibleGoal.totalSteps > 0
      ? `${visibleGoal.completedSteps}/${visibleGoal.totalSteps} 步`
      : '';

  const planTitle = visiblePlan ? visiblePlan.title || '未命名计划' : '';
  const planPhaseLabel = visiblePlan
    ? visiblePlan.statusLabel?.trim() ||
      PLAN_STATUS_LABELS[visiblePlan.status] ||
      visiblePlan.status
    : '';

  const runAction = (action: GoalRunAction) => {
    if (busy || !goalTarget) return;
    setMenuOpen(false);
    setConfirmingCancel(false);
    void act(goalTarget, action);
  };

  const openInlineEditor = () => {
    if (!visibleGoal) return;
    setEditDraft(visibleGoal.description || visibleGoal.title || '');
    setEditConstraintsDraft((visibleGoal.constraints || []).join('\n'));
    setMenuOpen(false);
    setConfirmingCancel(false);
    setEditingGoal(true);
  };

  const submitGoalEdit = async () => {
    if (!goalTarget || !editDraft.trim() || busy) return;
    const constraints = editConstraintsDraft
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    const ok = await editGoal(goalTarget, {
      goalDescription: editDraft.trim(),
      constraints,
    });
    if (ok) {
      setEditingGoal(false);
    }
  };

  const isGoalClosed = visibleGoal?.status === 'completed';

  return (
    <div
      data-cortex-goal-status-strip="true"
      className="relative z-10 mx-3 -mb-3 min-w-0 rounded-t-[18px] border border-b-0 border-slate-200/85 bg-white/95 px-3.5 pb-4 pt-2 text-xs text-slate-700 shadow-[0_-2px_12px_rgba(15,23,42,0.03)] backdrop-blur-xl"
    >
      {/* Lightweight inline Goal editor (replaces full management drawer) */}
      {editingGoal && visibleGoal && (
        <div
          data-cortex-goal-inline-editor="true"
          className="mb-2.5 rounded-xl border border-slate-200/90 bg-slate-50/90 p-2.5 space-y-2"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11.5px] font-semibold text-slate-700">
              修改当前目标
            </span>
            <span className="text-[10px] text-slate-400">
              已完成步骤会保留，剩余步骤按新目标继续
            </span>
          </div>
          <textarea
            value={editDraft}
            onChange={(event) => setEditDraft(event.target.value)}
            rows={2}
            placeholder="描述你要达成的目标..."
            aria-label="目标内容"
            className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[12px] text-slate-800 outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-500/15 resize-none"
          />
          <textarea
            value={editConstraintsDraft}
            onChange={(event) => setEditConstraintsDraft(event.target.value)}
            rows={1}
            placeholder="补充约束或范围限制（可选，每行一条）"
            aria-label="补充约束"
            className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] text-slate-700 outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-500/15 resize-none"
          />
          <div className="flex items-center justify-end gap-1.5">
            <button
              type="button"
              onClick={() => setEditingGoal(false)}
              disabled={busy !== null}
              className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-40 cursor-pointer"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => void submitGoalEdit()}
              disabled={busy !== null || !editDraft.trim()}
              className="rounded-lg bg-blue-600 px-3 py-1 text-[11px] font-semibold text-white hover:bg-blue-500 disabled:opacity-40 cursor-pointer"
            >
              {busy === 'edit' ? '保存中...' : '保存并应用'}
            </button>
          </div>
        </div>
      )}

      {visiblePlan && planTarget && (
        <div
          data-cortex-plan-status-row="true"
          className={`flex min-w-0 items-center gap-2 ${
            visibleGoal ? 'mb-1.5 border-b border-slate-100 pb-1.5' : ''
          }`}
        >
          <span
            aria-hidden="true"
            className="material-symbols-outlined shrink-0 text-[15px] text-violet-500"
          >
            checklist
          </span>
          <span className="shrink-0 text-[12px] font-medium text-slate-800">
            计划 · {planPhaseLabel}
          </span>
          <span
            className="min-w-0 flex-1 truncate text-[12px] text-slate-500"
            title={planTitle}
          >
            {planTitle}
          </span>
          <button
            type="button"
            onClick={() => openDetails(planTarget)}
            className={ICON_BTN}
            aria-label={`查看计划详情：${planTitle}`}
            title="查看计划详情"
          >
            <ExpandCornersIcon />
          </button>
        </div>
      )}

      {visibleGoal && goalTarget && (
        <div
          data-cortex-goal-status-row="true"
          data-cortex-goal-status={visibleGoal.status}
          className="flex min-w-0 items-center justify-between gap-2"
        >
          <div
            className="flex min-w-0 flex-1 items-center gap-2 py-0.5"
            title={[goalStatusLabel, visibleGoal.description || goalTitle, goalStepProgress]
              .filter(Boolean)
              .join(' · ')}
          >
            <GoalTargetIcon
              active={ACTIVE_TIMER_STATUSES.has(visibleGoal.status)}
              tone={iconToneForStatus(visibleGoal.status)}
            />
            <span
              data-cortex-goal-status-label="true"
              className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${goalStatusPillCls}`}
            >
              {goalStatusLabel}
            </span>
            <span className="min-w-0 truncate text-[13px] font-medium text-slate-700">
              {goalTitle}
            </span>
            {showElapsed && visibleGoal.liveActivity && (
              <span
                data-cortex-goal-live-activity="true"
                className="hidden sm:inline-block min-w-0 max-w-[240px] truncate text-[11.5px] text-slate-500"
                title={visibleGoal.liveActivity}
              >
                · {visibleGoal.liveActivity}
              </span>
            )}
            {(visibleGoal.subagentTotalCount || 0) > 0 && (
              <span
                data-cortex-goal-subagent-count="true"
                className="shrink-0 rounded-full bg-slate-100 px-2 py-0.5 text-[10.5px] font-medium tabular-nums text-slate-600"
                title={`真实内部子代理：运行中 ${visibleGoal.subagentRunningCount || 0}，已结束 ${visibleGoal.subagentFinishedCount || 0}`}
              >
                子代理 {visibleGoal.subagentRunningCount || 0} 运行 / {visibleGoal.subagentFinishedCount || 0} 结束
              </span>
            )}
            {goalStepProgress && (
              <span className="shrink-0 text-[11.5px] tabular-nums text-slate-400">
                · {goalStepProgress}
              </span>
            )}
            {showElapsed && (
              <span
                className="shrink-0 text-[11.5px] tabular-nums text-slate-400"
                title="已用时间（状态由真实运行事件更新）"
              >
                · {goalElapsed}
              </span>
            )}
            {busy && (
              <span
                role="status"
                aria-live="polite"
                className="inline-flex shrink-0 items-center text-slate-400"
              >
                <WorkingDots size="sm" />
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {visibleGoal.canPause && (
              <button
                type="button"
                onClick={() => runAction('pause')}
                disabled={busy !== null}
                className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-[11.5px] font-medium text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
                aria-label={`暂停目标：${goalTitle}`}
                title="暂停目标"
              >
                <PauseCircleIcon />
                <span>暂停</span>
              </button>
            )}

            {visibleGoal.canResume && !heldByPlanning && (
              <button
                type="button"
                onClick={() => runAction('resume')}
                disabled={busy !== null}
                className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg bg-blue-50/90 px-2 text-[11.5px] font-medium text-blue-600 transition-colors hover:bg-blue-100/80 hover:text-blue-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
                aria-label={`继续目标：${goalTitle}`}
                title="继续目标"
              >
                <PlayCircleIcon />
                <span>继续</span>
              </button>
            )}

            {!isGoalClosed && (
              <div ref={menuContainerRef} className="relative">
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen((prev) => !prev);
                    setConfirmingCancel(false);
                  }}
                  disabled={busy !== null}
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  aria-label="目标更多操作"
                  title="编辑或取消目标"
                  className={ICON_BTN}
                >
                  <span
                    aria-hidden="true"
                    className="material-symbols-outlined text-[16px]"
                  >
                    more_horiz
                  </span>
                </button>

                {menuOpen && (
                  <div
                    role="menu"
                    data-cortex-goal-actions-menu="true"
                    className="absolute bottom-full right-0 mb-1.5 w-36 rounded-xl border border-slate-200/90 bg-white/95 p-1 shadow-xl backdrop-blur-xl z-30"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      onClick={openInlineEditor}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[11.5px] font-medium text-slate-700 transition-colors hover:bg-slate-100 cursor-pointer"
                    >
                      <span
                        aria-hidden="true"
                        className="material-symbols-outlined text-[15px] text-slate-400"
                      >
                        edit
                      </span>
                      <span>编辑目标</span>
                    </button>

                    {confirmingCancel ? (
                      <div className="mt-0.5 rounded-lg border border-rose-200/80 bg-rose-50/90 px-2 py-1.5 space-y-1">
                        <p className="text-[10px] text-rose-700">
                          取消后不删除聊天记录
                        </p>
                        <div className="flex items-center justify-between gap-1 text-[11px]">
                          <button
                            type="button"
                            onClick={() => runAction('cancel')}
                            disabled={busy !== null}
                            className="font-semibold text-rose-600 hover:text-rose-700 cursor-pointer"
                          >
                            确认取消
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmingCancel(false)}
                            className="text-slate-500 hover:text-slate-700 cursor-pointer"
                          >
                            返回
                          </button>
                        </div>
                      </div>
                    ) : (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => setConfirmingCancel(true)}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[11.5px] font-medium text-rose-600 transition-colors hover:bg-rose-50 cursor-pointer"
                      >
                        <span
                          aria-hidden="true"
                          className="material-symbols-outlined text-[15px]"
                        >
                          cancel
                        </span>
                        <span>取消目标</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}

            {isGoalClosed && (
              <button
                type="button"
                onClick={() => setDismissedCompletedId(visibleGoal.id)}
                className={ICON_BTN}
                aria-label="收起已完成目标状态条"
                title="收起状态条"
              >
                <span
                  aria-hidden="true"
                  className="material-symbols-outlined text-[15px]"
                >
                  close
                </span>
              </button>
            )}
          </div>
        </div>
      )}

      {heldByPlanning && (
        <p
          role="status"
          className="mt-1 truncate text-[11px] text-indigo-600"
        >
          只读计划模式中，退出计划模式后可继续目标
        </p>
      )}

      {error && (
        <div
          role="alert"
          className="mt-1.5 flex items-center justify-between gap-2 rounded-lg border border-rose-200/80 bg-rose-50/90 px-2 py-1 text-[11px] text-rose-700"
        >
          <span className="min-w-0 flex-1 truncate">{error}</span>
          <button
            type="button"
            onClick={() => dismissError()}
            className="shrink-0 text-rose-500 hover:text-rose-700 cursor-pointer"
            aria-label="关闭目标运行错误提示"
            title="关闭"
          >
            ✕
          </button>
        </div>
      )}
    </div>
  );
};
