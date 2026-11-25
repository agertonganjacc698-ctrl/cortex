import { coreFetch } from '../lib/coreAuth';
import { create } from 'zustand';
import { useChatStore } from './useChatStore';
import { useProfileStore } from './useProfileStore';
import { DEFAULT_PROFILE_ID, withProfileParam } from '../lib/profiles';

/**
 * Shared, authoritative Goal + standalone Plan Run snapshot for the run status
 * strip, the message actions and the run panel.
 *
 * RunPanel remains the only GET /api/runs authority. Its list response is
 * published here; `refresh()` never fetches, it only asks the mounted panel to
 * fetch immediately. Lifecycle commands issued from the strip go through
 * `act()` which reuses the existing `/api/runs/{id}/{action}` routes with an
 * explicit profile scope.
 */

const BRIDGE = 'http://127.0.0.1:8765';

export type GoalRunAction = 'pause' | 'resume' | 'cancel';

/** Canonical status wording shared across the compact status bar and chat progress updates. */
export const GOAL_STATUS_LABELS: Record<string, string> = {
  draft: '准备中',
  planning: '正在规划',
  pending_approval: '等待继续',
  running: '正在执行',
  verifying: '正在验收',
  paused: '已暂停',
  blocked: '已阻塞',
  failed: '执行失败',
  awaiting_review: '待确认',
  completed: '已完成',
  cancelled: '已取消',
};

export type GoalRunTarget = {
  profileId: string;
  sessionId: string;
  id: string;
};

export type GoalEditPayload = {
  goalDescription: string;
  constraints?: string[];
};

export type GoalRunSummary = GoalRunTarget & {
  status: string;
  statusLabel: string;
  title: string;
  description?: string;
  constraints?: string[];
  completedSteps: number;
  totalSteps: number;
  startedAt?: string;
  reason?: string;
  stopReasonCode?: string;
  sourceMessageId?: string;
  goalVersion?: number;
  /** Latest real event-driven activity caption (active step / tool / phase). */
  liveActivity?: string;
  /** Real internal subagent counts computed strictly from lifecycle events. */
  subagentRunningCount?: number;
  subagentFinishedCount?: number;
  subagentTotalCount?: number;
  canPause: boolean;
  canResume: boolean;
  canCancel: boolean;
};

/** Active Profile + session that RunPanel is currently bound to. */
export interface GoalRunScope {
  profileId: string;
  sessionId: string | null;
}

/**
 * Opaque lease returned by `setGoalRunScope`. Publications carrying an older
 * epoch are discarded, so a stale list response can never republish another
 * scope (including a batched A -> B -> A profile switch).
 */
export interface GoalRunScopeToken extends GoalRunScope {
  epoch: number;
}

/** One-shot request for RunPanel to open/scroll to a matching Goal. */
export interface GoalRunFocusRequest {
  profileId: string;
  sessionId: string;
  id: string;
  editCriteria: boolean;
  nonce: number;
}

/** Registered by RunPanel: the only component allowed to GET the run list. */
export interface GoalRunRefreshHandler {
  /** Fetch the scoped run list immediately. Must not debounce. */
  refresh: () => void;
  /**
   * Discard any in-flight list GET. Called when a mutation starts so a
   * response that raced ahead of the mutation cannot overwrite fresher data.
   */
  invalidate?: () => void;
}

interface GoalRunStore {
  goal: GoalRunSummary | null;
  /** Current standalone Plan (`mode === 'plan'`), published from the same
   *  scoped list as `goal`. Kept separate so a latest Plan never masquerades
   *  as the Goal and a held/paused Goal stays visible. */
  plan: GoalRunSummary | null;
  busy: GoalRunAction | 'edit' | null;
  error: string | null;
  act: (target: GoalRunTarget, action: GoalRunAction) => Promise<void>;
  editGoal: (target: GoalRunTarget, payload: GoalEditPayload) => Promise<boolean>;
  openDetails: (target: GoalRunTarget, editCriteria?: boolean) => void;
  refresh: () => void;
  /** Acknowledge (dismiss) the scoped action error from the strip. */
  dismissError: () => void;
}

