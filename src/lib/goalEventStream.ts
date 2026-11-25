import { coreFetch } from './coreAuth';
import type {
  GoalDelegationRecord,
  GoalSubagentRecord,
  Message,
  ToolCall,
  TurnStepItem,
  TurnStepStatus,
} from '../types';
import { addTextRange, addToolMarker } from './messageActivity';
import { DEFAULT_PROFILE_ID, withProfileParam } from './profiles';
import { useChatStore } from '../store/useChatStore';
import { useProfileStore } from '../store/useProfileStore';
import {
  GOAL_STATUS_LABELS,
  patchGoalRunLiveState,
  useGoalRunStore,
} from '../store/useGoalRunStore';

const BRIDGE = 'http://127.0.0.1:8765';

const ACTIVE_GOAL_STATUSES = new Set(['draft', 'planning', 'running', 'verifying']);

export interface RunStreamStep {
  id?: string;
  title: string;
  status: string;
}

export interface RunStreamEvent {
  seq: number;
  id: string;
  ts: number;
  runId: string;
  profileId: string;
  sessionId: string;
  goalVersion?: number;
  planVersion?: number;
  round?: number;
  attempt?: number;
  taskId?: string | null;
  taskTitle?: string | null;
  phase?: string;
  type: string;
  status?: string;
  title?: string;
  summary?: string;
  reason?: string;
  stopReasonCode?: string;
  minimalNext?: string;
  text?: string;
  nonStreamingFallback?: boolean;
  durationMs?: number;
  toolId?: string;
  toolName?: string;
  command?: string;
  args?: Record<string, any>;
  output?: string;
  replace?: boolean;
  exitCode?: number;
  error?: string | null;
  steps?: RunStreamStep[];
  totalSteps?: number;
  completedSteps?: number;
  subagentId?: string;
  role?: string;
  task?: string;
  note?: string;
  counts?: {
    running?: number;
    finished?: number;
    total?: number;
  };
  items?: GoalSubagentRecord[];
  handoffId?: string;
  fromProfileId?: string;
  toProfileId?: string;
  verification?: {
    status: string;
    checks?: Array<{
      id?: string;
      description: string;
      status: string;
      actual?: string;
    }>;
  };
}

/** Per (profileId, sessionId) sequence cursor so reconnect replays cleanly without duplication. */
const scopeLastSeq = new Map<string, number>();
/** Bounded set of applied event IDs so duplicate deliveries are strictly idempotent. */
const seenEventIds = new Set<string>();
const seenEventOrder: string[] = [];
const MAX_SEEN_IDS = 4000;
/** Highest known goalVersion per runId so stale events after goal edits are discarded. */
const runGoalVersions = new Map<string, number>();
/** Track whether a goal-run message has received real-time SSE content/tools. */
const liveStreamedRunIds = new Set<string>();
/** Track whether a task header was already appended for (runId, taskId, attempt). */
const emittedStepHeaders = new Set<string>();

function rememberSeen(eventId: string): boolean {
  if (seenEventIds.has(eventId)) return false;
  seenEventIds.add(eventId);
  seenEventOrder.push(eventId);
  if (seenEventOrder.length > MAX_SEEN_IDS) {
    const oldest = seenEventOrder.shift();
    if (oldest) seenEventIds.delete(oldest);
  }
  return true;
}

export function hasLiveGoalStreamData(runId: string): boolean {
  return liveStreamedRunIds.has(runId);
}

export function clearGoalStreamTracking(runId: string): void {
  liveStreamedRunIds.delete(runId);
  runGoalVersions.delete(runId);
}

function mapStepStatus(status: string): TurnStepStatus {
  switch (status) {
    case 'completed':
      return 'done';
    case 'running':
      return 'in_progress';
    case 'failed':
      return 'failed';
    case 'cancelled':
      return 'skipped';
    default:
      return 'pending';
  }
}

function toTurnSteps(steps?: RunStreamStep[]): TurnStepItem[] | undefined {
  if (!Array.isArray(steps) || steps.length === 0) return undefined;
  return steps.map((step) => ({
    title: step.title,
    status: mapStepStatus(step.status),
  }));
}

