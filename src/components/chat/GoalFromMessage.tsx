import React, { useEffect, useId, useRef, useState } from 'react';
import type { Message } from '../../types';
import { DEFAULT_PROFILE_ID } from '../../lib/profiles';
import { cortexEngine } from '../../lib/cortexEngine';
import { useChatStore } from '../../store/useChatStore';
import { useProfileStore } from '../../store/useProfileStore';
import {
  useGoalRunStore,
  type GoalRunSummary,
  type GoalRunTarget,
} from '../../store/useGoalRunStore';
import { WorkingDots } from './TurnStepsCard';

/**
 * A goal is still owned by the user while any of these statuses is published:
 * it is either waiting on approval/execution/verification or explicitly held.
 * `awaiting_review` is terminal for some server paths but still needs the user
 * to inspect/review the goal, so creation must not be offered next to it.
 */
export const ACTIVE_GOAL_STATUSES: ReadonlySet<string> = new Set([
  'planning',
  'pending_approval',
  'running',
  'verifying',
  'paused',
  'blocked',
  'awaiting_review',
]);

/**
 * Mirrors the composer's explicit goal command interpretation: Chinese `/目标`
 * also accepts the legacy no-space form (`/目标任务`), while English `/goal`
 * requires a whitespace/end boundary so skills like `/goals` stay ordinary text.
 */
const EXPLICIT_GOAL_MESSAGE_RE = /^\/(?:目标\s*|goal(?:\s|$))/i;

function stripGoalCommandPrefix(text: string): string {
  return text.replace(/^\/(?:目标|goal)\s*/i, '').trim();
}

/**
 * Only explicit goal-setting messages (`/目标 ...` or `/goal ...`) expose
 * per-message goal actions; ordinary chat bubbles stay uncluttered.
 */
export function isGoalSourceMessage(message: Message): boolean {
  if (message.role !== 'user') return false;
  if (typeof message.id !== 'string' || !message.id) return false;
  const content = typeof message.content === 'string' ? message.content.trim() : '';
  if (!content) return false;
  return EXPLICIT_GOAL_MESSAGE_RE.test(content);
}

function goalTarget(goal: GoalRunSummary): GoalRunTarget {
  return { profileId: goal.profileId, sessionId: goal.sessionId, id: goal.id };
}

function scopedGoalOf(
  goal: GoalRunSummary | null,
  profileId: string,
  sessionId: string
): GoalRunSummary | null {
  if (!goal) return null;
  if (goal.profileId !== profileId || goal.sessionId !== sessionId) return null;
  return goal;
}

function isActiveGoal(goal: GoalRunSummary | null): boolean {
  return Boolean(goal && ACTIVE_GOAL_STATUSES.has(goal.status));
}

const messageActionClass =
  'inline-flex items-center gap-0.5 transition-colors cursor-pointer ios-spring-press-subtle hover:text-slate-700';

const secondaryButtonClass =
  'inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-800 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer';

/**
 * Action-row entry for one user message. The scoped publication decides whether
 * this message may create a goal or only view/supplement the existing one:
 * - Core-active goal in this profile+session: view + supplement, never create.
 * - Goal created from this same message (even terminal/visible): view only, so
 *   repeated clicks cannot create a second run.
 * - Otherwise: the compact "设为目标" entry.
 *
 * These buttons only read state. Opening the inline form performs no request.
 */
