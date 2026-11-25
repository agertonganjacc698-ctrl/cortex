import React, { useEffect, useId, useRef, useState } from 'react';
import type {
  GoalDelegationRecord,
  GoalSubagentRecord,
  Message,
  ToolCall,
} from '../../types';
import {
  projectMessageActivity,
  type MessageActivitySegment,
} from '../../lib/messageActivity';
import { useUIStore } from '../../store/useUIStore';
import {
  ThinkingActivityRow,
  ToolActivityRow,
  formatElapsedDuration,
  operationMeta,
  shortThinkingPreview,
  shortToolTarget,
  summarizeToolOperations,
} from './ToolCallGroup';
import { TurnStepsCard, WorkingDots } from './TurnStepsCard';

export type ProcessTimelineEntry =
  | {
      kind: 'commentary';
      key: string;
      text: string;
    }
  | {
      kind: 'thinking';
      key: string;
      text: string;
      isFinished: boolean;
      durationMs?: number;
    }
  | {
      kind: 'tool-run';
      key: string;
      tools: ToolCall[];
    };

export interface TurnActivityProps {
  message: Message;
  sessionId?: string;
  /** True only for the assistant message of the run currently streaming. */
  isLiveStream: boolean;
  /** Live elapsed seconds while streaming, shown in the active process header. */
  elapsedSeconds?: number;
  renderMarkdown: (content: string, isStreaming: boolean) => React.ReactNode;
}

/**
 * Noninteractive status for an approval boundary that is genuinely pending for
 * this message's session. Always rendered outside collapsed process drawers so
 * actionable approvals are never hidden.
 */
const ApprovalWaitingLine: React.FC<{
  approvalId: string;
  sessionId?: string;
}> = ({ approvalId, sessionId }) => {
  const isPending = useUIStore((state) =>
    sessionId === undefined
      ? false
      : state.pendingApprovals.some(
          (request) =>
            request.id === approvalId && request.sessionId === sessionId
        )
  );
  if (!isPending) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      data-turn-activity-item="approval"
      data-approval-anchor={approvalId}
      className="flex min-w-0 items-center gap-1.5 px-1 py-0.5 text-[11px] leading-5 text-slate-500"
    >
      <span
        aria-hidden="true"
        className="material-symbols-outlined shrink-0 text-[14px] text-slate-400"
      >
        hourglass_top
      </span>
      <span className="min-w-0 text-slate-600">
        等待确认 · 请在输入框上方处理
      </span>
    </div>
  );
};

/**
 * Build the chronological process trace and the final visible answer for one
 * assistant turn.
 *
 * A thinking segment is ONLY unfinished (`isFinished = false`) when the turn
 * is actively streaming AND that thinking segment sits at the very end of the
 * message timeline (no subsequent tool, text, approval, or later thinking has
 * arrived) AND `message.thinking.isFinished` is still false. Earlier thinking
 * phases are always finished and never keep spinning.
 */