let registeredScope: GoalRunScope | null = null;
let scopeEpoch = 0;
/**
 * Synchronous duplicate-click guard; survives re-renders. Keyed by target so
 * an in-flight command for another Profile/session cannot block this scope.
 */
const inFlightKeys = new Set<string>();
/** Target of the action currently reflected in `busy` (display scoping). */
let busyTargetKey: string | null = null;
/** Monotonic id of the action currently reflected in `busy`. A late
 *  success/error/finally from an older request never acknowledges or clears a
 *  newer displayed action. */
let busyRequestId: number | null = null;
let actionRequestSeq = 0;
let pendingFocusRequest: GoalRunFocusRequest | null = null;
let focusNonce = 0;
const focusListeners = new Set<(request: GoalRunFocusRequest) => void>();
let refreshHandler: GoalRunRefreshHandler | null = null;

const currentProfileId = (): string =>
  useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID;

const currentSessionId = (): string | null =>
  useChatStore.getState().activeSessionId;

const runActionUrl = (runId: string, action: GoalRunAction, profileId: string) =>
  withProfileParam(
    `${BRIDGE}/api/runs/${encodeURIComponent(runId)}/${action}`,
    profileId
  );

const targetKeyFor = (
  target: Pick<GoalRunTarget, 'profileId' | 'sessionId' | 'id'>
): string => `${target.profileId}\u0000${target.sessionId}\u0000${target.id}`;

const isScopeTokenCurrent = (token: GoalRunScopeToken | null): boolean => {
  const scope = registeredScope;
  return Boolean(
    token &&
      scope &&
      token.epoch === scopeEpoch &&
      token.profileId === scope.profileId &&
      token.sessionId === scope.sessionId
  );
};

/** True when the action target is still the scope RunPanel is bound to AND
 *  the live app state has not moved to another Profile/session generation. */
function isTargetScopeCurrent(
  target: GoalRunTarget,
  epoch: number
): boolean {
  const scope = registeredScope;
  return (
    Boolean(scope) &&
    scopeEpoch === epoch &&
    scope!.profileId === target.profileId &&
    scope!.sessionId === target.sessionId &&
    currentProfileId() === target.profileId &&
    currentSessionId() === target.sessionId
  );
}

function actionErrorMessage(error: unknown): string {
  const name = (error as { name?: string } | null)?.name;
  if (name === 'TimeoutError' || name === 'AbortError') {
    return '操作超时，请重试';
  }
  const message = error instanceof Error ? error.message : String(error || '');
  return message.trim() || '操作失败，请重试';
}

/**
 * The single real pause/resume/cancel request. Both the strip/store path and
 * RunPanel's own details controls use this helper, so the exact endpoint,
 * profile scope and error text cannot drift. Approval, review, promote and
 * plan editing stay on RunPanel's separate authenticated routes.
 */
