import React, { useEffect, useId, useRef, useState } from 'react';
import type { TurnStepItem, TurnStepStatus } from '../../types';

export interface TurnStepsCardProps {
  steps: TurnStepItem[];
  focus?: string;
  live: boolean;
}

export const WorkingDots: React.FC<{
  size?: 'sm' | 'md';
  className?: string;
  title?: string;
  'data-step-glyph'?: string;
  'data-session-working'?: string;
}> = ({
  size = 'md',
  className = 'text-blue-500',
  title,
  'data-step-glyph': stepGlyph,
  'data-session-working': sessionWorking,
}) => (
  <span
    aria-hidden="true"
    title={title}
    data-working-dots="true"
    data-step-glyph={stepGlyph}
    data-session-working={sessionWorking}
    className={`cortex-step-dots ${size === 'sm' ? 'cortex-step-dots-sm' : ''} shrink-0 ${className}`}
  >
    <span className="cortex-step-dot cortex-step-dot-1" />
    <span className="cortex-step-dot cortex-step-dot-2" />
    <span className="cortex-step-dot cortex-step-dot-3" />
    <span className="cortex-step-dot cortex-step-dot-4" />
  </span>
);

const StepStatusGlyph: React.FC<{ status: TurnStepStatus; live: boolean }> = ({
  status,
  live,
}) => {
  if (status === 'in_progress' && live) {
    return <WorkingDots data-step-glyph="in_progress" />;
  }
  if (status === 'done') {
    return (
      <span
        aria-hidden="true"
        data-step-glyph="done"
        className="material-symbols-outlined shrink-0 text-[16px] text-slate-400"
      >
        check_circle
      </span>
    );
  }
  if (status === 'failed') {
    return (
      <span
        aria-hidden="true"
        data-step-glyph="failed"
        className="material-symbols-outlined shrink-0 text-[16px] text-rose-500"
      >
        cancel
      </span>
    );
  }
  if (status === 'skipped') {
    return (
      <span
        aria-hidden="true"
        data-step-glyph="skipped"
        className="material-symbols-outlined shrink-0 text-[16px] text-slate-300"
      >
        do_not_disturb_on
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      data-step-glyph="pending"
      className="inline-block h-[14px] w-[14px] shrink-0 rounded-full border-[1.5px] border-slate-300"
    />
  );
};

/**
 * Live multi-step execution schedule card.
 *
 * - While a turn is running, stays open above the Codex-style process summary
 *   so the user sees completed steps, the active pulsing step, and upcoming
 *   steps at a glance.
 * - Once the turn completes, smoothly collapses into a compact one-line
 *   summary (`任务清单 · 已完成 X/Y 项`) unless the user explicitly opened it.
 */
export const TurnStepsCard: React.FC<TurnStepsCardProps> = ({
  steps,
  focus,
  live,
}) => {
  const [open, setOpen] = useState(live);
  const userToggledRef = useRef(false);
  const panelId = useId();

  useEffect(() => {
    if (userToggledRef.current) return;
    setOpen(live);
  }, [live]);

  if (!steps || steps.length === 0) return null;

  const doneCount = steps.filter((s) => s.status === 'done').length;
  const failedCount = steps.filter((s) => s.status === 'failed').length;
  const activeStep = steps.find((s) => s.status === 'in_progress');
  const allFinished = !live || (!activeStep && doneCount + failedCount === steps.length);

  const toggle = () => {
    userToggledRef.current = true;
    setOpen((prev) => !prev);
  };

  if (!open) {
    return (
      <div
        className="min-w-0"
        data-turn-steps="collapsed"
        data-turn-steps-total={steps.length}
        data-turn-steps-done={doneCount}
      >
        <button
          type="button"
          onClick={toggle}
          aria-expanded={false}
          aria-controls={panelId}
          className="group -mx-1.5 inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-lg px-1.5 py-1 text-left text-[12.5px] leading-5 text-slate-500 transition-colors hover:bg-slate-100/70 hover:text-slate-700 cursor-pointer"
        >
          <span
            aria-hidden="true"
            className={`material-symbols-outlined shrink-0 text-[15px] ${
              failedCount > 0
                ? 'text-rose-500'
                : allFinished
                  ? 'text-emerald-500'
                  : 'text-blue-500'
            }`}
          >
            {failedCount > 0 ? 'error' : 'checklist'}
          </span>
          <span className="truncate font-medium text-slate-600">
            任务清单 · 已完成 {doneCount}/{steps.length} 项
          </span>
          {activeStep && live && (
            <span className="min-w-0 truncate text-[11.5px] text-slate-400">
              · {activeStep.title}
            </span>
          )}
          <span
            aria-hidden="true"
            className="material-symbols-outlined shrink-0 text-[16px] text-slate-400 group-hover:text-slate-600"
          >
            chevron_right
          </span>
        </button>
      </div>
    );
  }

  return (
    <section
      aria-label="任务执行排班"
      data-turn-steps="expanded"
      data-turn-steps-total={steps.length}
      data-turn-steps-done={doneCount}
      className="cortex-reveal min-w-0 rounded-2xl border border-slate-200/85 bg-white/95 px-4 py-3 shadow-xs"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-[11.5px] font-medium text-slate-400">
          <span>任务进度</span>
          <span className="font-mono tabular-nums text-slate-500">
            {doneCount}/{steps.length}
          </span>
          {focus && live && (
            <span className="min-w-0 truncate text-slate-400">· {focus}</span>
          )}
        </div>
        <button
          type="button"
          onClick={toggle}
          aria-expanded={true}
          aria-controls={panelId}
          aria-label="收起任务清单"
          className="inline-flex shrink-0 items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11px] text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-600 cursor-pointer"
        >
          <span>收起</span>
          <span aria-hidden="true" className="material-symbols-outlined text-[14px]">
            expand_less
          </span>
        </button>
      </div>

      <ol id={panelId} className="m-0 list-none space-y-2.5 p-0">
        {steps.map((step, index) => {
          const isActive = step.status === 'in_progress' && live;
          const textTone = isActive
            ? 'font-semibold text-slate-900'
            : step.status === 'done'
              ? 'text-slate-400'
              : step.status === 'failed'
                ? 'font-medium text-rose-600'
                : step.status === 'skipped'
                  ? 'line-through text-slate-400'
                  : 'text-slate-500';
          return (
            <li
              key={`step-${index}-${step.title}`}
              data-step-status={step.status}
              className="flex min-w-0 items-center gap-2.5 text-[13.5px] leading-snug"
            >
              <StepStatusGlyph status={step.status} live={live} />
              <span className={`min-w-0 flex-1 break-words ${textTone}`}>
                {step.title}
              </span>
            </li>
          );
        })}
      </ol>
    </section>
  );
};

export default TurnStepsCard;
