import React, { useId, useState } from 'react';
import { formatElapsedDuration, shortThinkingPreview } from './ToolCallGroup';
import { WorkingDots } from './TurnStepsCard';

interface ThinkingBlockProps {
  content: string;
  isFinished: boolean;
  durationMs?: number;
}

/**
 * Standalone collapsible reasoning disclosure.
 */
export const ThinkingBlock: React.FC<ThinkingBlockProps> = ({
  content,
  isFinished,
  durationMs,
}) => {
  const [isExpanded, setIsExpanded] = useState(false);
  const panelId = useId();

  if (!content) return null;
  const preview = !isExpanded ? shortThinkingPreview(content, 60) : '';
  const durationLabel = isFinished ? formatElapsedDuration(durationMs) : '';

  return (
    <div className="my-0.5 min-w-0">
      <button
        type="button"
        onClick={() => setIsExpanded((value) => !value)}
        aria-expanded={isExpanded}
        aria-controls={isExpanded ? panelId : undefined}
        aria-label={isExpanded ? '收起思考过程' : '展开思考过程'}
        className="flex w-full min-w-0 items-center gap-2 rounded-md px-1 py-1 text-left text-xs text-slate-500 transition-colors hover:bg-slate-100/70 hover:text-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 cursor-pointer"
      >
        {!isFinished ? (
          <WorkingDots size="sm" />
        ) : (
          <span className="material-symbols-outlined text-[15px] shrink-0 text-slate-400">
            psychology
          </span>
        )}
        <span className="shrink-0">
          {isFinished ? '思考过程' : '正在思考'}
        </span>
        {preview ? (
          <span className="min-w-0 flex-1 truncate text-[11px] text-slate-400">
            {preview}
          </span>
        ) : (
          <span className="min-w-0 flex-1" />
        )}
        {durationLabel ? (
          <span className="shrink-0 text-[10px] font-mono text-slate-400">
            {durationLabel}
          </span>
        ) : null}
        <span
          aria-hidden="true"
          className={`material-symbols-outlined text-[14px] text-slate-400 transition-transform ${
            isExpanded ? 'rotate-180' : ''
          }`}
        >
          expand_more
        </span>
      </button>

      {isExpanded && (
        <div
          id={panelId}
          tabIndex={0}
          className="ml-6 mt-1 mb-1 max-h-64 max-w-full overflow-auto rounded-lg border border-slate-200/70 bg-slate-50/80 px-3 py-2 text-[12px] leading-relaxed text-slate-600 whitespace-pre-wrap break-words select-text focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500/30"
        >
          {content}
        </div>
      )}
    </div>
  );
};

export default ThinkingBlock;