export async function requestGoalRunAction(
  target: GoalRunTarget,
  action: GoalRunAction
): Promise<void> {
  const session = useChatStore.getState().sessions.find((item) => item.id === target.sessionId);
  const pending = action === 'resume' && session?.pendingGoalPermission?.runId === target.id
    ? session.pendingGoalPermission : undefined;
  const body = pending ? JSON.stringify({ permissionMode: pending.mode, scopeChange: true, sessionId: target.sessionId }) : undefined;
  const response = await coreFetch(runActionUrl(target.id, action, target.profileId), {
    method: 'POST',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body,
    cache: 'no-store',
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) {
    let detail = '';
    try {
      const data: any = await response.json();
      detail = data?.error || data?.message || '';
    } catch {
      // Non-JSON error body: fall back to the status code.
    }
    throw new Error(detail || `请求失败 (${response.status})`);
  }
  if (pending) {
    useChatStore.setState((state) => ({ sessions: state.sessions.map((item) =>
      item.id === target.sessionId && item.pendingGoalPermission?.runId === target.id && item.pendingGoalPermission.mode === pending.mode
        ? { ...item, pendingGoalPermission: undefined, lastUpdatedAt: Date.now() } : item) }));
  }
}

export async function requestGoalEdit(
  target: GoalRunTarget,
  payload: GoalEditPayload
): Promise<void> {
  const url = withProfileParam(
    `${BRIDGE}/api/runs/${encodeURIComponent(target.id)}/goal`,
    target.profileId
  );
  const response = await coreFetch(url, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      goalDescription: payload.goalDescription,
      ...(payload.constraints !== undefined
        ? { constraints: payload.constraints }
        : {}),
    }),
    cache: 'no-store',
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) {
    let detail = '';
    try {
      const data: any = await response.json();
      detail = data?.error || data?.message || '';
    } catch {}
    throw new Error(detail || `保存修改失败 (${response.status})`);
  }
}

/**
 * Conservative optimistic result after a successful lifecycle command. Only
 * the status the server just acknowledged is asserted (never verification or
 * review outcomes); pause/resume eligibility is intentionally disabled until
 * the authoritative list refresh lands.
 */
const ACTION_RESULT: Record<
  GoalRunAction,
  {
    status: string;
    statusLabel: string;
    canPause: boolean;
    canResume: boolean;
    canCancel: boolean;
  }
> = {
  pause: {
    status: 'paused',
    statusLabel: GOAL_STATUS_LABELS.paused,
    canPause: false,
    canResume: false,
    canCancel: true,
  },
  resume: {
    status: 'running',
    statusLabel: GOAL_STATUS_LABELS.running,
    canPause: false,
    canResume: false,
    canCancel: true,
  },
  cancel: {
    status: 'cancelled',
    statusLabel: GOAL_STATUS_LABELS.cancelled,
    canPause: false,
    canResume: false,
    canCancel: false,
  },
};

function summaryMatchesTarget(
  summary: GoalRunSummary | null,
  target: GoalRunTarget
): boolean {
  return Boolean(
    summary &&
      summary.id === target.id &&
      summary.profileId === target.profileId &&
      summary.sessionId === target.sessionId
  );
}

/** True when the exact target is still what the user can see in this scope. */
function isTargetDisplayed(target: GoalRunTarget): boolean {
  const state = useGoalRunStore.getState();
  return (
    summaryMatchesTarget(state.goal, target) ||
    summaryMatchesTarget(state.plan, target)
  );
}

/**
 * Update the published summary for the exact target (Goal and/or Plan, when
 * they share the id) so the strip reflects a successful command even when the
 * follow-up authoritative refresh fails.
 */
function applyOptimisticAction(
  target: GoalRunTarget,
  action: GoalRunAction
): void {
  const state = useGoalRunStore.getState();
  const result = ACTION_RESULT[action];
  const withResult = (summary: GoalRunSummary): GoalRunSummary => ({
    ...summary,
    status: result.status,
    statusLabel: result.statusLabel,
    canPause: result.canPause,
    canResume: result.canResume,
    canCancel: result.canCancel,
  });
  const patch: Partial<Pick<GoalRunStore, 'goal' | 'plan'>> = {};
  if (summaryMatchesTarget(state.goal, target)) {
    patch.goal = withResult(state.goal!);
  }
  if (summaryMatchesTarget(state.plan, target)) {
    patch.plan = withResult(state.plan!);
  }
  if (patch.goal || patch.plan) {
    useGoalRunStore.setState(patch);
  }
}

/**
 * Acknowledge a successful pause/resume/cancel issued from ANY surface
 * (strip/store action or RunPanel's details controls). Applies the same
 * conservative optimistic summary, but only when the command's target is
 * still the displayed Goal/Plan in the current scope. Returns whether the
 * shared snapshot changed.
 *
 * Callers should follow with the authoritative refresh; this keeps the strip
 * accurate if that refresh fails (503/malformed/timeout).
 */