export function partitionTurnTimeline(
  message: Message,
  segments: MessageActivitySegment[],
  isLiveStream: boolean
): {
  processEntries: ProcessTimelineEntry[];
  pendingApprovalIds: string[];
  finalText: string;
} {
  let lastProcessIndex = -1;
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    if (segments[index].kind !== 'text') {
      lastProcessIndex = index;
      break;
    }
  }

  if (lastProcessIndex < 0) {
    return {
      processEntries: [],
      pendingApprovalIds: [],
      finalText: segments
        .filter((s): s is Extract<MessageActivitySegment, { kind: 'text' }> => s.kind === 'text')
        .map((s) => s.text)
        .join(''),
    };
  }

  const processSegments = segments.slice(0, lastProcessIndex + 1);
  const trailingText = segments
    .slice(lastProcessIndex + 1)
    .filter((s): s is Extract<MessageActivitySegment, { kind: 'text' }> => s.kind === 'text')
    .map((s) => s.text)
    .join('');

  const lastSegmentIndex = segments.length - 1;
  const thinkingCount = processSegments.filter((s) => s.kind === 'thinking').length;
  let lastThinkingIndex = -1;
  for (let index = processSegments.length - 1; index >= 0; index -= 1) {
    if (processSegments[index].kind === 'thinking') {
      lastThinkingIndex = index;
      break;
    }
  }

  const processEntries: ProcessTimelineEntry[] = [];
  const pendingApprovalIds: string[] = [];
  let toolBuffer: ToolCall[] = [];

  const flushTools = () => {
    if (!toolBuffer.length) return;
    processEntries.push({
      kind: 'tool-run',
      key: `tools-${toolBuffer[0].id || processEntries.length}`,
      tools: toolBuffer,
    });
    toolBuffer = [];
  };

  for (let index = 0; index < processSegments.length; index += 1) {
    const segment = processSegments[index];
    if (segment.kind === 'tool') {
      if (!segment.tool) continue;
      toolBuffer.push(segment.tool);
      continue;
    }

    if (segment.kind === 'approval') {
      pendingApprovalIds.push(segment.approvalId);
      continue;
    }

    flushTools();

    if (segment.kind === 'thinking') {
      // Coalesce immediately adjacent thinking segments into one entry.
      const textParts: string[] = segment.text ? [segment.text] : [];
      let endIdx = index;
      while (
        endIdx + 1 < processSegments.length &&
        processSegments[endIdx + 1].kind === 'thinking'
      ) {
        endIdx += 1;
        const following = processSegments[endIdx] as Extract<
          MessageActivitySegment,
          { kind: 'thinking' }
        >;
        if (following.text) textParts.push(following.text);
      }

      const isTailSegment = endIdx === lastSegmentIndex;
      const isFinished =
        !isLiveStream || !isTailSegment || Boolean(message.thinking?.isFinished);
      const attachDuration =
        thinkingCount === 1 || endIdx === lastThinkingIndex;

      const combinedText = textParts.join('\n\n');
      // Skip finished thinking entries with no visible reasoning text so turns
      // with hidden/empty thinking do not render a redundant blank "思考" drawer.
      if (isFinished && !combinedText.trim()) {
        index = endIdx;
        continue;
      }

      processEntries.push({
        kind: 'thinking',
        key: `thinking-${segment.start}`,
        text: combinedText,
        isFinished,
        durationMs: attachDuration ? message.thinking?.durationMs : undefined,
      });
      index = endIdx;
      continue;
    }

    // Intermediate commentary emitted before a subsequent tool/thinking step.
    if (segment.text.trim()) {
      processEntries.push({
        kind: 'commentary',
        key: `commentary-${segment.start}`,
        text: segment.text,
      });
    }
  }

  flushTools();

  return {
    processEntries,
    pendingApprovalIds,
    finalText: trailingText,
  };
}

/**
 * Compact burst row when more than 6 tools run back-to-back without
 * intermediate narration or thinking.
 */
const ToolBurstGroup: React.FC<{
  tools: ToolCall[];
  live: boolean;
}> = ({ tools, live }) => {
  const running = live && tools.some((tool) => tool.status === 'running');
  const [open, setOpen] = useState(running);
  const panelId = useId();
  const failedCount = tools.filter((tool) => tool.status === 'failed').length;
  const durationMs = tools.reduce((sum, tool) => sum + (tool.durationMs || 0), 0);
  const summary = summarizeToolOperations(tools).join('、') || `执行 ${tools.length} 项操作`;

  return (
    <div className="min-w-0">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        className="flex w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[12px] leading-5 text-slate-500 transition-colors hover:bg-slate-100/80 hover:text-slate-700 cursor-pointer"
      >
        {running ? (
          <WorkingDots size="sm" />
        ) : (
          <span
            aria-hidden="true"
            className={`material-symbols-outlined shrink-0 text-[14px] ${
              failedCount > 0 ? 'text-rose-500' : 'text-slate-400'
            }`}
          >
            {failedCount > 0 ? 'cancel' : 'checklist'}
          </span>
        )}
        <span className="min-w-0 flex-1 truncate">
          已{summary}
          <span className="ml-1 text-[11px] text-slate-400">({tools.length} 项)</span>
        </span>
        {durationMs > 0 && (
          <span className="shrink-0 font-mono text-[10px] text-slate-400">
            {formatElapsedDuration(durationMs)}
          </span>
        )}
        <span
          aria-hidden="true"
          className={`material-symbols-outlined shrink-0 text-[14px] text-slate-400 transition-transform ${
            open ? 'rotate-180' : ''
          }`}
        >
          expand_more
        </span>
      </button>
      {open && (
        <div id={panelId} className="mt-0.5 space-y-0.5 pl-3">
          {tools.map((tool, index) => (
            <ToolActivityRow
              key={tool.id || `burst-tool-${index}`}
              tool={tool}
              live={live}
            />
          ))}
        </div>
      )}
    </div>
  );
};

