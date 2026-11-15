import React, { useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { ToolCall } from '../../types';

interface ToolCallGroupProps {
  toolCalls: ToolCall[];
  isStreaming?: boolean;
}

function getToolCallDisplay(tc: ToolCall): { toolName: string; command: string } {
  const toolName = tc.name || 'bash';
  let command = tc.command || '';

  if (!command && tc.args) {
    if (typeof tc.args.command === 'string') {
      command = tc.args.command;
    } else if (typeof tc.args.path === 'string') {
      command = tc.args.path;
    } else if (typeof tc.args.file_path === 'string') {
      command = tc.args.file_path;
    } else if (typeof tc.args.query === 'string') {
      command = tc.args.query;
    } else {
      const firstVal = Object.values(tc.args)[0];
      if (typeof firstVal === 'string') {
        command = firstVal;
      }
    }
  }

  if (command) {
    const firstLine = command.trim().split('\n')[0];
    command = firstLine.length > 70 ? `${firstLine.slice(0, 68)}...` : firstLine;
  }

  return { toolName, command: command || toolName };
}

export const ToolCallGroup: React.FC<ToolCallGroupProps> = ({ toolCalls, isStreaming }) => {
  const [isExpanded, setIsExpanded] = useState(false);
  const [expandedItemId, setExpandedItemId] = useState<string | null>(null);

  if (!toolCalls || toolCalls.length === 0) return null;

  const totalCount = toolCalls.length;
  const runningCount = toolCalls.filter((t) => t.status === 'running').length;
  const failedCount = toolCalls.filter((t) => t.status === 'failed').length;
  const isAllCompleted = runningCount === 0 && failedCount === 0;

  // Tool summary (e.g. "bash x10")
  const toolTypes = Array.from(new Set(toolCalls.map((t) => t.name || 'bash')));
  const summaryText = toolTypes.join(', ');

  const totalDuration = toolCalls.reduce((acc, t) => acc + (t.durationMs || 0), 0);

  // If there's only 1 tool call, render a compact single-item card
  if (totalCount === 1) {
    const tc = toolCalls[0];
    const { toolName, command } = getToolCallDisplay(tc);
    const detail = tc.output || tc.command;
    const isSingleExpanded = expandedItemId === tc.id;

    return (
      <div className="my-2 rounded-2xl bg-white/70 backdrop-blur-md border border-slate-200/80 shadow-2xs overflow-hidden transition-all text-xs font-body">
        <button
          onClick={() => detail && setExpandedItemId(isSingleExpanded ? null : tc.id)}
          className={`w-full px-3.5 py-2 flex items-center justify-between transition-colors ${
            detail ? 'hover:bg-white/90 cursor-pointer' : 'cursor-default'
          }`}
        >
          <div className="flex items-center gap-2.5 min-w-0 pr-2">
            <span
              className={`material-symbols-outlined text-[16px] shrink-0 ${
                tc.status === 'running'
                  ? 'animate-spin text-blue-500'
                  : tc.status === 'failed'
                  ? 'text-rose-500'
                  : 'text-emerald-500'
              }`}
            >
              {tc.status === 'running'
                ? 'progress_activity'
                : tc.status === 'failed'
                ? 'cancel'
                : 'check_circle'}
            </span>
            <div className="flex items-center gap-1.5 font-mono text-xs truncate">
              <span className="font-semibold text-slate-800">{toolName}</span>
              {command && command !== toolName && (
                <span className="text-slate-500 truncate">: {command}</span>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {tc.durationMs ? (
              <span className="text-[10px] font-mono text-slate-400">
                {tc.durationMs < 1000 ? `${tc.durationMs}ms` : `${(tc.durationMs / 1000).toFixed(1)}s`}
              </span>
            ) : null}
            {detail && (
              <span
                className={`material-symbols-outlined text-[15px] text-slate-400 transition-transform duration-200 ${
                  isSingleExpanded ? 'rotate-180' : ''
                }`}
              >
                expand_more
              </span>
            )}
          </div>
        </button>

        {isSingleExpanded && detail && (
          <div className="px-4 py-3 bg-slate-900 border-t border-slate-200/50 text-slate-100 font-mono text-[11px] leading-relaxed overflow-x-auto select-text">
            <pre className="whitespace-pre-wrap">{detail}</pre>
          </div>
        )}
      </div>
    );
  }

  // Multiple tool calls: Render a clean collapsed header with expandable timeline
  return (
    <div className="my-2.5 rounded-2xl bg-white/75 backdrop-blur-md border border-slate-200/80 shadow-2xs overflow-hidden transition-all text-xs font-body">
      {/* Summary Header */}
      <button
        onClick={() => setIsExpanded(!isExpanded)}
        className="w-full px-3.5 py-2.5 flex items-center justify-between text-slate-700 hover:bg-white/90 transition-colors cursor-pointer select-none ios-spring-press-subtle"
      >
        <div className="flex items-center gap-2.5 min-w-0 pr-2">
          {/* Status Indicator Icon */}
          <span
            className={`material-symbols-outlined text-[17px] shrink-0 ${
              runningCount > 0
                ? 'animate-spin text-blue-500'
                : failedCount > 0
                ? 'text-rose-500'
                : 'text-emerald-500'
            }`}
          >
            {runningCount > 0
              ? 'progress_activity'
              : failedCount > 0
              ? 'error'
              : 'check_circle'}
          </span>

          <div className="flex items-center gap-2 truncate">
            <span className="font-semibold text-slate-800 text-xs">
              {runningCount > 0
                ? `正在执行操作 (${totalCount - runningCount}/${totalCount})`
                : failedCount > 0
                ? `已执行 ${totalCount} 项操作 (${failedCount} 项异常)`
                : `已执行 ${totalCount} 项操作`}
            </span>
            <span className="text-[11px] px-2 py-0.5 rounded-full bg-slate-100/90 text-slate-500 font-medium shrink-0">
              {summaryText}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {totalDuration > 0 && (
            <span className="text-[10px] font-mono text-slate-400">
              {totalDuration < 1000 ? `${totalDuration}ms` : `${(totalDuration / 1000).toFixed(1)}s`}
            </span>
          )}
          <span className="text-[11px] text-slate-400 font-medium">
            {isExpanded ? '收起' : '详情'}
          </span>
          <span
            className={`material-symbols-outlined text-[16px] text-slate-400 transition-transform duration-200 ${
              isExpanded ? 'rotate-180' : ''
            }`}
          >
            expand_more
          </span>
        </div>
      </button>

      {/* Expanded List of Operations */}
      <AnimatePresence initial={false}>
        {isExpanded && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ type: 'spring', damping: 28, stiffness: 350, mass: 0.8 }}
            className="border-t border-slate-200/60 divide-y divide-slate-100 bg-slate-50/50"
          >
            {toolCalls.map((tc, idx) => {
              const { toolName, command } = getToolCallDisplay(tc);
              const detail = tc.output || tc.command;
              const isDetailOpen = expandedItemId === tc.id;

              return (
                <div key={tc.id || idx} className="text-xs">
                  <div
                    onClick={() => detail && setExpandedItemId(isDetailOpen ? null : tc.id)}
                    className={`px-4 py-2 flex items-center justify-between transition-colors ${
                      detail ? 'hover:bg-white cursor-pointer' : 'cursor-default'
                    }`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0 pr-3">
                      <span
                        className={`material-symbols-outlined text-[14px] shrink-0 ${
                          tc.status === 'running'
                            ? 'animate-spin text-blue-500'
                            : tc.status === 'failed'
                            ? 'text-rose-500'
                            : 'text-emerald-500'
                        }`}
                      >
                        {tc.status === 'running'
                          ? 'progress_activity'
                          : tc.status === 'failed'
                          ? 'cancel'
                          : 'check'}
                      </span>
                      <div className="flex items-center gap-1.5 font-mono text-[11px] truncate">
                        <span className="font-semibold text-slate-700">{toolName}</span>
                        {command && command !== toolName && (
                          <span className="text-slate-500 truncate">: {command}</span>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      {tc.durationMs ? (
                        <span className="text-[10px] font-mono text-slate-400">
                          {tc.durationMs < 1000
                            ? `${tc.durationMs}ms`
                            : `${(tc.durationMs / 1000).toFixed(1)}s`}
                        </span>
                      ) : null}
                      {detail && (
                        <span
                          className={`material-symbols-outlined text-[14px] text-slate-400 transition-transform duration-200 ${
                            isDetailOpen ? 'rotate-180' : ''
                          }`}
                        >
                          expand_more
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Terminal Output Accordion */}
                  {isDetailOpen && detail && (
                    <div className="px-4 py-2.5 bg-slate-900 border-t border-slate-800 text-slate-200 font-mono text-[11px] leading-relaxed overflow-x-auto select-text">
                      <pre className="whitespace-pre-wrap">{detail}</pre>
                    </div>
                  )}
                </div>
              );
            })}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};

export default ToolCallGroup;