export function acknowledgeGoalRunAction(
  target: GoalRunTarget,
  action: GoalRunAction
): boolean {
  if (
    !target ||
    !target.profileId ||
    !target.sessionId ||
    !target.id ||
    (action !== 'pause' && action !== 'resume' && action !== 'cancel')
  ) {
    return false;
  }
  if (
    currentProfileId() !== target.profileId ||
    currentSessionId() !== target.sessionId
  ) {
    return false;
  }
  const scope = registeredScope;
  if (
    !scope ||
    scope.profileId !== target.profileId ||
    scope.sessionId !== target.sessionId
  ) {
    return false;
  }
  if (!isTargetDisplayed(target)) return false;
  applyOptimisticAction(target, action);
  return true;
}

function requestRunRefresh(): void {
  if (!refreshHandler) return;
  try {
    refreshHandler.refresh();
  } catch {
    // A broken panel must not break the strip/message actions.
  }
}

function invalidateRunFetch(): void {
  if (!refreshHandler?.invalidate) return;
  try {
    refreshHandler.invalidate();
  } catch {
    // Ignore: refreshing later is still safe.
  }
}

function sameGoalSummary(
  left: GoalRunSummary | null,
  right: GoalRunSummary | null
): boolean {
  if (!left || !right) return left === right;
  return (
    left.profileId === right.profileId &&
    left.sessionId === right.sessionId &&
    left.id === right.id &&
    left.status === right.status &&
    left.statusLabel === right.statusLabel &&
    left.title === right.title &&
    left.description === right.description &&
    (left.constraints || []).join('\u0000') ===
      (right.constraints || []).join('\u0000') &&
    left.completedSteps === right.completedSteps &&
    left.totalSteps === right.totalSteps &&
    left.reason === right.reason &&
    left.stopReasonCode === right.stopReasonCode &&
    left.sourceMessageId === right.sourceMessageId &&
    left.goalVersion === right.goalVersion &&
    left.liveActivity === right.liveActivity &&
    left.subagentRunningCount === right.subagentRunningCount &&
    left.subagentFinishedCount === right.subagentFinishedCount &&
    left.subagentTotalCount === right.subagentTotalCount &&
    left.canPause === right.canPause &&
    left.canResume === right.canResume &&
    left.canCancel === right.canCancel
  );
}

/**
 * Clear the active session's legacy `goal` text after an explicit successful
 * cancel, but only for the exact active scope and the currently published
 * goal. Shared by the strip's `act()` and RunPanel's own cancel button.
 */
export function clearLegacyGoalContextFor(target: GoalRunTarget): void {
  clearLegacyGoalContextIfTargeted(target);
}

function clearLegacyGoalContextIfTargeted(target: GoalRunTarget): void {
  const chat = useChatStore.getState();
  if (currentProfileId() !== target.profileId) return;
  if (chat.activeSessionId !== target.sessionId) return;
  const published = useGoalRunStore.getState().goal;
  if (
    !published ||
    published.id !== target.id ||
    published.profileId !== target.profileId ||
    published.sessionId !== target.sessionId
  ) {
    // Never clear the legacy goal text of another scope or another goal.
    return;
  }
  // setSessionGoal('') clears the legacy `session.goal` text for the active
  // session only, which we just verified is the cancelled target's session.
  chat.setSessionGoal('');
}