function formatNowTime(ts?: number): string {
  const date = ts ? new Date(ts) : new Date();
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function ensureGoalMessage(
  sessionId: string,
  runId: string,
  ts?: number,
  initial?: Partial<Message>
): string {
  const messageId = `goal-run-${runId}`;
  const chat = useChatStore.getState();
  const session = chat.sessions.find((s) => s.id === sessionId);
  if (!session) return messageId;
  const existing = session.messages.find((m) => m.id === messageId);
  if (!existing) {
    // Only addMessage when this session is active, otherwise update via appendMessagesToSession.
    const msg: Message = {
      id: messageId,
      role: 'assistant',
      content: '',
      timestamp: formatNowTime(ts),
      goalRunId: runId,
      ...initial,
    };
    if (chat.activeSessionId === sessionId) {
      chat.addMessage(msg);
    } else {
      chat.appendMessagesToSession(sessionId, [msg]);
    }
  }
  return messageId;
}

function appendMessageText(message: Message, chunk: string): Message {
  if (!chunk) return message;
  const start = message.content.length;
  const content = message.content + chunk;
  const activity = addTextRange(message.activity, 'text', start, content.length);
  return { ...message, content, activity };
}

function appendMessageThinking(message: Message, chunk: string): Message {
  if (!chunk) return message;
  const prevThinking = message.thinking || {
    content: '',
    isExpanded: false,
    isFinished: false,
  };
  const start = prevThinking.content.length;
  const nextThinkingContent = prevThinking.content + chunk;
  const activity = addTextRange(
    message.activity,
    'thinking',
    start,
    nextThinkingContent.length
  );
  return {
    ...message,
    thinking: {
      ...prevThinking,
      content: nextThinkingContent,
      isFinished: false,
    },
    activity,
  };
}

function summarizeSubagentCounts(items: GoalSubagentRecord[]) {
  let running = 0;
  let finished = 0;
  for (const item of items) {
    if (item.status === 'running' || item.status === 'queued') running += 1;
    else finished += 1;
  }
  return { running, finished, total: items.length };
}

/**
 * Pure event application entry point (exported for deterministic tests as well
 * as live SSE delivery). Enforces profile/session scope, monotonic goalVersion
 * guards, and event-id deduplication.
 */
export function applyGoalRunEvent(
  event: RunStreamEvent,
  expectedScope: { profileId: string; sessionId: string }
): boolean {
  if (!event || typeof event !== 'object' || !event.runId) return false;
  const eventProfileId = event.profileId || DEFAULT_PROFILE_ID;
  const eventSessionId = event.sessionId || '';
  if (
    eventProfileId !== expectedScope.profileId ||
    eventSessionId !== expectedScope.sessionId
  ) {
    return false;
  }
  const activeProfile =
    useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID;
  if (activeProfile !== expectedScope.profileId) return false;

  const eventId = event.id || `${event.runId}:${event.seq}`;
  if (!rememberSeen(eventId)) return false;

  const prevGoalVer = runGoalVersions.get(event.runId) || 0;
  if (typeof event.goalVersion === 'number') {
    if (event.goalVersion < prevGoalVer) {
      // Stale event from an older goal version after edit: discard cleanly.
      return false;
    }
    if (event.goalVersion > prevGoalVer) {
      runGoalVersions.set(event.runId, event.goalVersion);
    }
  }

  const chat = useChatStore.getState();
  const targetSession = chat.sessions.find((s) => s.id === eventSessionId);
  if (!targetSession) return false;

  const messageId = ensureGoalMessage(eventSessionId, event.runId, event.ts, {
    goalRunId: event.runId,
    goalPhaseStatus: event.status || (event.phase === 'planning' ? 'planning' : 'running'),
  });
  const target = {
    profileId: eventProfileId,
    sessionId: eventSessionId,
    id: event.runId,
  };

  const update = (fn: (m: Message) => Message) =>
    useChatStore.getState().updateMessageInSession(eventSessionId, messageId, (prev) => ({
      ...fn(prev),
      goalRunId: event.runId,
    }));

  const turnSteps = toTurnSteps(event.steps);
  const completedSteps =
    typeof event.completedSteps === 'number'
      ? event.completedSteps
      : event.steps
        ? event.steps.filter((s) => s.status === 'completed').length
        : undefined;
  const totalSteps =
    typeof event.totalSteps === 'number'
      ? event.totalSteps
      : event.steps
        ? event.steps.length
        : undefined;

  switch (event.type) {
    case 'run_status': {
      const status = String(event.status || '');
      if (!status) break;
      const isActive = ACTIVE_GOAL_STATUSES.has(status);
      const liveActivity = isActive
        ? event.summary || GOAL_STATUS_LABELS[status] || status
        : undefined;
      patchGoalRunLiveState(target, {
        status,
        statusLabel:
          status === 'blocked' && event.stopReasonCode === 'clarification_needed'
            ? '等待回复'
            : GOAL_STATUS_LABELS[status] || status,
        ...(event.title ? { title: event.title } : {}),
        ...(completedSteps !== undefined ? { completedSteps } : {}),
        ...(totalSteps !== undefined ? { totalSteps } : {}),
        ...(event.reason !== undefined ? { reason: event.reason || undefined } : {}),
        ...(event.stopReasonCode !== undefined
          ? { stopReasonCode: event.stopReasonCode || undefined }
          : {}),
        ...(typeof event.goalVersion === 'number' ? { goalVersion: event.goalVersion } : {}),
        liveActivity,
      });

      update((prev) => {
        let next: Message = {
          ...prev,
          goalPhaseStatus: status,
          goalLiveActivity: liveActivity,
          ...(turnSteps ? { steps: turnSteps } : {}),
          ...(event.summary ? { stepFocus: event.summary } : {}),
        };
        if (!isActive) {
          // Settle any still-running thinking or tool rows when paused/blocked/cancelled/finished.
          if (next.thinking && !next.thinking.isFinished) {
            next = { ...next, thinking: { ...next.thinking, isFinished: true } };
          }
          if (next.toolCalls?.some((t) => t.status === 'running')) {
            const settleTag =
              status === 'cancelled'
                ? '[已取消]'
                : status === 'paused'
                  ? '[已暂停]'
                  : '[已中断]';
            next = {
              ...next,
              toolCalls: next.toolCalls.map((t) =>
                t.status === 'running'
                  ? {
                      ...t,
                      status: 'failed' as const,
                      output: `${t.output || ''}${t.output ? '\n' : ''}${settleTag}`,
                    }
                  : t
              ),
            };
          }
          // Append concise blocker/pause/cancel notice only if not already present.
          if (
            (status === 'blocked' || status === 'failed' || status === 'paused' || status === 'cancelled') &&
            event.reason &&
            !next.content.includes(event.reason.slice(0, 60))
          ) {
            const label =
              status === 'paused'
                ? '目标已暂停'
                : status === 'cancelled'
                  ? '目标已取消'
                  : status === 'blocked' && event.stopReasonCode === 'clarification_needed'
                    ? '需要你的确认'
                    : '执行受阻';
            const suffix = `${next.content.trim() ? '\n\n---\n' : ''}**${label}**：${event.reason}${
              event.minimalNext ? `\n\n**下一步**：${event.minimalNext}` : ''
            }`;
            next = appendMessageText(next, suffix);
            liveStreamedRunIds.add(event.runId);
          }
        }
        return next;
      });
      break;
    }

    case 'phase_summary': {
      const summary = String(event.summary || '').trim();
      if (!summary) break;
      patchGoalRunLiveState(target, {
        liveActivity: summary,
        ...(completedSteps !== undefined ? { completedSteps } : {}),
        ...(totalSteps !== undefined ? { totalSteps } : {}),
      });
      update((prev) => ({
        ...prev,
        stepFocus: summary,
        goalLiveActivity: summary,
        ...(turnSteps ? { steps: turnSteps } : {}),
      }));
      break;
    }

    case 'task_start': {
      const taskTitle = String(event.taskTitle || '执行步骤').trim();
      const round = Number(event.round || 1);
      const total = totalSteps || 0;
      const caption = total > 0 ? `第 ${round}/${total} 步：${taskTitle}` : `正在推进：${taskTitle}`;
      patchGoalRunLiveState(target, {
        status: 'running',
        liveActivity: caption,
        ...(completedSteps !== undefined ? { completedSteps } : {}),
        ...(totalSteps !== undefined ? { totalSteps } : {}),
      });
      const stepHeaderKey = `${event.runId}:${event.taskId || round}:${event.attempt || 1}`;
      const isNewHeader = !emittedStepHeaders.has(stepHeaderKey);
      if (isNewHeader) emittedStepHeaders.add(stepHeaderKey);
      update((prev) => {
        let next: Message = {
          ...prev,
          goalPhaseStatus: 'running',
          goalLiveActivity: caption,
          stepFocus: caption,
          ...(turnSteps ? { steps: turnSteps } : {}),
        };
        if (isNewHeader && prev.content.trim().length > 0) {
          // Concise stage marker between rounds (never a repetitive wall of text).
          next = appendMessageText(
            next,
            `\n\n---\n**${caption}**\n\n`
          );
          liveStreamedRunIds.add(event.runId);
        }
        return next;
      });
      break;
    }

    case 'task_finish': {
      const taskTitle = String(event.taskTitle || '步骤').trim();
      const summary =
        event.status === 'failed'
          ? `步骤失败：${taskTitle}`
          : event.status === 'retry'
            ? `步骤将重试：${taskTitle}`
            : `已完成：${taskTitle}`;
      patchGoalRunLiveState(target, {
        liveActivity: summary,
        ...(completedSteps !== undefined ? { completedSteps } : {}),
        ...(totalSteps !== undefined ? { totalSteps } : {}),
      });
      update((prev) => {
        let next: Message = {
          ...prev,
          stepFocus: summary,
          goalLiveActivity: summary,
          ...(turnSteps ? { steps: turnSteps } : {}),
        };
        if (next.thinking && !next.thinking.isFinished) {
          next = { ...next, thinking: { ...next.thinking, isFinished: true } };
        }
        return next;
      });
      break;
    }

    case 'thinking_delta': {
      const delta = event.text || '';
      if (!delta) break;
      liveStreamedRunIds.add(event.runId);
      update((prev) => appendMessageThinking(prev, delta));
      break;
    }

    case 'thinking_finish': {
      update((prev) =>
        prev.thinking
          ? {
              ...prev,
              thinking: {
                ...prev.thinking,
                isFinished: true,
                durationMs:
                  event.durationMs !== undefined
                    ? (prev.thinking.durationMs || 0) + event.durationMs
                    : prev.thinking.durationMs,
              },
            }
          : prev
      );
      break;
    }

    case 'text_delta': {
      const delta = event.text || '';
      if (!delta) break;
      liveStreamedRunIds.add(event.runId);
      update((prev) => {
        let next = prev;
        if (next.thinking && !next.thinking.isFinished) {
          next = { ...next, thinking: { ...next.thinking, isFinished: true } };
        }
        return appendMessageText(next, delta);
      });
      break;
    }

    case 'tool_start': {
      const toolId = String(event.toolId || `tool-${event.seq}`);
      const toolName = String(event.toolName || 'tool');
      liveStreamedRunIds.add(event.runId);
      const caption = `正在调用工具：${toolName}${
        event.command ? ` · ${String(event.command).slice(0, 60)}` : ''
      }`;
      patchGoalRunLiveState(target, { liveActivity: caption });
      update((prev) => {
        const toolCalls = prev.toolCalls || [];
        const exists = toolCalls.some((t) => t.id === toolId);
        const settledThinking =
          prev.thinking && !prev.thinking.isFinished
            ? { ...prev.thinking, isFinished: true }
            : prev.thinking;
        const activity = addToolMarker(prev.activity, toolId);
        if (exists) {
          return {
            ...prev,
            thinking: settledThinking,
            goalLiveActivity: caption,
            toolCalls: toolCalls.map((t) =>
              t.id === toolId
                ? {
                    ...t,
                    name: toolName || t.name,
                    command: event.command !== undefined ? event.command : t.command,
                    args: event.args !== undefined ? event.args : t.args,
                  }
                : t
            ),
            activity,
          };
        }
        const created: ToolCall = {
          id: toolId,
          name: toolName,
          command: event.command,
          args: event.args,
          status: 'running',
        };
        return {
          ...prev,
          thinking: settledThinking,
          goalLiveActivity: caption,
          toolCalls: [...toolCalls, created],
          activity,
        };
      });
      break;
    }

    case 'tool_output': {
      const toolId = String(event.toolId || '');
      if (!toolId || !event.output) break;
      liveStreamedRunIds.add(event.runId);
      update((prev) => ({
        ...prev,
        toolCalls: (prev.toolCalls || []).map((tc) =>
          tc.id === toolId
            ? {
                ...tc,
                output: event.replace ? event.output : (tc.output || '') + event.output,
              }
            : tc
        ),
      }));
      break;
    }

    case 'tool_finish': {
      const toolId = String(event.toolId || '');
      if (!toolId) break;
      liveStreamedRunIds.add(event.runId);
      const nextStatus: 'completed' | 'failed' =
        event.status === 'failed' ? 'failed' : 'completed';
      const exitSuffix =
        typeof event.exitCode === 'number' && event.exitCode !== 0
          ? ` (exit ${event.exitCode})`
          : '';
      const finishCaption = `${event.toolName || '工具'} ${
        nextStatus === 'failed' ? '失败' : '完成'
      }${exitSuffix}`;
      patchGoalRunLiveState(target, { liveActivity: finishCaption });
      update((prev) => ({
        ...prev,
        goalLiveActivity: finishCaption,
        toolCalls: (prev.toolCalls || []).map((tc) =>
          tc.id === toolId
            ? {
                ...tc,
                status: nextStatus,
                durationMs: event.durationMs ?? tc.durationMs,
                output: event.output !== undefined ? event.output : tc.output,
                ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}),
              }
            : tc
        ),
      }));
      break;
    }

    case 'subagent_event': {
      const subId = String(event.subagentId || '');
      if (!subId) break;
      liveStreamedRunIds.add(event.runId);
      const rawStatus = String(event.status || 'running');
      const normalizedStatus: GoalSubagentRecord['status'] =
        rawStatus === 'cancelled' || rawStatus === 'interrupted'
          ? 'cancelled'
          : rawStatus === 'completed'
            ? 'completed'
            : rawStatus === 'failed'
              ? 'failed'
              : rawStatus === 'queued'
                ? 'queued'
                : 'running';

      let computedCounts = event.counts;
      update((prev) => {
        const list = Array.isArray(event.items) && event.items.length > 0
          ? event.items
          : (() => {
              const current = [...(prev.subagents || [])];
              const idx = current.findIndex((item) => item.id === subId);
              const nextRec: GoalSubagentRecord = {
                id: subId,
                role: String(event.role || 'subagent'),
                task: String(event.task || ''),
                status: normalizedStatus,
                note: event.note,
                updatedAt: event.ts,
              };
              if (idx >= 0) current[idx] = { ...current[idx], ...nextRec };
              else current.push(nextRec);
              return current;
            })();
        computedCounts = summarizeSubagentCounts(list);
        return {
          ...prev,
          subagents: list,
        };
      });
      if (computedCounts) {
        patchGoalRunLiveState(target, {
          subagentRunningCount: computedCounts.running ?? 0,
          subagentFinishedCount: computedCounts.finished ?? 0,
          subagentTotalCount: computedCounts.total ?? 0,
        });
      }
      break;
    }

    case 'delegation_event': {
      const handoffId = String(event.handoffId || `handoff-${event.seq}`);
      liveStreamedRunIds.add(event.runId);
      update((prev) => {
        const current = [...(prev.delegations || [])];
        const idx = current.findIndex((item) => item.id === handoffId);
        const rec: GoalDelegationRecord = {
          id: handoffId,
          fromProfileId: String(event.fromProfileId || eventProfileId),
          toProfileId: String(event.toProfileId || ''),
          task: String(event.task || ''),
          status: String(event.status || 'completed'),
          note: event.note,
          updatedAt: event.ts,
        };
        if (idx >= 0) current[idx] = { ...current[idx], ...rec };
        else current.push(rec);
        return {
          ...prev,
          delegations: current,
        };
      });
      break;
    }

    case 'verification_start': {
      patchGoalRunLiveState(target, {
        status: 'verifying',
        liveActivity: event.summary || '正在核验结果',
      });
      update((prev) => ({
        ...prev,
        goalPhaseStatus: 'verifying',
        stepFocus: event.summary || '正在核验结果',
        goalLiveActivity: event.summary || '正在核验结果',
      }));
      break;
    }

    case 'verification_finish': {
      const checks = event.verification?.checks || [];
      if (checks.length > 0) {
        const lines = checks.map((c) => {
          const mark =
            c.status === 'passed'
              ? '✅'
              : c.status === 'failed' || c.status === 'blocked'
                ? '❌'
                : '⏳';
          const actual = c.actual ? `：${String(c.actual).trim()}` : '';
          return `- ${mark} ${c.description}${actual}`;
        });
        const block = `\n\n**验收结果**\n${lines.join('\n')}`;
        update((prev) => {
          if (prev.content.includes('**验收结果**') && prev.content.includes(lines[0])) {
            return prev;
          }
          liveStreamedRunIds.add(event.runId);
          return appendMessageText(prev, block);
        });
      }
      break;
    }
  }

  return true;
}