const SUBAGENT_STATUS_LABEL: Record<GoalSubagentRecord['status'], string> = {
  queued: '排队中',
  running: '运行中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

const SUBAGENT_STATUS_TONE: Record<GoalSubagentRecord['status'], string> = {
  queued: 'bg-slate-100 text-slate-600',
  running: 'bg-blue-50 text-blue-600',
  completed: 'bg-emerald-50 text-emerald-700',
  failed: 'bg-rose-50 text-rose-600',
  cancelled: 'bg-slate-100 text-slate-500',
};

/**
 * Real internal subagents created by the executor's `subagent` tool.
 * Strictly renders actual lifecycle records; returns null when empty.
 */
const SubagentActivityBlock: React.FC<{
  subagents: GoalSubagentRecord[];
  live: boolean;
}> = ({ subagents, live }) => {
  const runningCount = subagents.filter(
    (s) => s.status === 'running' || s.status === 'queued'
  ).length;
  const finishedCount = subagents.length - runningCount;
  const [open, setOpen] = useState(runningCount > 0);
  const panelId = useId();

  useEffect(() => {
    if (runningCount > 0) setOpen(true);
  }, [runningCount]);

  if (subagents.length === 0) return null;

  return (
    <div
      data-goal-subagents="true"
      data-subagent-running={runningCount}
      data-subagent-finished={finishedCount}
      className="min-w-0 rounded-xl border border-slate-200/80 bg-slate-50/70 px-2.5 py-1.5 text-[12px]"
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        className="flex w-full min-w-0 items-center gap-1.5 text-left text-slate-600 hover:text-slate-800 cursor-pointer"
      >
        {live && runningCount > 0 ? (
          <WorkingDots size="sm" />
        ) : (
          <span
            aria-hidden="true"
            className="material-symbols-outlined shrink-0 text-[15px] text-slate-400"
          >
            hub
          </span>
        )}
        <span className="font-medium text-slate-700">内部子代理</span>
        <span className="text-[11px] tabular-nums text-slate-500">
          · 运行中 {runningCount} · 已结束 {finishedCount}
        </span>
        <span
          aria-hidden="true"
          className={`ml-auto material-symbols-outlined shrink-0 text-[15px] text-slate-400 transition-transform ${
            open ? 'rotate-90' : ''
          }`}
        >
          chevron_right
        </span>
      </button>
      {open && (
        <div id={panelId} className="mt-1.5 space-y-1 border-t border-slate-200/70 pt-1.5">
          {subagents.map((item) => (
            <div
              key={item.id}
              data-subagent-id={item.id}
              data-subagent-status={item.status}
              className="flex min-w-0 items-start justify-between gap-2 rounded-lg bg-white/80 px-2 py-1 text-[11.5px]"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="font-mono text-[11px] font-medium text-slate-700">
                    {item.role}
                  </span>
                  <span className="truncate font-mono text-[10px] text-slate-400">
                    {item.id}
                  </span>
                </div>
                {item.task && (
                  <p className="mt-0.5 truncate text-slate-600" title={item.task}>
                    {item.task}
                  </p>
                )}
                {item.note && item.status !== 'running' && (
                  <p className="mt-0.5 truncate text-[11px] text-slate-400" title={item.note}>
                    {item.note}
                  </p>
                )}
              </div>
              <span
                className={`shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${
                  SUBAGENT_STATUS_TONE[item.status]
                }`}
              >
                {SUBAGENT_STATUS_LABEL[item.status]}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

/**
 * Real cross-Profile handoff/delegation activities (explicitly distinguished
 * from internal subagents).
 */
const DelegationActivityBlock: React.FC<{
  delegations: GoalDelegationRecord[];
}> = ({ delegations }) => {
  const [open, setOpen] = useState(true);
  const panelId = useId();
  if (delegations.length === 0) return null;

  return (
    <div
      data-goal-delegations="true"
      className="min-w-0 rounded-xl border border-indigo-200/70 bg-indigo-50/40 px-2.5 py-1.5 text-[12px]"
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        className="flex w-full min-w-0 items-center gap-1.5 text-left text-indigo-700 hover:text-indigo-900 cursor-pointer"
      >
        <span
          aria-hidden="true"
          className="material-symbols-outlined shrink-0 text-[15px] text-indigo-500"
        >
          swap_horiz
        </span>
        <span className="font-medium">跨 Profile 委派</span>
        <span className="text-[11px] tabular-nums text-indigo-500">
          · {delegations.length} 项
        </span>
        <span
          aria-hidden="true"
          className={`ml-auto material-symbols-outlined shrink-0 text-[15px] text-indigo-400 transition-transform ${
            open ? 'rotate-90' : ''
          }`}
        >
          chevron_right
        </span>
      </button>
      {open && (
        <div id={panelId} className="mt-1.5 space-y-1 border-t border-indigo-200/60 pt-1.5">
          {delegations.map((item) => (
            <div
              key={item.id}
              className="flex min-w-0 items-start justify-between gap-2 rounded-lg bg-white/85 px-2 py-1 text-[11.5px]"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 text-slate-700">
                  <span className="font-medium">
                    {item.fromProfileId} → {item.toProfileId}
                  </span>
                  <span className="truncate font-mono text-[10px] text-slate-400">
                    {item.id}
                  </span>
                </div>
                {item.task && (
                  <p className="mt-0.5 truncate text-slate-600" title={item.task}>
                    {item.task}
                  </p>
                )}
              </div>
              <span className="shrink-0 rounded-full bg-indigo-50 px-2 py-0.5 text-[10.5px] font-medium text-indigo-700">
                {item.status}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

interface TurnProcessDrawerProps {
  entries: ProcessTimelineEntry[];
  live: boolean;
  hasFinalText?: boolean;
  defaultOpenOnLiveTools?: boolean;
  messageDurationMs?: number;
  thinkingDurationMs?: number;
  elapsedSeconds?: number;
  renderMarkdown: (content: string, isStreaming: boolean) => React.ReactNode;
}

/**
 * Unified Codex-style process disclosure for one assistant turn.
 *
 * - Collapsed: one crisp summary row showing live current action while running,
 *   or total elapsed time + action overview when finished (never spinning once
 *   completed).
 * - Expanded: chronological trace showing thinking content, intermediate
 *   narration ("what I'm doing"), and every command/file operation with
 *   expandable command & output details.
 */
const TurnProcessDrawer: React.FC<TurnProcessDrawerProps> = ({
  entries,
  live,
  hasFinalText = false,
  defaultOpenOnLiveTools = false,
  messageDurationMs,
  thinkingDurationMs,
  elapsedSeconds,
  renderMarkdown,
}) => {
  const [open, setOpen] = useState(defaultOpenOnLiveTools);
  const userToggledRef = useRef(false);
  const panelId = useId();

  const hasToolEntries = entries.some((entry) => entry.kind === 'tool-run');
  useEffect(() => {
    if (defaultOpenOnLiveTools && live && hasToolEntries && !userToggledRef.current) {
      setOpen(true);
    }
  }, [defaultOpenOnLiveTools, live, hasToolEntries]);

  if (!entries.length) return null;

  const allTools: ToolCall[] = [];
  const thinkingEntries: Array<Extract<ProcessTimelineEntry, { kind: 'thinking' }>> = [];
  let lastCommentary = '';

  for (const entry of entries) {
    if (entry.kind === 'tool-run') allTools.push(...entry.tools);
    else if (entry.kind === 'thinking') thinkingEntries.push(entry);
    else if (entry.kind === 'commentary') lastCommentary = entry.text;
  }

  const runningTools = live ? allTools.filter((tool) => tool.status === 'running') : [];
  const interruptedTools = !live
    ? allTools.filter((tool) => tool.status === 'running')
    : [];
  const failedTools = allTools.filter((tool) => tool.status === 'failed');
  const completedToolsCount = allTools.filter((tool) => tool.status === 'completed').length;

  const activeThinking = live
    ? thinkingEntries.find((entry) => !entry.isFinished) ?? null
    : null;
  // Keep working state active while the turn is still streaming and waiting for
  // the next model/tool response (e.g. slow upstream model or network latency),
  // so the spinner and elapsed clock never freeze mid-task.
  const isWorking =
    runningTools.length > 0 || Boolean(activeThinking) || (live && !hasFinalText);

  const summedToolDuration = allTools.reduce(
    (sum, tool) => sum + (tool.durationMs || 0),
    0
  );
  const fallbackDurationMs =
    summedToolDuration > 0
      ? summedToolDuration + (thinkingDurationMs || 0)
      : thinkingDurationMs;
  const displayDurationMs = isWorking
    ? typeof elapsedSeconds === 'number' && elapsedSeconds > 0
      ? Math.max(elapsedSeconds * 1000, fallbackDurationMs || 0)
      : fallbackDurationMs
    : messageDurationMs && messageDurationMs > 0
      ? messageDurationMs
      : fallbackDurationMs;
  const durationLabel =
    formatElapsedDuration(displayDurationMs) ||
    (isWorking && typeof elapsedSeconds === 'number' ? '0s' : '');

  const toolSummaries = summarizeToolOperations(allTools);
  const latestThinkingText =
    thinkingEntries
      .map((entry) => entry.text.trim())
      .filter(Boolean)
      .pop() || '';

  // Build the single-line header content (visible even when collapsed).
  let primaryLabel = '';
  let secondaryDetail = '';

  if (isWorking) {
    if (runningTools.length === 1) {
      const meta = operationMeta(runningTools[0]);
      const target = shortToolTarget(runningTools[0], 56);
      primaryLabel = target ? `${meta.running} · ${target}` : meta.running;
      if (completedToolsCount > 0) {
        secondaryDetail = `已完成 ${completedToolsCount} 项`;
      }
    } else if (runningTools.length > 1) {
      primaryLabel = `正在执行 ${runningTools.length} 项操作`;
      if (completedToolsCount > 0) {
        secondaryDetail = `已完成 ${completedToolsCount} 项`;
      }
    } else if (activeThinking) {
      const preview = shortThinkingPreview(activeThinking.text, 56);
      primaryLabel = preview ? `正在思考 · ${preview}` : '正在思考';
      if (toolSummaries.length > 0) {
        secondaryDetail = toolSummaries.join('、');
      }
    } else {
      primaryLabel = '等待模型响应';
      const detailParts: string[] = [];
      if (toolSummaries.length > 0) detailParts.push(toolSummaries.join('、'));
      if (failedTools.length > 0) detailParts.push(`${failedTools.length} 个失败`);
      secondaryDetail = detailParts.join(' · ');
    }
  } else {
    const detailParts: string[] = [];
    if (toolSummaries.length > 0) {
      detailParts.push(toolSummaries.join('、'));
    } else if (thinkingEntries.length > 0) {
      const preview = shortThinkingPreview(latestThinkingText, 52);
      detailParts.push(preview ? `已思考 · ${preview}` : '已思考');
    } else if (lastCommentary) {
      detailParts.push(shortThinkingPreview(lastCommentary, 52));
    }
    if (failedTools.length > 0) {
      detailParts.push(`${failedTools.length} 个失败`);
    } else if (interruptedTools.length > 0) {
      detailParts.push(`${interruptedTools.length} 项未完成`);
    }

    if (durationLabel) {
      primaryLabel = `用时 ${durationLabel}`;
      secondaryDetail = detailParts.join(' · ');
    } else {
      primaryLabel = detailParts[0] || '执行过程';
      secondaryDetail = detailParts.slice(1).join(' · ');
    }
  }

  return (
    <div
      className="min-w-0"
      data-turn-process="true"
      data-turn-process-working={isWorking ? 'true' : 'false'}
    >
      <button
        type="button"
        onClick={() => {
          userToggledRef.current = true;
          setOpen((value) => !value);
        }}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={`${open ? '收起' : '展开'}执行过程：${[isWorking ? durationLabel : '', primaryLabel, secondaryDetail].filter(Boolean).join('，')}`}
        className="group -mx-1.5 inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-lg px-1.5 py-1 text-left text-[12.5px] leading-5 text-slate-500 transition-colors hover:bg-slate-100/70 hover:text-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 cursor-pointer"
      >
        {isWorking ? (
          <WorkingDots />
        ) : failedTools.length > 0 ? (
          <span
            aria-hidden="true"
            className="material-symbols-outlined shrink-0 text-[15px] text-rose-500"
          >
            error
          </span>
        ) : interruptedTools.length > 0 ? (
          <span
            aria-hidden="true"
            className="material-symbols-outlined shrink-0 text-[15px] text-slate-400"
          >
            schedule
          </span>
        ) : null}

        {isWorking && durationLabel && (
          <>
            <span
              data-turn-live-timer="true"
              className="shrink-0 font-mono text-[12px] tabular-nums font-medium text-slate-600"
            >
              {durationLabel}
            </span>
            <span aria-hidden="true" className="shrink-0 text-slate-300">
              ·
            </span>
          </>
        )}

        <span
          className={`min-w-0 truncate ${
            isWorking ? 'font-medium text-slate-700' : 'text-slate-600'
          }`}
        >
          {primaryLabel}
        </span>

        {secondaryDetail && (
          <span className="min-w-0 truncate text-[11.5px] text-slate-400">
            · {secondaryDetail}
          </span>
        )}

        <span
          aria-hidden="true"
          className={`material-symbols-outlined shrink-0 text-[16px] text-slate-400 transition-transform duration-150 group-hover:text-slate-600 ${
            open ? 'rotate-90' : ''
          }`}
        >
          chevron_right
        </span>
      </button>

      {open && (
        <div
          id={panelId}
          role="region"
          aria-label="执行过程详情"
          className="cortex-reveal mt-2 ml-1.5 space-y-2 border-l-2 border-slate-200/75 pl-3.5 pb-1"
        >
          {entries.map((entry) => {
            if (entry.kind === 'commentary') {
              return (
                <div
                  key={entry.key}
                  data-process-item="commentary"
                  className="text-[13px] leading-relaxed text-slate-700 [&_.cortex-answer]:text-[13px] [&_.cortex-answer]:leading-relaxed"
                >
                  {renderMarkdown(entry.text, false)}
                </div>
              );
            }
            if (entry.kind === 'thinking') {
              return (
                <ThinkingActivityRow
                  key={entry.key}
                  text={entry.text}
                  isFinished={entry.isFinished}
                  durationMs={entry.durationMs}
                  live={live}
                />
              );
            }
            if (entry.tools.length > 6) {
              return (
                <ToolBurstGroup
                  key={entry.key}
                  tools={entry.tools}
                  live={live}
                />
              );
            }
            return (
              <div key={entry.key} className="space-y-0.5" data-process-item="tool-run">
                {entry.tools.map((tool, index) => (
                  <ToolActivityRow
                    key={tool.id || `${entry.key}-${index}`}
                    tool={tool}
                    live={live}
                  />
                ))}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

/**
 * Renders one assistant turn with a unified Codex-style collapsible process
 * trace above the final visible answer.
 */
export const TurnActivity: React.FC<TurnActivityProps> = ({
  message,
  sessionId,
  isLiveStream,
  elapsedSeconds,
  renderMarkdown,
}) => {
  const projection = projectMessageActivity(message);

  const hasSteps = Boolean(message.steps && message.steps.length > 0);
  const hasSubagents = Boolean(message.subagents && message.subagents.length > 0);
  const hasDelegations = Boolean(message.delegations && message.delegations.length > 0);
  const isGoalMsg = Boolean(message.goalRunId);

  if (projection.legacy) {
    const legacyEntries: ProcessTimelineEntry[] = [];
    if (projection.thinking) {
      const hasToolsOrContent =
        projection.toolCalls.length > 0 || Boolean(projection.content);
      const isFinished =
        !isLiveStream || hasToolsOrContent || Boolean(message.thinking?.isFinished);
      if (projection.thinking.trim() || !isFinished) {
        legacyEntries.push({
          kind: 'thinking',
          key: 'legacy-thinking',
          text: projection.thinking,
          isFinished,
          durationMs: message.thinking?.durationMs,
        });
      }
    }
    if (projection.toolCalls.length > 0) {
      legacyEntries.push({
        kind: 'tool-run',
        key: 'legacy-tools',
        tools: projection.toolCalls,
      });
    }

    if (!hasSteps && !legacyEntries.length && !hasSubagents && !hasDelegations && !projection.content) return null;

    return (
      <div className="flex min-w-0 flex-col gap-2.5" data-turn-activity="legacy">
        {hasSteps && (
          <TurnStepsCard
            steps={message.steps!}
            focus={message.stepFocus}
            live={isLiveStream}
          />
        )}
        {legacyEntries.length > 0 && (
          <TurnProcessDrawer
            entries={legacyEntries}
            live={isLiveStream}
            hasFinalText={Boolean(projection.content)}
            defaultOpenOnLiveTools={isGoalMsg}
            messageDurationMs={message.durationMs}
            thinkingDurationMs={message.thinking?.durationMs}
            elapsedSeconds={elapsedSeconds}
            renderMarkdown={renderMarkdown}
          />
        )}
        {hasSubagents && (
          <SubagentActivityBlock subagents={message.subagents!} live={isLiveStream} />
        )}
        {hasDelegations && (
          <DelegationActivityBlock delegations={message.delegations!} />
        )}
        {projection.content && renderMarkdown(projection.content, isLiveStream)}
      </div>
    );
  }

  const { processEntries, pendingApprovalIds, finalText } = partitionTurnTimeline(
    message,
    projection.segments,
    isLiveStream
  );

  if (!hasSteps && !processEntries.length && !pendingApprovalIds.length && !hasSubagents && !hasDelegations && !finalText) {
    return null;
  }

  return (
    <div className="flex min-w-0 flex-col gap-2.5" data-turn-activity="ordered">
      {hasSteps && (
        <TurnStepsCard
          steps={message.steps!}
          focus={message.stepFocus}
          live={isLiveStream}
        />
      )}
      {processEntries.length > 0 && (
        <TurnProcessDrawer
          entries={processEntries}
          live={isLiveStream}
          hasFinalText={Boolean(finalText)}
          defaultOpenOnLiveTools={isGoalMsg}
          messageDurationMs={message.durationMs}
          thinkingDurationMs={message.thinking?.durationMs}
          elapsedSeconds={elapsedSeconds}
          renderMarkdown={renderMarkdown}
        />
      )}
      {hasSubagents && (
        <SubagentActivityBlock subagents={message.subagents!} live={isLiveStream} />
      )}
      {hasDelegations && (
        <DelegationActivityBlock delegations={message.delegations!} />
      )}
      {pendingApprovalIds.map((approvalId) => (
        <ApprovalWaitingLine
          key={`approval-${approvalId}`}
          approvalId={approvalId}
          sessionId={sessionId}
        />
      ))}
      {finalText && renderMarkdown(finalText, isLiveStream)}
    </div>
  );
};

export default TurnActivity;