export const useGoalRunStore = create<GoalRunStore>()((set, get) => ({
  goal: null,
  plan: null,
  busy: null,
  error: null,

  act: async (target, action) => {
    if (
      !target ||
      !target.profileId ||
      !target.sessionId ||
      !target.id ||
      (action !== 'pause' && action !== 'resume' && action !== 'cancel')
    ) {
      return;
    }
    const scope = registeredScope;
    if (
      !scope ||
      scope.profileId !== target.profileId ||
      scope.sessionId !== target.sessionId
    ) {
      return;
    }
    if (
      currentProfileId() !== target.profileId ||
      currentSessionId() !== target.sessionId
    ) {
      return;
    }
    // Only ever command a run the user can currently see in this scope: the
    // published Goal or the published standalone Plan, never a stale target
    // from a previous publication.
    if (!isTargetDisplayed(target)) return;
    // Read-only planning holds a paused Goal. The strip hides resume; this
    // also rejects a same-tick click/programmatic call until the user exits
    // plan mode. Plan-mode runs are not gated by this rule.
    if (action === 'resume') {
      const publishedGoal = useGoalRunStore.getState().goal;
      if (
        summaryMatchesTarget(publishedGoal, target) &&
        publishedGoal?.status === 'paused'
      ) {
        const chat = useChatStore.getState();
        const planModeActive =
          chat.activeSessionId === target.sessionId &&
          Boolean(
            chat.sessions.find((session) => session.id === target.sessionId)
              ?.planMode
          );
        if (planModeActive) {
          set({ error: '请先退出只读计划模式，再显式恢复目标' });
          return;
        }
      }
    }
    // Block duplicate clicks synchronously, before the first await.
    const key = targetKeyFor(target);
    if (inFlightKeys.has(key)) return;
    inFlightKeys.add(key);
    const epoch = scopeEpoch;
    const requestId = ++actionRequestSeq;
    busyTargetKey = key;
    busyRequestId = requestId;
    try {
      set({ busy: action, error: null });
      // A list GET that started before this mutation must not win afterwards.
      invalidateRunFetch();
      await requestGoalRunAction(target, action);
      // Acknowledgements are scoped to this exact request AND the still
      // displayed target. A late response from an older target must not
      // touch the newly displayed run's busy/error.
      if (!isTargetScopeCurrent(target, epoch)) return;
      if (busyRequestId !== requestId || busyTargetKey !== key) return;
      if (!isTargetDisplayed(target)) return;
      set({ error: null });
      // Reflect the acknowledged state optimistically so a failed/503
      // follow-up refresh cannot leave the strip showing the stale status.
      acknowledgeGoalRunAction(target, action);
      if (action === 'cancel') {
        // Explicit cancel is the only action that clears the legacy goal
        // context; failed cancels never reach this branch.
        clearLegacyGoalContextIfTargeted(target);
      }
      requestRunRefresh();
    } catch (error) {
      if (
        isTargetScopeCurrent(target, epoch) &&
        busyRequestId === requestId &&
        busyTargetKey === key &&
        isTargetDisplayed(target)
      ) {
        set({ error: actionErrorMessage(error) });
      }
    } finally {
      inFlightKeys.delete(key);
      // Only the request that still owns the displayed busy target may clear
      // it; a newer action/publication may have taken over in the meantime.
      if (busyRequestId === requestId && busyTargetKey === key) {
        busyRequestId = null;
        busyTargetKey = null;
        if (isTargetScopeCurrent(target, epoch) && get().busy === action) {
          set({ busy: null });
        }
      }
    }
  },

  editGoal: async (target, payload) => {
    const trimmed = payload?.goalDescription?.trim() || '';
    if (!target || !target.profileId || !target.sessionId || !target.id || !trimmed) {
      return false;
    }
    const scope = registeredScope;
    if (
      !scope ||
      scope.profileId !== target.profileId ||
      scope.sessionId !== target.sessionId
    ) {
      return false;
    }
    if (
      currentProfileId() !== target.profileId ||
      currentSessionId() !== target.sessionId
    ) {
      return false;
    }
    if (!isTargetDisplayed(target)) return false;
    const key = targetKeyFor(target);
    if (inFlightKeys.has(key)) return false;
    inFlightKeys.add(key);
    const epoch = scopeEpoch;
    const requestId = ++actionRequestSeq;
    busyTargetKey = key;
    busyRequestId = requestId;
    try {
      set({ busy: 'edit', error: null });
      invalidateRunFetch();
      await requestGoalEdit(target, {
        goalDescription: trimmed,
        ...(payload.constraints !== undefined ? { constraints: payload.constraints } : {}),
      });
      if (!isTargetScopeCurrent(target, epoch)) return false;
      if (busyRequestId !== requestId || busyTargetKey !== key) return false;
      set({ error: null });
      const chat = useChatStore.getState();
      if (chat.activeSessionId === target.sessionId) {
        chat.setSessionGoal(trimmed);
      }
      requestRunRefresh();
      return true;
    } catch (error) {
      if (
        isTargetScopeCurrent(target, epoch) &&
        busyRequestId === requestId &&
        busyTargetKey === key &&
        isTargetDisplayed(target)
      ) {
        set({ error: actionErrorMessage(error) });
      }
      return false;
    } finally {
      inFlightKeys.delete(key);
      if (busyRequestId === requestId && busyTargetKey === key) {
        busyRequestId = null;
        busyTargetKey = null;
        if (isTargetScopeCurrent(target, epoch) && get().busy === 'edit') {
          set({ busy: null });
        }
      }
    }
  },

  openDetails: (target, editCriteria = false) => {
    if (!target || !target.profileId || !target.sessionId || !target.id) return;
    // Out-of-scope focus must not leak into another Profile/session panel.
    if (
      currentProfileId() !== target.profileId ||
      currentSessionId() !== target.sessionId
    ) {
      return;
    }
    const request: GoalRunFocusRequest = {
      profileId: target.profileId,
      sessionId: target.sessionId,
      id: target.id,
      editCriteria: Boolean(editCriteria),
      nonce: ++focusNonce,
    };
    if (focusListeners.size > 0) {
      pendingFocusRequest = null;
      focusListeners.forEach((listener) => {
        try {
          listener(request);
        } catch {
          // One broken consumer must not block the others.
        }
      });
    } else {
      // RunPanel may still be mounting; deliver once on subscription.
      pendingFocusRequest = request;
    }
  },

  refresh: () => {
    // Deliberately not a fetch: RunPanel owns the single list GET loop.
    requestRunRefresh();
  },

  dismissError: () => set({ error: null }),
}));

