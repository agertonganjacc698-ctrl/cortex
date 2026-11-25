import React from 'react';
import { KanbanCard } from './KanbanCard';
import { KANBAN_STATUS_LABELS } from '../../lib/kanban';
import type { KanbanStatus, KanbanTask } from '../../lib/kanban';

interface KanbanColumnProps {
  status: KanbanStatus;
  tasks: KanbanTask[];
  selectedTaskId: string | null;
  onOpenTask: (taskId: string) => void;
}

const COLUMN_META: Record<
  KanbanStatus,
  { icon: string; accent: string; count: string; empty: string }
> = {
  triage: {
    icon: 'inbox',
    accent: 'bg-slate-400',
    count: 'bg-slate-100 text-slate-600',
    empty: '待分类的临时卡片',
  },
  todo: {
    icon: 'checklist',
    accent: 'bg-sky-400',
    count: 'bg-sky-50 text-sky-700',
    empty: '等待开始的工作',
  },
  ready: {
    icon: 'play_circle',
    accent: 'bg-blue-500',
    count: 'bg-blue-50 text-blue-700',
    empty: '可被 dispatcher 领取',
  },
  running: {
    icon: 'pending',
    accent: 'bg-amber-500',
    count: 'bg-amber-50 text-amber-700',
    empty: '暂无 worker 运行',
  },
  blocked: {
    icon: 'block',
    accent: 'bg-rose-500',
    count: 'bg-rose-50 text-rose-700',
    empty: '没有阻塞卡片',
  },
  review: {
    icon: 'rate_review',
    accent: 'bg-violet-500',
    count: 'bg-violet-50 text-violet-700',
    empty: '等待评审的交付',
  },
  done: {
    icon: 'task_alt',
    accent: 'bg-emerald-500',
    count: 'bg-emerald-50 text-emerald-700',
    empty: '还没有完成的任务',
  },
  archived: {
    icon: 'archive',
    accent: 'bg-slate-300',
    count: 'bg-slate-100 text-slate-500',
    empty: '没有归档卡片',
  },
};

export const KanbanColumn: React.FC<KanbanColumnProps> = ({
  status,
  tasks,
  selectedTaskId,
  onOpenTask,
}) => {
  const meta = COLUMN_META[status];
  const isArchived = status === 'archived';

  return (
    <section
      className={`flex-1 min-w-[128px] max-w-[260px] h-full flex flex-col rounded-2xl border overflow-hidden ${
        isArchived
          ? 'bg-slate-100/50 border-slate-200/80'
          : 'bg-white/50 border-white/85'
      }`}
    >
      <header className="px-2 py-2.5 flex items-center gap-1 border-b border-white/70 shrink-0 min-w-0">
        <span className={`w-1.5 h-3.5 rounded-full shrink-0 ${meta.accent}`} />
        <span className="material-symbols-outlined text-[14px] text-slate-500 shrink-0">
          {meta.icon}
        </span>
        <h3 className="text-[11px] font-bold text-slate-700 truncate">
          {KANBAN_STATUS_LABELS[status]}
        </h3>
        <span
          className={`ml-auto text-[9px] font-bold rounded-full px-1.5 py-0.5 min-w-[18px] text-center shrink-0 tabular-nums ${meta.count}`}
        >
          {tasks.length}
        </span>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto no-scrollbar p-1.5 space-y-2">
        {tasks.length === 0 ? (
          <div className="h-20 rounded-xl border border-dashed border-slate-200/80 flex flex-col items-center justify-center gap-0.5 text-center px-2">
            <span className="text-[9.5px] text-slate-400 leading-snug">{meta.empty}</span>
          </div>
        ) : (
          tasks.map((task) => (
            <KanbanCard
              key={task.id}
              task={task}
              selected={selectedTaskId === task.id}
              onOpen={onOpenTask}
            />
          ))
        )}
      </div>
    </section>
  );
};

export default KanbanColumn;
