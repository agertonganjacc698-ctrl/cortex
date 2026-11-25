import { useEffect, useRef, useState, type FormEvent } from 'react';
import { workbenchError } from '../../lib/workbench';
import {
  ROOM_WORKFLOW_GOAL_MAX,
  cancelRoomWorkflow,
  normalizeRoomWorkflowFeed,
  normalizeRoomWorkflowProposal,
  proposeRoomWorkflow,
  readRoomWorkflows,
  roomWorkflowExpiresLabel,
  roomWorkflowParticipantName,
  roomWorkflowPollApplies,
  roomWorkflowPollDelay,
  startRoomWorkflow,
  type RoomWorkflow,
  type RoomWorkflowFeed,
  type RoomWorkflowParticipant,
  type RoomWorkflowProposal,
} from '../../lib/room-staged-workflows';
import {
  STAGED_STAGE_STATUS_META,
  STAGED_TASK_STATUS_META,
  STAGED_WORKFLOW_STATUS_META,
  stagedUpdatedAtLabel,
  stagedVersionLabel,
} from '../workspace/stagedWorkflow';

const sectionClass = 'space-y-3 border-t border-slate-200 pt-4';
const field = 'w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm outline-blue-500';
const primary = 'rounded-lg bg-blue-600 px-3 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-45';
const secondary = 'rounded-lg px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-45';
const chip = 'shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-semibold';

function memberLabel(participants: RoomWorkflowParticipant[], profileId: string | undefined) {
  return roomWorkflowParticipantName(participants, profileId);
}

/** One project must map to one identity regardless of separator or slash style. */
function canonicalWorkspacePath(workspacePath: string | null) {
  if (!workspacePath) return '';
  const normalized = workspacePath.replace(/\\/g, '/').replace(/\/+$/, '');
  return normalized || '/';
}

/** Basename of the active project path, for display only. */
function workspaceName(workspacePath: string | null) {
  const canonical = canonicalWorkspacePath(workspacePath);
  if (!canonical || canonical === '/') return canonical;
  return canonical.split('/').pop() || canonical;
}

/**
 * State and React key for the staged subgroup. Including the canonical
 * workspace path keeps one project's feed, errors and plan from leaking
 * into another project's view.
 */
export function roomStagedWorkflowKey(profile: string, room: string, workspacePath: string | null) {
  return JSON.stringify([profile, room, canonicalWorkspacePath(workspacePath)]);
}