/**
 * Bind the store to RunPanel's active Profile + session.
 *
 * Every call bumps the publication epoch and clears shared goal/plan/busy/
 * error, so even re-binding the same ids after a batched switch discards
 * pre-switch publications. RunPanel must re-bind whenever either id changes.
 */
export function setGoalRunScope(scope: GoalRunScope): GoalRunScopeToken {
  scopeEpoch += 1;
  const normalized: GoalRunScope = {
    profileId: scope.profileId || DEFAULT_PROFILE_ID,
    sessionId: scope.sessionId,
  };
  registeredScope = normalized;
  busyTargetKey = null;
  busyRequestId = null;
  useGoalRunStore.setState({
    goal: null,
    plan: null,
    busy: null,
    error: null,
  });
  return { ...normalized, epoch: scopeEpoch };
}

/**
 * Synchronously drop the current scope and every scoped shared value. RunPanel
 * calls this from store subscriptions so a Profile change cannot leave the old
 * Profile's goal/error/busy visible for even one frame.
 */
export function invalidateGoalRunScope(): void {
  scopeEpoch += 1;
  registeredScope = null;
  busyTargetKey = null;
  busyRequestId = null;
  useGoalRunStore.setState({
    goal: null,
    plan: null,
    busy: null,
    error: null,
  });
}

/** Release a scope on unmount without disturbing a newer scope. */
export function releaseGoalRunScope(token: GoalRunScopeToken | null): void {
  if (!isScopeTokenCurrent(token)) return;
  scopeEpoch += 1;
  registeredScope = null;
  busyTargetKey = null;
  busyRequestId = null;
  useGoalRunStore.setState({
    goal: null,
    plan: null,
    busy: null,
    error: null,
  });
}