export interface GoalEventSubscriptionOptions {
  profileId: string;
  sessionId: string;
  onLifecycleEvent?: (event: RunStreamEvent) => void;
}

/**
 * Subscribe to the Cortex Core SSE run event stream for one exact
 * `(profileId, sessionId)` scope. Reconnects cleanly using `afterSeq` and
 * never triggers any run creation or execution.
 */
export function subscribeGoalEventStream({
  profileId,
  sessionId,
  onLifecycleEvent,
}: GoalEventSubscriptionOptions): () => void {
  if (typeof window === 'undefined') return () => {};
  const normalizedProfile = profileId || DEFAULT_PROFILE_ID;
  const scopeKey = `${normalizedProfile}\u0000${sessionId}`;
  let disposed = false;
  let current: AbortController | null = null;
  let reconnectTimer: number | null = null;

  const connect = () => {
    if (disposed) return;
    const afterSeq = scopeLastSeq.get(scopeKey) || 0;
    const base = `${BRIDGE}/api/runs/events?sessionId=${encodeURIComponent(sessionId)}&afterSeq=${encodeURIComponent(String(afterSeq))}`;
    const url = withProfileParam(base, normalizedProfile);
    const controller = new AbortController();
    current = controller;
    const handleEvent = (data: string) => {
      if (disposed || current !== controller) return;
      let parsed: RunStreamEvent;
      try {
        parsed = JSON.parse(data);
      } catch {
        return;
      }
      if (typeof parsed.seq === 'number') {
        const prev = scopeLastSeq.get(scopeKey) || 0;
        if (parsed.seq > prev) scopeLastSeq.set(scopeKey, parsed.seq);
      }
      const applied = applyGoalRunEvent(parsed, {
        profileId: normalizedProfile,
        sessionId,
      });
      if (
        applied &&
        (parsed.type === 'run_status' ||
          parsed.type === 'task_start' ||
          parsed.type === 'task_finish' ||
          parsed.type === 'verification_finish')
      ) {
        onLifecycleEvent?.(parsed);
        useGoalRunStore.getState().refresh();
      }
    };
    void (async () => {
      try {
        const response = await coreFetch(url, { signal: controller.signal, cache: 'no-store', headers: { Accept: 'text/event-stream' } });
        if (!response.ok || !response.body) throw new Error('事件流不可用');
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let eventType = '';
        let dataLines: string[] = [];
        while (!disposed) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let newline: number;
          while ((newline = buffer.indexOf('\n')) !== -1) {
            let line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            if (line.endsWith('\r')) line = line.slice(0, -1);
            if (!line) {
              if (eventType === 'run_event') handleEvent(dataLines.join('\n'));
              eventType = ''; dataLines = [];
            } else if (line.startsWith('event:')) eventType = line.slice(6).replace(/^ /, '');
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
          }
        }
      } catch {} finally {
        if (!disposed && current === controller && reconnectTimer === null) {
          current = null;
          reconnectTimer = window.setTimeout(() => { reconnectTimer = null; connect(); }, 1500);
        }
      }
    })();
  };

  connect();

  return () => {
    disposed = true;
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    current?.abort();
    current = null;
  };
}