export const GoalMessageActions: React.FC<{
  message: Message;
  sessionId: string | null;
  onOpen: () => void;
}> = ({ message, sessionId, onOpen }) => {
  const goal = useGoalRunStore((store) => store.goal);
  const openDetails = useGoalRunStore((store) => store.openDetails);
  const profileId =
    useProfileStore((store) => store.currentProfileId) || DEFAULT_PROFILE_ID;

  if (!sessionId) return null;
  const scoped = scopedGoalOf(goal, profileId, sessionId);
  const isExplicitGoalMsg = isGoalSourceMessage(message);
  const isBoundGoalMsg = Boolean(scoped && scoped.sourceMessageId === message.id);

  // Ordinary chat messages never display goal action buttons.
  if (!isExplicitGoalMsg && !isBoundGoalMsg) return null;

  // Conversational Goal mode uses the single status bar above the composer and
  // normal chat messages — never expose management drawer or criteria-editor
  // buttons below user bubbles once a goal is active or bound to this message.
  if (scoped && (isActiveGoal(scoped) || scoped.sourceMessageId === message.id)) {
    return null;
  }

  return (
    <button
      type="button"
      onClick={onOpen}
      className={messageActionClass}
      title="设为目标"
      aria-label="设为目标"
    >
      <span aria-hidden="true" className="material-symbols-outlined text-[15px]">
        flag
      </span>
      <span className="text-[10px]">设为目标</span>
    </button>
  );
};

interface GoalFromMessageProps {
  message: Message;
  /** Session that owns the message when the inline form is opened. */
  sessionId: string;
  /**
   * ChatContainer's profile+session epoch. It advances on every context
   * switch, so A→B→A cannot look "current" again to a stale response.
   */
  epochRef: { readonly current: number };
  onClose: () => void;
}

interface MessageGoalScope {
  profileId: string;
  sessionId: string;
  epoch: number;
}

function isScopeCurrent(
  scope: MessageGoalScope,
  epochRef: { readonly current: number }
): boolean {
  return (
    epochRef.current === scope.epoch &&
    (useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID) ===
      scope.profileId &&
    (useChatStore.getState().activeSessionId || '') === scope.sessionId
  );
}

/**
 * Inline goal confirmation rendered directly below the source message's action
 * row. The original text is the editable prompt; deliverable and one manual
 * acceptance criterion are separate required fields. No mutation or run GET
 * happens until the user confirms.
 */