function isPublishableSummary(
  summary: GoalRunSummary | null,
  token: GoalRunScopeToken
): boolean {
  return (
    !summary ||
    (summary.profileId === token.profileId &&
      summary.sessionId === token.sessionId)
  );
}

/**
 * Publish the selected Goal and standalone Plan snapshots from RunPanel's one
 * scoped list, together, under the same scope token/epoch. A token from an
 * older scope epoch is ignored; every summary must belong to the token's
 * Profile + session.
 *
 * Goal and Plan are compared independently: an unchanged Goal never suppresses
 * a changed Plan (and vice versa).
 */
export function publishGoalRuns(
  token: GoalRunScopeToken | null,
  goal: GoalRunSummary | null,
  plan: GoalRunSummary | null
): void {
  if (!isScopeTokenCurrent(token)) return;
  if (
    currentProfileId() !== token!.profileId ||
    currentSessionId() !== token!.sessionId
  ) {
    return;
  }
  if (!isPublishableSummary(goal, token!) || !isPublishableSummary(plan, token!)) {
    return;
  }
  const state = useGoalRunStore.getState();
  const ACTIVE_LIVE = new Set(['draft', 'planning', 'running', 'verifying']);
  const mergedGoal: GoalRunSummary | null =
    goal &&
    state.goal &&
    state.goal.id === goal.id &&
    state.goal.profileId === goal.profileId &&
    state.goal.sessionId === goal.sessionId
      ? {
          ...goal,
          liveActivity: ACTIVE_LIVE.has(goal.status)
            ? goal.liveActivity ?? state.goal.liveActivity
            : undefined,
          subagentRunningCount:
            goal.subagentTotalCount !== undefined
              ? goal.subagentRunningCount
              : state.goal.subagentRunningCount,
          subagentFinishedCount:
            goal.subagentTotalCount !== undefined
              ? goal.subagentFinishedCount
              : state.goal.subagentFinishedCount,
          subagentTotalCount:
            goal.subagentTotalCount !== undefined
              ? goal.subagentTotalCount
              : state.goal.subagentTotalCount,
        }
      : goal;
  const goalChanged = !sameGoalSummary(state.goal, mergedGoal);
  const planChanged = !sameGoalSummary(state.plan, plan);
  if (!goalChanged && !planChanged) return;
  // Busy is displayed for one target only. If publication moved away from the
  // acting Goal/Plan, stop showing its spinner; the action's finally block
  // knows it no longer owns `busy`.
  const nextTargetKeys = new Set<string>();
  if (mergedGoal) nextTargetKeys.add(targetKeyFor(mergedGoal));
  if (plan) nextTargetKeys.add(targetKeyFor(plan));
  const clearBusy =
    busyTargetKey !== null && !nextTargetKeys.has(busyTargetKey);
  if (clearBusy) busyTargetKey = null;
  const patch: Partial<Pick<GoalRunStore, 'goal' | 'plan' | 'busy'>> = {};
  if (goalChanged) patch.goal = mergedGoal;
  if (planChanged) patch.plan = plan;
  if (clearBusy) patch.busy = null;
  useGoalRunStore.setState(patch);
}

/**
 * Apply a real-time SSE Goal event onto the currently scoped GoalRunSummary so
 * GoalStatusStrip updates immediately on status/tool/step/subagent transitions
 * instead of waiting for the fallback poll.
 */
