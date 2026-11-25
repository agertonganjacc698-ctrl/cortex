import { coreFetch } from '../../lib/coreAuth';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useUIStore } from '../../store/useUIStore';
import { SelectMenu } from '../layout/SelectMenu';
import { DEFAULT_PROFILE_ID, useProfileStore } from '../../store/useProfileStore';

interface Task {
  id: string;
  name: string;
  prompt: string;
  scheduleType: 'interval' | 'daily';
  intervalMinutes: number;
  time: string;
  workspacePath?: string;
  enabled: boolean;
  running?: boolean;
  lastRun?: string;
  lastStatus?: string;
  lastResult?: string;
  nextRun?: number;
}

const BRIDGE = 'http://127.0.0.1:8765';
const TASKS_POLL_INTERVAL_MS = 5000;

const SCHEDULE_TYPE_OPTIONS = [
  { value: 'daily' as const, label: '每天' },
  { value: 'interval' as const, label: '每隔' },
];

/**
 * Build a `/api/tasks` URL that always carries the selected profile.
 *
 * Query params already present in `path` and any `params` entries are kept;
 * `profile` is written last so a caller cannot accidentally override it.
 * Dynamic row actions use the same helper with their own path so every request
 * this modal makes is profile-scoped.
 */
export function tasksUrl(
  path: string,
  profileId: string,
  params: Record<string, string | number | undefined | null> = {}
): string {
  const queryIndex = path.indexOf('?');
  const pathname = queryIndex === -1 ? path : path.slice(0, queryIndex);
  const search = new URLSearchParams(
    queryIndex === -1 ? '' : path.slice(queryIndex + 1)
  );
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    search.set(key, String(value));
  }
  search.set('profile', profileId);
  return `${pathname}?${search.toString()}`;
}

/** Tasks are stored together with the profile they were fetched for. */
interface TaskListState {
  profileId: string;
  items: Task[];
}

interface MutationContext {
  profileId: string;
  epoch: number;
  seq: number;
}