export const GoalFromMessage: React.FC<GoalFromMessageProps> = ({
  message,
  sessionId,
  epochRef,
  onClose,
}) => {
  const goal = useGoalRunStore((store) => store.goal);
  const openDetails = useGoalRunStore((store) => store.openDetails);
  const [prompt, setPrompt] = useState(
    () => stripGoalCommandPrefix(message.content) || message.content
  );
  const [expectedOutcome, setExpectedOutcome] = useState('');
  const [criterion, setCriterion] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);
  const promptRef = useRef<HTMLTextAreaElement>(null);

  // Capture the owning profile+session+epoch once, at open time. The form can
  // never publish an error or a goal into a scope the user has left.
  const scopeRef = useRef<MessageGoalScope | null>(null);
  if (!scopeRef.current) {
    scopeRef.current = {
      profileId:
        useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID,
      sessionId,
      epoch: epochRef.current,
    };
  }
  const scope = scopeRef.current;

  const promptId = useId();
  const outcomeId = useId();
  const criterionId = useId();
  const helperId = useId();
  const errorId = useId();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const field = promptRef.current;
    if (!field) return;
    field.focus();
    const end = field.value.length;
    try {
      field.setSelectionRange(end, end);
    } catch {
      // Synthetic/test DOMs may not implement selection APIs.
    }
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      // A confirmation already in flight owns the lifecycle; Escape must not
      // close the form out from under a pending response.
      if (submittingRef.current) return;
      onClose();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  const trimmedPrompt = prompt.trim();
  const trimmedOutcome = expectedOutcome.trim();
  const trimmedCriterion = criterion.trim();
  const isValid = Boolean(
    trimmedPrompt && trimmedOutcome && trimmedCriterion
  );

  const scoped = scopedGoalOf(goal, scope.profileId, scope.sessionId);
  const sameSourceGoal =
    scoped && scoped.sourceMessageId === message.id ? scoped : null;
  const activeGoal = scoped && isActiveGoal(scoped) ? scoped : null;

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submittingRef.current) return;
    // Confirm-time scope check: a switch that happened after opening must not
    // send a request that would create a run in another profile/session.
    if (!isScopeCurrent(scope, epochRef)) {
      setError('当前会话已切换，请回到原会话后重试。');
      return;
    }
    if (!isValid) {
      setError('请填写目标内容、交付物和可验证的验收条件。');
      return;
    }
    // Perform-time duplicate guard: the store may have learned about a run
    // created from this message after the form opened.
    const latestStoreGoal = useGoalRunStore.getState().goal;
    const latestScoped = scopedGoalOf(
      latestStoreGoal,
      scope.profileId,
      scope.sessionId
    );
    if (latestScoped?.sourceMessageId === message.id) {
      setError('该消息已创建目标，不能重复创建。');
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const result: any = await cortexEngine.startRun(
        'goal',
        trimmedPrompt,
        scope.sessionId,
        {
          sourceMessageId: message.id,
          expectedOutcome: trimmedOutcome,
          successCriteria: [{ description: trimmedCriterion, type: 'manual' }],
        }
      );
      // Stale responses are dropped whole: no legacy goal, no refresh, no
      // error, and no close/reset in the profile+session that is now active.
      if (!isScopeCurrent(scope, epochRef)) return;
      if (result?.conflict) {
        useGoalRunStore.getState().refresh();
        if (mountedRef.current) {
          setError(result.error || '该会话已有进行中的目标，请先完成或终止它。');
        }
        return;
      }
      // Success: mirror the composer's legacy goal context only while the
      // captured session is still active, then ask the shared store for the
      // authoritative snapshot. No synthetic chat message is appended.
      const chat = useChatStore.getState();
      if (chat.activeSessionId === scope.sessionId) {
        chat.setSessionGoal(trimmedPrompt);
      }
      useGoalRunStore.getState().refresh();
      if (mountedRef.current) onClose();
    } catch (requestError: any) {
      if (!isScopeCurrent(scope, epochRef)) return;
      // Core answers a duplicate active goal with 409. Refresh so the existing
      // goal is published, while the draft stays editable for a retry.
      useGoalRunStore.getState().refresh();
      if (mountedRef.current) {
        setError(requestError?.message || '创建目标失败，请重试。');
      }
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) setSubmitting(false);
    }
  };

  if (sameSourceGoal) {
    return (
      <div
        role="status"
        className="w-[22rem] max-w-full self-end rounded-xl border border-blue-200 bg-blue-50/70 px-3 py-2 text-xs text-slate-700 shadow-xs"
      >
        <div className="flex items-start gap-1.5">
          <span
            aria-hidden="true"
            className="material-symbols-outlined text-[16px] text-blue-500"
          >
            info
          </span>
          <span className="flex-1">该消息已创建目标，不能重复创建。</span>
        </div>
        <div className="mt-2 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={() => openDetails(goalTarget(sameSourceGoal))}
            className={secondaryButtonClass}
          >
            查看当前目标
          </button>
          <button type="button" onClick={onClose} className={secondaryButtonClass}>
            关闭
          </button>
        </div>
      </div>
    );
  }

  return (
    <form
      onSubmit={handleSubmit}
      noValidate
      aria-label="将消息设为目标"
      aria-describedby={error ? errorId : helperId}
      className="w-[22rem] max-w-full self-end rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-left shadow-sm"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-700">
          <span
            aria-hidden="true"
            className="material-symbols-outlined text-[16px] text-blue-500"
          >
            flag
          </span>
          <span>设为目标</span>
        </div>
        <button
          type="button"
          onClick={onClose}
          disabled={submitting}
          aria-label="关闭设为目标"
          className="rounded p-0.5 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-600 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
        >
          <span aria-hidden="true" className="material-symbols-outlined text-[15px]">
            close
          </span>
        </button>
      </div>

      {activeGoal && (
        <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50/80 px-2 py-1.5 text-[11px] text-amber-800">
          <div className="flex items-start gap-1.5">
            <span
              aria-hidden="true"
              className="material-symbols-outlined text-[14px] text-amber-500"
            >
              info
            </span>
            <span className="flex-1">该会话已有进行中的目标。</span>
          </div>
          <div className="mt-1 flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => openDetails(goalTarget(activeGoal))}
              className={secondaryButtonClass}
            >
              查看当前目标
            </button>
            <button
              type="button"
              onClick={() => openDetails(goalTarget(activeGoal), true)}
              className={secondaryButtonClass}
            >
              补充验收条件
            </button>
          </div>
        </div>
      )}

      <label
        htmlFor={promptId}
        className="mt-2 block text-[11px] font-medium text-slate-600"
      >
        目标内容
        <span aria-hidden="true" className="ml-0.5 text-rose-500">
          *
        </span>
      </label>
      <textarea
        id={promptId}
        ref={promptRef}
        value={prompt}
        onChange={(event) => setPrompt(event.target.value)}
        required
        aria-required="true"
        rows={3}
        maxLength={4000}
        className="mt-1 w-full min-w-0 resize-y rounded-lg border border-slate-200 bg-slate-50/60 px-2 py-1.5 text-xs leading-relaxed text-slate-800 outline-none focus:border-blue-300 focus:bg-white focus:ring-2 focus:ring-blue-500/20"
      />

      <label
        htmlFor={outcomeId}
        className="mt-2 block text-[11px] font-medium text-slate-600"
      >
        交付物
        <span aria-hidden="true" className="ml-0.5 text-rose-500">
          *
        </span>
      </label>
      <input
        id={outcomeId}
        type="text"
        value={expectedOutcome}
        onChange={(event) => setExpectedOutcome(event.target.value)}
        required
        aria-required="true"
        maxLength={2000}
        placeholder="例如：out/report.md 与测试结果"
        className="mt-1 w-full min-w-0 rounded-lg border border-slate-200 bg-slate-50/60 px-2 py-1.5 text-xs text-slate-800 outline-none placeholder:text-slate-400 focus:border-blue-300 focus:bg-white focus:ring-2 focus:ring-blue-500/20"
      />

      <label
        htmlFor={criterionId}
        className="mt-2 block text-[11px] font-medium text-slate-600"
      >
        可验证的验收条件
        <span aria-hidden="true" className="ml-0.5 text-rose-500">
          *
        </span>
      </label>
      <textarea
        id={criterionId}
        value={criterion}
        onChange={(event) => setCriterion(event.target.value)}
        required
        aria-required="true"
        rows={2}
        maxLength={500}
        placeholder="例如：运行 npm test 全部通过"
        className="mt-1 w-full min-w-0 resize-y rounded-lg border border-slate-200 bg-slate-50/60 px-2 py-1.5 text-xs leading-relaxed text-slate-800 outline-none placeholder:text-slate-400 focus:border-blue-300 focus:bg-white focus:ring-2 focus:ring-blue-500/20"
      />
      <p id={helperId} className="mt-1 text-[10px] text-slate-400">
        提交后仅生成一条人工验收条件，不会自动生成命令。
      </p>

      {error && (
        <p
          id={errorId}
          role="alert"
          className="mt-1.5 flex items-start gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2 py-1 text-[11px] text-rose-700"
        >
          <span
            aria-hidden="true"
            className="material-symbols-outlined text-[14px] shrink-0"
          >
            error
          </span>
          <span className="flex-1 break-words">{error}</span>
        </p>
      )}

      <div className="mt-2 flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={onClose}
          disabled={submitting}
          className={secondaryButtonClass}
        >
          取消
        </button>
        <button
          type="submit"
          disabled={!isValid || submitting}
          className="inline-flex items-center gap-1 rounded-lg bg-blue-600 px-2.5 py-1 text-[11px] font-medium text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
        >
          {submitting && <WorkingDots size="sm" className="text-white" />}
          {submitting ? '正在创建…' : '确认设为目标'}
        </button>
      </div>
    </form>
  );
};

export default GoalFromMessage;
