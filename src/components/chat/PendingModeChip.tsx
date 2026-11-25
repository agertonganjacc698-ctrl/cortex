import { useId, type FC } from 'react';
import type { PendingMode } from '../../lib/modeDraft';

interface PendingModeChipProps {
  mode: PendingMode;
  onClear: () => void;
}

const CHIP_META: Record<
  PendingMode,
  { icon: string; label: string; tone: string; tooltip: string; clearLabel: string }
> = {
  goal: {
    icon: 'flag',
    label: '目标',
    tone: 'bg-amber-50/90 text-amber-700 border-amber-200 hover:bg-amber-100/80',
    tooltip: '明确目标',
    clearLabel: '清除待发送的目标模式',
  },
  plan: {
    icon: 'checklist',
    label: '计划',
    tone: 'bg-indigo-50/90 text-indigo-700 border-indigo-200 hover:bg-indigo-100/80',
    tooltip: '规划任务',
    clearLabel: '清除待发送的计划模式',
  },
};

/**
 * Compact, read-only indication of the staged Goal/Plan mode. The whole tag is
 * one clear target: its flag/checklist icon becomes an X on hover or keyboard
 * focus, and activating it only drops the staged mode.
 */
export const PendingModeChip: FC<PendingModeChipProps> = ({ mode, onClear }) => {
  const meta = CHIP_META[mode];
  const tooltipId = useId();
  return (
    <button
      type="button"
      aria-label={meta.clearLabel}
      aria-describedby={tooltipId}
      data-cortex-pending-mode={mode}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClear}
      className={`group relative inline-flex shrink-0 cursor-pointer select-none items-center gap-1 rounded-full border py-1 pl-2.5 pr-2 text-[11px] font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-400/70 ${meta.tone}`}
    >
      <span
        id={tooltipId}
        role="tooltip"
        className="pointer-events-none absolute bottom-full left-1/2 z-10 mb-1.5 -translate-x-1/2 whitespace-nowrap rounded-md bg-slate-800 px-2 py-1 text-[11px] font-medium leading-none text-white opacity-0 shadow-sm transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
      >
        {meta.tooltip}
      </span>
      <span
        aria-hidden="true"
        className="grid h-[13px] w-[13px] grid-cols-1 grid-rows-1 place-items-center"
      >
        <span className="material-symbols-outlined col-start-1 row-start-1 text-[13px] transition-opacity group-hover:opacity-0 group-focus-visible:opacity-0">
          {meta.icon}
        </span>
        <span className="material-symbols-outlined col-start-1 row-start-1 text-[13px] opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
          close
        </span>
      </span>
      <span className="font-semibold tracking-tight">{meta.label}</span>
    </button>
  );
};