function WorkflowCard({ workflow, participants, readOnly, busy, onCancel }: {
  workflow: RoomWorkflow;
  participants: RoomWorkflowParticipant[];
  readOnly: boolean;
  busy: boolean;
  onCancel: (id: string) => void;
}) {
  const status = STAGED_WORKFLOW_STATUS_META[workflow.status];
  return (
    <article aria-label={`群阶段协作 ${workflow.title || workflow.id}`}
      className="space-y-2 rounded-xl border border-slate-200/80 bg-white/70 p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className={`${chip} ${status.tone}`}>{status.label}</span>
            <h4 className="truncate text-sm font-semibold text-slate-900" title={workflow.title}>
              {workflow.title || workflow.id}
            </h4>
          </div>
          <p className="mt-1 font-mono text-[10px] text-slate-500">
            <time dateTime={workflow.updatedAt}>{stagedUpdatedAtLabel(workflow.updatedAt)}</time>
          </p>
        </div>
        {!readOnly && workflow.status === 'RUNNING' && (
          <button type="button" className={secondary} disabled={busy} onClick={() => onCancel(workflow.id)}>
            停止协作
          </button>
        )}
      </div>
      {workflow.stages.map((stage) => {
        const stageStatus = STAGED_STAGE_STATUS_META[stage.status];
        return (
          <div key={stage.id} className="space-y-1 border-t border-slate-200/70 pt-2">
            <div className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate text-xs font-medium text-slate-800" title={stage.label || stage.id}>
                {stage.label || stage.id}
              </span>
              <span className={`${chip} ${stageStatus.tone}`}>{stageStatus.label}</span>
            </div>
            {stage.tasks.map((task) => {
              const taskStatus = STAGED_TASK_STATUS_META[task.status];
              const worker = memberLabel(participants, task.workerProfileId);
              const reviewer = memberLabel(participants, task.reviewerProfileId);
              return (
                <div key={task.id} className="rounded-lg bg-white/80 px-2 py-1.5 ring-1 ring-slate-200/70">
                  <div className="flex items-start justify-between gap-2">
                    <span className="min-w-0">
                      <span className="block truncate text-xs font-medium text-slate-800" title={task.title || task.id}>
                        {task.title || task.id}
                      </span>
                    </span>
                    <span className={`${chip} ${taskStatus.tone}`}>{taskStatus.label}</span>
                  </div>
                  {(worker || reviewer) && (
                    <p className="mt-0.5 text-[11px] text-slate-600">
                      {[worker && `${worker} 执行`, reviewer && `${reviewer} 审核`].filter(Boolean).join(' · ')}
                    </p>
                  )}
                  <p className="mt-0.5 text-[11px] text-slate-600">
                    {task.required ? '必需' : '可选'} · 尝试 {task.attempts} 次
                  </p>
                  {task.note && (
                    <p className="whitespace-pre-wrap break-words text-[11px] text-slate-600">{task.note}</p>
                  )}
                  <p className="break-words text-[11px] text-slate-600">
                    输入：{task.inputs.length > 0
                      ? <span className="font-mono text-slate-800">{task.inputs.map(stagedVersionLabel).join('、')}</span>
                      : '无'}
                  </p>
                  <p className="break-words text-[11px] text-slate-600">
                    {task.status === 'VERIFIED' ? '产出' : '目标产物'}：
                    <span className="font-mono text-slate-800">{stagedVersionLabel(task.output)}</span>
                  </p>
                </div>
              );
            })}
            {!stage.tasks.length && <p className="text-[11px] text-slate-500">此阶段没有任务。</p>}
          </div>
        );
      })}
      {workflow.artifacts.length > 0 && (
        <p className="break-words border-t border-slate-200/70 pt-2 text-[11px] text-slate-600">
          已验证产物：
          <span className="font-mono text-slate-800">{workflow.artifacts.map(stagedVersionLabel).join('、')}</span>
        </p>
      )}
    </article>
  );
}

/**
 * Opt-in staged collaboration inside a Bots group. The task panel renders it
 * below the existing group-task list; ordinary group chat is untouched.
 *
 * Polling is active only while this panel is mounted and the window is visible.
 * Starting work is a separate, explicit confirmation of the bounded preview;
 * the server revalidates room membership, project and Profile grants.
 */