export const ScheduledTasksModal: React.FC = () => {
  const { isTasksOpen, setTasksOpen } = useUIStore();
  const currentProfileId =
    useProfileStore((state) => state.currentProfileId) || DEFAULT_PROFILE_ID;

  const [taskList, setTaskList] = useState<TaskListState>(() => ({
    profileId: useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID,
    items: [],
  }));
  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [scheduleType, setScheduleType] = useState<'interval' | 'daily'>('daily');
  const [intervalMinutes, setIntervalMinutes] = useState(60);
  const [time, setTime] = useState('09:00');
  const [workspacePath, setWorkspacePath] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Stale-response guards. `profileEpoch` changes on every selected-profile
  // change (and on unmount), invalidating everything captured under the old
  // epoch. `requestSeq` lets a newer list refresh supersede an older in-flight
  // one even within the same profile; `actionSeq` does the same for mutations.
  const profileEpochRef = useRef(0);
  const requestSeqRef = useRef(0);
  const actionSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const previousProfileRef = useRef(currentProfileId);

  const isCurrentProfile = useCallback((profileId: string, epoch: number) => {
    if (!mountedRef.current || epoch !== profileEpochRef.current) return false;
    const selected =
      useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID;
    return selected === profileId;
  }, []);

  const refresh = useCallback(async () => {
    const profileId =
      useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID;
    const epoch = profileEpochRef.current;
    const seq = ++requestSeqRef.current;
    try {
      const res = await coreFetch(`${BRIDGE}${tasksUrl('/api/tasks', profileId)}`, {
        cache: 'no-store',
      });
      const data = await res.json();
      // Discard if the profile changed (quick A/B/A must not let a pre-B A
      // response win) or if a newer refresh was launched after this one.
      if (!isCurrentProfile(profileId, epoch)) return;
      if (seq !== requestSeqRef.current) return;
      setTaskList({
        profileId,
        items: Array.isArray(data?.tasks) ? data.tasks : [],
      });
    } catch {
      // Polling retries; never surface another profile's failure.
    }
  }, [isCurrentProfile]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      profileEpochRef.current += 1;
      requestSeqRef.current += 1;
      actionSeqRef.current += 1;
    };
  }, []);

  // Bump the stale guards at the exact moment the selection changes, before
  // React commits, so a quick A -> B -> A cannot let a pre-B A response be
  // applied when the selection is A again. The effect below performs the UI
  // reset/rehydration once the new selection has rendered.
  useEffect(() => {
    return useProfileStore.subscribe((state, previous) => {
      const next = state.currentProfileId || DEFAULT_PROFILE_ID;
      const prev = previous.currentProfileId || DEFAULT_PROFILE_ID;
      if (next === prev) return;
      profileEpochRef.current += 1;
      requestSeqRef.current += 1;
      actionSeqRef.current += 1;
    });
  }, []);

  // A selected profile is the identity of this task list. Clear the previous
  // profile's tasks and transient UI synchronously (this effect is declared
  // before the load effect, which then fetches the new profile's tasks).
  useEffect(() => {
    if (previousProfileRef.current === currentProfileId) return;
    previousProfileRef.current = currentProfileId;
    profileEpochRef.current += 1;
    requestSeqRef.current += 1;
    actionSeqRef.current += 1;

    // Drop another profile's rows, drafts, pending action and stale status /
    // error text. There are no nested menus or edit dialogs in this modal; its
    // create form is the transient editor and is cleared as well.
    setTaskList({ profileId: currentProfileId, items: [] });
    setName('');
    setPrompt('');
    setScheduleType('daily');
    setIntervalMinutes(60);
    setTime('09:00');
    setWorkspacePath('');
    setBusy(false);
    setError(null);
  }, [currentProfileId]);

  useEffect(() => {
    if (!isTasksOpen) return;
    void refresh();
    const timer = setInterval(() => {
      void refresh();
    }, TASKS_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [isTasksOpen, currentProfileId, refresh]);

  // Render-time guard: even before the reset effect runs, never show rows that
  // were fetched for a different profile.
  const tasks = taskList.profileId === currentProfileId ? taskList.items : [];

  useEffect(() => {
    if (!isTasksOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        setTasksOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isTasksOpen, setTasksOpen]);

  if (!isTasksOpen) return null;

  const beginAction = (): MutationContext => {
    const profileId =
      useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID;
    return {
      profileId,
      epoch: profileEpochRef.current,
      seq: ++actionSeqRef.current,
    };
  };

  const isCurrentAction = (ctx: MutationContext) =>
    ctx.seq === actionSeqRef.current &&
    isCurrentProfile(ctx.profileId, ctx.epoch);

  const createTask = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!name.trim() || !prompt.trim()) return;
    const ctx = beginAction();
    setBusy(true);
    setError(null);
    try {
      const res = await coreFetch(
        `${BRIDGE}${tasksUrl('/api/tasks', ctx.profileId)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: name.trim(),
            prompt: prompt.trim(),
            scheduleType,
            intervalMinutes,
            time,
            workspacePath: workspacePath.trim(),
            enabled: true,
          }),
        }
      );
      const data = await res.json().catch(() => null);
      // The profile may have changed while the POST was in flight: discard its
      // result instead of mutating the new profile's form/error/status.
      if (!isCurrentAction(ctx)) return;
      if (!res.ok || data?.error) throw new Error(data?.error || '创建失败');
      setName('');
      setPrompt('');
      await refresh();
    } catch (err: any) {
      if (!isCurrentAction(ctx)) return;
      setError(err?.message || '创建失败');
    } finally {
      if (isCurrentAction(ctx)) setBusy(false);
    }
  };

  const updateTask = async (task: Task, updates: Partial<Task>) => {
    const ctx = beginAction();
    try {
      const res = await coreFetch(
        `${BRIDGE}${tasksUrl('/api/tasks', ctx.profileId)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...task, ...updates, id: task.id }),
        }
      );
      if (!isCurrentAction(ctx)) return;
      if (!res.ok) return;
      await refresh();
    } catch {
      // The next poll reconciles; never leak a stale profile's failure.
    } finally {
      if (isCurrentAction(ctx)) setBusy(false);
    }
  };

  const runNow = async (task: Task) => {
    const ctx = beginAction();
    setBusy(true);
    try {
      await coreFetch(
        `${BRIDGE}${tasksUrl(
          `/api/tasks/${encodeURIComponent(task.id)}/run`,
          ctx.profileId
        )}`,
        { method: 'POST' }
      );
      if (!isCurrentAction(ctx)) return;
      await refresh();
    } finally {
      if (isCurrentAction(ctx)) setBusy(false);
    }
  };

  const removeTask = async (task: Task) => {
    const ctx = beginAction();
    try {
      const res = await coreFetch(
        `${BRIDGE}${tasksUrl(
          `/api/tasks/${encodeURIComponent(task.id)}`,
          ctx.profileId
        )}`,
        { method: 'DELETE' }
      );
      if (!isCurrentAction(ctx)) return;
      if (!res.ok) return;
      await refresh();
    } catch {
      // The next poll reconciles; never leak a stale profile's failure.
    } finally {
      if (isCurrentAction(ctx)) setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[120] flex items-center justify-center font-body select-none animate-in fade-in duration-150">
      <div className="absolute inset-0 bg-slate-900/25 backdrop-blur-md" onClick={() => setTasksOpen(false)} />
      <div className="relative z-50 w-[720px] max-w-[94vw] max-h-[86vh] overflow-hidden liquid-glass-extreme rounded-3xl border border-white/80 shadow-2xl flex flex-col ios-modal-spring">
        <header className="px-6 py-4 border-b border-white/60 flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2">
            <span className="material-symbols-outlined text-blue-600 text-[20px]">schedule</span>
            <h2 className="text-sm font-bold text-slate-800">定时任务</h2>
            <span className="text-[10px] text-slate-400">后台自动运行 Cortex 指令</span>
          </div>
          <button
            onClick={() => setTasksOpen(false)}
            className="w-7 h-7 rounded-full hover:bg-white/70 text-slate-500 flex items-center justify-center"
          >
            <span className="material-symbols-outlined text-[17px]">close</span>
          </button>
        </header>

        <div className="flex-1 overflow-y-auto no-scrollbar p-6 space-y-5">
          <form onSubmit={createTask} className="rounded-2xl bg-white/60 border border-white/80 p-4 space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="任务名称"
                className="bg-white/80 border border-slate-200 rounded-xl px-3 py-2 text-xs outline-none focus:ring-2 focus:ring-blue-500/30"
              />
              <div className="flex items-center gap-2">
                <SelectMenu
                  value={scheduleType}
                  options={SCHEDULE_TYPE_OPTIONS}
                  onChange={(value) => setScheduleType(value)}
                  ariaLabel="计划类型"
                  className="w-auto shrink-0 bg-white/80 border border-slate-200 rounded-xl px-2 py-2 text-xs"
                />
                {scheduleType === 'daily' ? (
                  <input
                    type="time"
                    value={time}
                    onChange={(e) => setTime(e.target.value)}
                    className="bg-white/80 border border-slate-200 rounded-xl px-2 py-2 text-xs"
                  />
                ) : (
                  <div className="flex items-center gap-1">
                    <input
                      type="number"
                      min={1}
                      value={intervalMinutes}
                      onChange={(e) => setIntervalMinutes(Number(e.target.value))}
                      className="w-20 bg-white/80 border border-slate-200 rounded-xl px-2 py-2 text-xs"
                    />
                    <span className="text-[11px] text-slate-500">分钟</span>
                  </div>
                )}
              </div>
            </div>
            <textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="要执行的指令，例如：检查项目测试并总结失败原因"
              rows={3}
              className="w-full bg-white/80 border border-slate-200 rounded-xl px-3 py-2 text-xs outline-none focus:ring-2 focus:ring-blue-500/30 resize-none"
            />
            <div className="flex items-center gap-2">
              <input
                value={workspacePath}
                onChange={(e) => setWorkspacePath(e.target.value)}
                placeholder="工作区路径（可选，默认当前工作区）"
                className="flex-1 bg-white/80 border border-slate-200 rounded-xl px-3 py-2 text-xs outline-none focus:ring-2 focus:ring-blue-500/30"
              />
              <button
                disabled={busy || !name.trim() || !prompt.trim()}
                className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold disabled:opacity-40"
              >
                创建任务
              </button>
            </div>
            {error && <p className="text-[11px] text-rose-500">{error}</p>}
          </form>

          <div className="space-y-2">
            {tasks.length === 0 ? (
              <div className="text-center text-xs text-slate-400 py-8">暂无定时任务</div>
            ) : (
              tasks.map((task) => (
                <div key={task.id} className="rounded-2xl bg-white/60 border border-white/80 p-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h4 className="text-xs font-bold text-slate-800 flex items-center gap-2">
                        {task.name}
                        <span className={`text-[9px] px-1.5 py-0.2 rounded-full ${task.enabled ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-200 text-slate-500'}`}>
                          {task.enabled ? '已启用' : '已停用'}
                        </span>
                        {task.running && <span className="text-[9px] text-blue-600">运行中...</span>}
                      </h4>
                      <p className="text-[11px] text-slate-500 mt-1 line-clamp-2 whitespace-pre-wrap">{task.prompt}</p>
                      <div className="flex flex-wrap gap-3 mt-2 text-[10px] text-slate-400 font-mono">
                        <span>{task.scheduleType === 'daily' ? `每天 ${task.time}` : `每 ${task.intervalMinutes} 分钟`}</span>
                        {task.nextRun && <span>下次: {new Date(task.nextRun).toLocaleString()}</span>}
                        {task.lastRun && <span>上次: {new Date(task.lastRun).toLocaleString()} ({task.lastStatus || '—'})</span>}
                      </div>
                      {task.lastResult && (
                        <pre className="mt-2 max-h-24 overflow-y-auto no-scrollbar rounded-xl bg-slate-900 text-slate-200 text-[10px] p-2 whitespace-pre-wrap font-mono">
                          {task.lastResult}
                        </pre>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        onClick={() => void runNow(task)}
                        disabled={busy || task.running}
                        className="px-2.5 py-1 rounded-lg bg-blue-50 text-blue-600 text-[10px] font-semibold disabled:opacity-40"
                      >
                        立即运行
                      </button>
                      <button
                        onClick={() => void updateTask(task, { enabled: !task.enabled })}
                        className="px-2.5 py-1 rounded-lg bg-white text-slate-600 text-[10px] font-semibold border border-slate-200"
                      >
                        {task.enabled ? '停用' : '启用'}
                      </button>
                      <button
                        onClick={() => void removeTask(task)}
                        className="w-7 h-7 rounded-lg hover:bg-rose-50 text-slate-400 hover:text-rose-500 flex items-center justify-center"
                        title="删除任务"
                      >
                        <span className="material-symbols-outlined text-[15px]">delete</span>
                      </button>
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

export default ScheduledTasksModal;