export function patchGoalRunLiveState(
  target: GoalRunTarget,
  patch: Partial<
    Pick<
      GoalRunSummary,
      | 'status'
      | 'statusLabel'
      | 'title'
      | 'completedSteps'
      | 'totalSteps'
      | 'reason'
      | 'stopReasonCode'
      | 'goalVersion'
      | 'liveActivity'
      | 'subagentRunningCount'
      | 'subagentFinishedCount'
      | 'subagentTotalCount'
      | 'canPause'
      | 'canResume'
      | 'canCancel'
    >
  >
): void {
  if (!target?.id || !target?.profileId || !target?.sessionId) return;
  if (
    currentProfileId() !== target.profileId ||
    currentSessionId() !== target.sessionId
  ) {
    return;
  }
  const scope = registeredScope;
  if (
    !scope ||
    scope.profileId !== target.profileId ||
    scope.sessionId !== target.sessionId
  ) {
    return;
  }
  const current = useGoalRunStore.getState().goal;
  if (!current) {
    if (!patch.status) return;
    const status = patch.status;
    useGoalRunStore.setState({
      goal: {
        id: target.id,
        profileId: target.profileId,
        sessionId: target.sessionId,
        status,
        statusLabel: patch.statusLabel || GOAL_STATUS_LABELS[status] || status,
        title: patch.title || '当前目标',
        completedSteps: patch.completedSteps ?? 0,
        totalSteps: patch.totalSteps ?? 0,
        startedAt: new Date().toISOString(),
        reason: patch.reason,
        stopReasonCode: patch.stopReasonCode,
        goalVersion: patch.goalVersion,
        liveActivity: patch.liveActivity,
        subagentRunningCount: patch.subagentRunningCount,
        subagentFinishedCount: patch.subagentFinishedCount,
        subagentTotalCount: patch.subagentTotalCount,
        canPause:
          patch.canPause ??
          ['planning', 'running', 'verifying'].includes(status),
        canResume:
          patch.canResume ??
          ['paused', 'blocked', 'failed', 'pending_approval'].includes(status),
        canCancel:
          patch.canCancel ??
          !['completed', 'cancelled'].includes(status),
      },
    });
    return;
  }
  if (!summaryMatchesTarget(current, target)) return;
  if (
    typeof patch.goalVersion === 'number' &&
    typeof current.goalVersion === 'number' &&
    patch.goalVersion < current.goalVersion
  ) {
    return;
  }
  const nextStatus = patch.status ?? current.status;
  const next: GoalRunSummary = {
    ...current,
    ...patch,
    status: nextStatus,
    statusLabel:
      patch.statusLabel ||
      (patch.status ? GOAL_STATUS_LABELS[nextStatus] || nextStatus : current.statusLabel),
    canPause:
      patch.canPause !== undefined
        ? patch.canPause
        : patch.status !== undefined
          ? ['planning', 'running', 'verifying'].includes(nextStatus)
          : current.canPause,
    canResume:
      patch.canResume !== undefined
        ? patch.canResume
        : patch.status !== undefined
          ? ['paused', 'blocked', 'failed', 'pending_approval'].includes(nextStatus)
          : current.canResume,
    canCancel:
      patch.canCancel !== undefined
        ? patch.canCancel
        : patch.status !== undefined
          ? !['completed', 'cancelled'].includes(nextStatus)
          : current.canCancel,
  };
  if (!sameGoalSummary(current, next)) {
    useGoalRunStore.setState({ goal: next });
  }
}

/**
 * RunPanel registers its immediate list refresh here. The store never fetches
 * itself; `refresh()` and successful `act()` calls use this hook.
 */
export function registerGoalRunRefreshHandler(
  handler: GoalRunRefreshHandler
): () => void {
  refreshHandler = handler;
  return () => {
    if (refreshHandler === handler) refreshHandler = null;
  };
}

/**
 * Subscribe to open-details requests. A request recorded before RunPanel
 * subscribed is delivered once on subscription; nonce makes duplicates
 * harmless.
 */
export function subscribeGoalRunFocus(
  listener: (request: GoalRunFocusRequest) => void
): () => void {
  focusListeners.add(listener);
  if (pendingFocusRequest) {
    const request = pendingFocusRequest;
    pendingFocusRequest = null;
    try {
      listener(request);
    } catch {
      // Ignore a consumer that throws while handling a one-shot request.
    }
  }
  return () => {
    focusListeners.delete(listener);
  };
}