export function RoomStagedWorkflows({ profile, room, workspacePath, readOnly, projectRequired }: {
  profile: string;
  room: string;
  workspacePath: string | null;
  readOnly: boolean;
  projectRequired: boolean;
}) {
  const scopeKey = roomStagedWorkflowKey(profile, room, workspacePath);
  const [feed, setFeed] = useState<{ key: string; data: RoomWorkflowFeed } | null>(null);
  const [feedError, setFeedError] = useState<{ key: string; message: string } | null>(null);
  const [proposal, setProposal] = useState<{ key: string; data: RoomWorkflowProposal } | null>(null);
  const [goal, setGoal] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const mutationPending = useRef(false);
  const mutationEpoch = useRef(0);
  const pollTicket = useRef(0);

  const data = feed && feed.key === scopeKey ? feed.data : null;
  const readError = feedError && feedError.key === scopeKey ? feedError.message : '';
  const activeProposal = proposal && proposal.key === scopeKey ? proposal.data : null;

  useEffect(() => {
    if (!workspacePath) return undefined;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight: AbortController | null = null;
    let failures = 0;
    const isVisible = () => document.visibilityState !== 'hidden';

    function schedule() {
      clearTimeout(timer);
      if (disposed || !isVisible()) return;
      timer = setTimeout(() => { void reload(); }, roomWorkflowPollDelay(failures));
    }

    async function reload() {
      if (disposed || inFlight || mutationPending.current || !isVisible()) {
        schedule();
        return;
      }
      const request = new AbortController();
      inFlight = request;
      const ticket = ++pollTicket.current;
      const epoch = mutationEpoch.current;
      try {
        const payload = await readRoomWorkflows(profile, room, request.signal);
        const next = normalizeRoomWorkflowFeed(payload);
        if (!next) throw new Error('群阶段协作状态响应无效。');
        if (disposed || request.signal.aborted) return;
        if (roomWorkflowPollApplies(ticket, pollTicket.current, epoch, mutationEpoch.current)) {
          failures = 0;
          setFeed({ key: scopeKey, data: next });
          setFeedError(null);
        }
      } catch (reason) {
        if (disposed || request.signal.aborted) return;
        if (roomWorkflowPollApplies(ticket, pollTicket.current, epoch, mutationEpoch.current)) {
          failures += 1;
          setFeedError({ key: scopeKey, message: workbenchError(reason) });
        }
      } finally {
        if (inFlight === request) inFlight = null;
        schedule();
      }
    }

    function wake() {
      if (!isVisible()) {
        clearTimeout(timer);
        inFlight?.abort();
        return;
      }
      clearTimeout(timer);
      if (!inFlight) void reload();
    }

    void reload();
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('focus', wake);
    return () => {
      disposed = true;
      clearTimeout(timer);
      inFlight?.abort();
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('focus', wake);
    };
  }, [profile, room, workspacePath, scopeKey]);

  async function mutate<T>(action: () => Promise<T>): Promise<T | null> {
    if (mutationPending.current) return null;
    mutationPending.current = true;
    mutationEpoch.current += 1;
    setBusy(true);
    setError('');
    try {
      const result = await action();
      mutationEpoch.current += 1;
      return result;
    } catch (reason) {
      setError(workbenchError(reason));
      return null;
    } finally {
      mutationPending.current = false;
      setBusy(false);
    }
  }

  async function submitGoal(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = goal.trim();
    if (!text) {
      setError('请输入协作目标。');
      return;
    }
    const payload = await mutate(() => proposeRoomWorkflow(profile, room, text));
    if (!payload) return;
    const next = normalizeRoomWorkflowProposal(payload);
    if (!next) {
      setError('协作计划响应无效，请重试。');
      return;
    }
    setProposal({ key: scopeKey, data: next });
    setNotice('');
  }

  async function confirmStart() {
    if (!activeProposal) return;
    const result = await mutate(() => startRoomWorkflow(profile, room, activeProposal.token));
    if (!result) return;
    setProposal(null);
    setGoal('');
    setNotice('协作已开始，正在执行；只有已验证的版本号会显示在这里。');
  }

  async function stop(id: string) {
    const result = await mutate(() => cancelRoomWorkflow(profile, room, id));
    if (result) setNotice('已请求停止该阶段协作。');
  }

  return (
    <section aria-label="阶段协作" className={sectionClass}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-base font-semibold text-slate-900">阶段协作</h3>
          <p className="mt-1 text-xs text-slate-600">
            主 Agent 制定版本化计划，成员 Profile 无工具执行，独立审核后只显示已验证的版本号。
          </p>
          {workspacePath && (
            <p className="mt-1 text-xs text-slate-600">当前项目：{workspaceName(workspacePath)}</p>
          )}
        </div>
      </div>

      {readOnly && <p className="text-sm text-slate-600">此群已解散，可查看阶段协作历史。</p>}
      {!readOnly && !workspacePath && (
        <p className="text-sm text-slate-700">
          {projectRequired ? '先在群设置中选择一个项目。' : '群聊需先绑定项目后才能使用阶段协作。'}
        </p>
      )}

      {!readOnly && workspacePath && data?.canPropose && !activeProposal && (
        <form onSubmit={(event) => void submitGoal(event)} className="space-y-2">
          <label className="grid gap-1 text-xs font-medium">
            协作目标
            <textarea
              aria-label="阶段协作目标"
              className={field}
              name="goal"
              rows={3}
              required
              maxLength={ROOM_WORKFLOW_GOAL_MAX}
              value={goal}
              onChange={(event) => setGoal(event.target.value)}
              placeholder="描述要产出的数据或文档，例如：整理这份样本，抽取关键字段并复核。"
            />
          </label>
          <div className="flex items-center gap-2">
            <button className={primary} disabled={busy || !goal.trim()}>生成协作计划</button>
            <span className="text-[10px] text-slate-500">{goal.length}/{ROOM_WORKFLOW_GOAL_MAX}</span>
          </div>
        </form>
      )}
      {!readOnly && workspacePath && !data?.canPropose && data?.notice && (
        <p className="text-xs text-slate-600">{data.notice}</p>
      )}

      {activeProposal && (
        <div className="space-y-2 rounded-xl border border-blue-200 bg-blue-50/60 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-blue-900">待确认的协作计划</span>
            <span className="text-[10px] text-blue-800">{roomWorkflowExpiresLabel(activeProposal.expiresAt)}</span>
          </div>
          <p className="text-sm font-semibold text-slate-900">{activeProposal.workflow.title}</p>
          <p className="text-[11px] text-slate-600">
            参与成员：{activeProposal.participants.map((entry) => entry.name).join('、')}
          </p>
          {activeProposal.workflow.stages.map((stage) => (
            <div key={stage.id} className="space-y-1">
              <p className="text-xs font-medium text-slate-800">{stage.label}</p>
              {stage.tasks.map((task) => (
                <div key={task.id} className="rounded-lg bg-white/80 px-2 py-1.5 text-[11px] text-slate-700 ring-1 ring-blue-100">
                  <p className="font-medium">{task.title}</p>
                  <p className="text-slate-600">
                    {task.worker.name} 执行 · {task.reviewer.name} 审核 · {task.required ? '必需' : '可选'}
                  </p>
                  <p className="break-words text-slate-600">
                    输入：{task.inputs.length > 0
                      ? <span className="font-mono">{task.inputs.map(stagedVersionLabel).join('、')}</span>
                      : '无'}
                  </p>
                  <p className="break-words text-slate-600">
                    目标产物：<span className="font-mono">{stagedVersionLabel(task.output)}</span>
                  </p>
                </div>
              ))}
            </div>
          ))}
          <p className="text-[11px] text-slate-600">
            确认后才会开始调用成员 Profile；不会展示计划内容或产物值。
          </p>
          <div className="flex items-center gap-2">
            <button type="button" className={primary} disabled={busy} onClick={() => void confirmStart()}>
              确认并开始
            </button>
            <button type="button" className={secondary} disabled={busy} onClick={() => { setProposal(null); setError(''); }}>
              取消
            </button>
          </div>
        </div>
      )}

      {(error || readError) && <p role="alert" className="text-sm text-rose-700">{error || readError}</p>}
      {notice && <p role="status" className="text-xs text-slate-600">{notice}</p>}
      {workspacePath && !data && !readError && <p role="status" className="text-xs text-slate-600">读取阶段协作…</p>}

      {data?.workflows.map((workflow) => (
        <WorkflowCard key={workflow.id} workflow={workflow} participants={data.participants}
          readOnly={readOnly} busy={busy} onCancel={(id) => void stop(id)} />
      ))}
      {data && data.workflows.length === 0 && !activeProposal && (
        <p className="text-sm text-slate-600">还没有阶段协作。</p>
      )}
    </section>
  );
}
