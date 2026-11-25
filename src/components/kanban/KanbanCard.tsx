import React from 'react';
import {
  KANBAN_BLOCK_KIND_LABELS,
  KANBAN_WORKSPACE_KIND_LABELS,
  formatKanbanTime,
  goalStateLabel,
  shortKanbanId,
} from '../../lib/kanban';
import type { KanbanTask } from '../../lib/kanban';

interface KanbanCardProps {
  task: KanbanTask;
  selected: boolean;
  onOpen: (taskId: string) => void;
}

const WORKSPACE_ICONS: Record<string, string> = {
  scratch: 'science',
  dir: 'folder_open',
  worktree: 'account_tree',
};

function priorityClass(priority: number): string {
  if (priority >= 4) return 'bg-rose-100 text-rose-700 border-rose-200';
  if (priority === 3) return 'bg-orange-100 text-orange-700 border-orange-200';
  if (priority === 2) return 'bg-amber-100 text-amber-700 border-amber-200';
  if (priority === 1) return 'bg-sky-100 text-sky-700 border-sky-200';
  return 'bg-slate-100 text-slate-500 border-slate-200';
}

export const KanbanCard: React.FC<KanbanCardProps> = ({
  task,
  selected,
  onOpen,
}) => {
  const runLabel =
    task.run_id ??
    (task.current_run_id !== null ? `#${task.current_run_id}` : null);
  const hasExecution =
    Boolean(task.claim_lock) ||
    task.worker_pid !== null ||
    Boolean(runLabel);
  const workspacePath = task.workspace_path || task.branch;

  return (
    <button
      type="button"
      onClick={() => onOpen(task.id)}
      title={task.body || task.title}
      className={`w-full text-left rounded-xl border p-2.5 transition-all cursor-pointer ios-spring-card group ${
        selected
          ? 'bg-blue-50/90 border-blue-300 ring-2 ring-blue-500/20 shadow-sm'
          : 'bg-white/80 border-white/90 hover:bg-white hover:border-slate-200 shadow-xs'
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <h4 className="text-[11.5px] leading-snug font-bold text-slate-800 line-clamp-2 break-words flex-1">
          {task.title}
        </h4>
        <span
          className={`shrink-0 text-[9px] font-bold px-1.5 py-0.5 rounded-md border ${priorityClass(
            task.priority
          )}`}
          title={`优先级 ${task.priority}`}
        >
          P{task.priority}
        </span>
      </div>

      <div className="flex items-center justify-between gap-2 mt-1.5">
        <span
          className="font-mono text-[9px] text-slate-400 truncate"
          title={task.id}
        >
          {shortKanbanId(task.id)}
        </span>
        <span
          className="inline-flex items-center gap-1 text-[9px] text-slate-500 bg-slate-100/80 rounded-md px-1.5 py-0.5 max-w-[110px]"
          title={task.assignee || '未指派'}
        >
          <span className="material-symbols-outlined text-[11px] shrink-0">
            person
          </span>
          <span className="truncate">{task.assignee || '未指派'}</span>
        </span>
      </div>

      <div className="flex items-center gap-1.5 mt-1.5 text-[9.5px] text-slate-500 min-w-0">
        <span className="material-symbols-outlined text-[12px] text-slate-400 shrink-0">
          {WORKSPACE_ICONS[task.workspace_kind] || 'folder'}
        </span>
        <span className="shrink-0">
          {KANBAN_WORKSPACE_KIND_LABELS[task.workspace_kind]}
        </span>
        {workspacePath && (
          <span className="font-mono text-slate-400 truncate" title={workspacePath}>
            {workspacePath}
          </span>
        )}
      </div>

      {task.goal_mode ? (
        <div className="mt-1.5 flex flex-wrap items-center gap-1">
          <span className="inline-flex items-center gap-1 text-[9px] font-semibold text-violet-700 bg-violet-50 border border-violet-200 rounded-md px-1.5 py-0.5">
            <span className="material-symbols-outlined text-[11px]">flag</span>
            goal
            <span className="text-violet-500">
              ·{' '}
              {goalStateLabel(task.goal_state) ||
                (task.goal_run_id ? '状态未知' : '未绑定验收')}
            </span>
          </span>
          {task.goal_run_id && (
            <span
              className="inline-flex items-center gap-1 text-[9px] font-mono text-violet-500 bg-white border border-violet-100 rounded-md px-1.5 py-0.5 max-w-full truncate"
              title={`goal run ${task.goal_run_id}`}
            >
              <span className="material-symbols-outlined text-[11px]">
                verified
              </span>
              run {shortKanbanId(task.goal_run_id)}
            </span>
          )}
        </div>
      ) : null}

      {(task.block_kind || task.block_recurrences > 0) && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1">
          <span className="inline-flex items-center gap-1 text-[9px] font-semibold text-rose-600 bg-rose-50 border border-rose-200 rounded-md px-1.5 py-0.5">
            <span className="material-symbols-outlined text-[11px]">block</span>
            {task.block_kind
              ? KANBAN_BLOCK_KIND_LABELS[task.block_kind]
              : '已阻塞'}
            {task.block_recurrences > 1 && (
              <span className="text-rose-400">×{task.block_recurrences}</span>
            )}
          </span>
        </div>
      )}

      {hasExecution && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1">
          {runLabel && (
            <span
              className="inline-flex items-center gap-1 text-[9px] font-mono text-indigo-600 bg-indigo-50 border border-indigo-100 rounded-md px-1.5 py-0.5 max-w-full"
              title={`run ${runLabel}`}
            >
              <span className="material-symbols-outlined text-[11px]">play_arrow</span>
              <span className="truncate">run {runLabel}</span>
            </span>
          )}
          {task.worker_pid !== null && (
            <span className="text-[9px] font-mono text-slate-500 bg-slate-100 rounded-md px-1.5 py-0.5">
              pid {task.worker_pid}
            </span>
          )}
          {task.claim_lock && (
            <span
              className="text-[9px] font-mono text-amber-600 bg-amber-50 border border-amber-100 rounded-md px-1.5 py-0.5 max-w-full truncate"
              title={`claim ${task.claim_lock}`}
            >
              claim {shortKanbanId(task.claim_lock)}
            </span>
          )}
        </div>
      )}

      <div className="mt-1.5 flex items-center justify-between gap-2 text-[9px] text-slate-400">
        <span className="inline-flex items-center gap-1">
          {task.consecutive_failures > 0 && (
            <span className="text-rose-500 font-semibold">
              失败 {task.consecutive_failures}
            </span>
          )}
          {task.max_retries !== null && (
            <span className="font-mono">retry≤{task.max_retries}</span>
          )}
        </span>
        <span className="shrink-0">{formatKanbanTime(task.updated_at)}</span>
      </div>
    </button>
  );
};

export default KanbanCard;
