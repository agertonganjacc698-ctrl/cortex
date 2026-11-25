import { useEffect, useRef, useState, type FormEvent } from 'react';
import { changeRoomTask, readRoomTasks, roomTaskImageUrl, type AgentChoice, type RoomTask, type TaskMember, type TaskStatus } from '../../lib/capabilities';
import { workbenchError } from '../../lib/workbench';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { SelectMenu } from '../layout/SelectMenu';
import { GeneratedImageView } from '../workspace/GeneratedImageView';
import { RoomStagedWorkflows, roomStagedWorkflowKey } from './RoomStagedWorkflows';

const field = 'w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm outline-blue-500';
const primary = 'rounded-lg bg-blue-600 px-3 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-45';
const secondary = 'rounded-lg px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-45';
const statusText: Record<TaskStatus, string> = {
  pending: '待分配', running: '执行中', review: '待验收',
  completed: '已通过', returned: '已退回', failed: '执行失败', cancelled: '已停止',
};

type TaskChange = (body: object) => Promise<boolean>;

// --- pure task confirmation policy (no React or network dependencies) ---
// Kept dependency-free so scripts/test-bots-tasks.mjs can transpile and test
// the exact production policy without a DOM.
export interface TaskAssignment {
  taskId: string;
  status: TaskStatus;
  cwd: string;
  botId: string;
  botName: string;
  agentId?: string;
  agentName?: string;
}

const startableStatuses: TaskStatus[] = ['pending', 'failed', 'returned', 'cancelled'];

export function taskCanStart(status: TaskStatus) {
  return startableStatuses.includes(status);
}

export function freezeTaskAssignment(task: RoomTask, member: TaskMember | undefined, agent: AgentChoice | undefined): TaskAssignment | null {
  if (!taskCanStart(task.status) || !member) return null;
  if (task.kind === 'delegate') {
    const chosen = member.agents.find((value) => value.id === agent?.id);
    if (!chosen) return null;
    return {
      taskId: task.id, status: task.status, cwd: task.cwd,
      botId: member.id, botName: member.name || member.id,
      agentId: chosen.id, agentName: chosen.name,
    };
  }
  if (!member.imageReady) return null;
  return { taskId: task.id, status: task.status, cwd: task.cwd, botId: member.id, botName: member.name || member.id };
}

export function assignmentIssue(task: RoomTask, members: TaskMember[], assignment: TaskAssignment) {
  if (task.id !== assignment.taskId) return '任务已变化，请重新选择后再执行。';
  if (task.cwd !== assignment.cwd) return '任务项目已变化，请重新选择后再执行。';
  if (task.status !== assignment.status || !taskCanStart(task.status)) {
    return '任务状态已变化，请重新确认任务后再执行。';
  }
  const member = members.find((value) => value.id === assignment.botId);
  if (!member) return '所选成员已不在当前群聊，请重新选择后再执行。';
  if (task.kind === 'delegate') {
    if (!member.agents.some((value) => value.id === assignment.agentId)) {
      return '所选外部 Agent 已不可用，请重新选择后再执行。';
    }
  } else if (!member.imageReady) {
    return '所选成员的生图配置已不可用，请重新选择后再执行。';
  }
  return '';
}

export function taskStartBody(assignment: TaskAssignment) {
  return {
    action: 'start', id: assignment.taskId, botId: assignment.botId,
    ...(assignment.agentId ? { agentId: assignment.agentId } : {}),
  };
}

export function applyTaskResult(data: { tasks: RoomTask[]; members: TaskMember[] } | null, task: RoomTask) {
  if (!data) return data;
  const exists = data.tasks.some(({ id }) => id === task.id);
  return { ...data, tasks: exists ? data.tasks.map((item) => item.id === task.id ? task : item) : [task, ...data.tasks] };
}

export function pollResponseApplies(startedTicket: number, latestTicket: number, startedEpoch: number, currentEpoch: number) {
  return startedTicket === latestTicket && startedEpoch === currentEpoch;
}
// --- end pure task confirmation policy ---

export function RoomTasksPanel({ profile, room, workspacePath, readOnly, projectRequired }: {
  profile: string; room: string; workspacePath: string | null; readOnly: boolean; projectRequired: boolean;
}) {
  const projects = useWorkspaceStore((state) => state.projects);
  const viableProjects = projects.filter((project) => project.folderPath);
  const [data, setData] = useState<{ tasks: RoomTask[]; members: TaskMember[] } | null>(null);
  const [creating, setCreating] = useState(false);
  const [kind, setKind] = useState<RoomTask['kind']>('delegate');
  const [project, setProject] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [readError, setReadError] = useState('');
  const mutationPending = useRef(false);
  const mutationEpoch = useRef(0);
  const pollTicket = useRef(0);
  const currentProject = viableProjects.find((value) => value.id === project) || viableProjects[0];
  const directory = workspacePath || (!projectRequired ? currentProject?.folderPath : null);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function reload() {
      if (mutationPending.current) {
        timer = setTimeout(reload, 1300);
        return;
      }
      const ticket = ++pollTicket.current;
      const epoch = mutationEpoch.current;
      try {
        const snapshot = await readRoomTasks(profile, room, controller.signal);
        if (!controller.signal.aborted && pollResponseApplies(ticket, pollTicket.current, epoch, mutationEpoch.current)) {
          setData(snapshot);
          setReadError('');
        }
      } catch (reason) {
        if (!controller.signal.aborted && pollResponseApplies(ticket, pollTicket.current, epoch, mutationEpoch.current)) {
          setReadError(workbenchError(reason));
        }
      }
      if (!controller.signal.aborted) timer = setTimeout(reload, 1300);
    }
    void reload();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [profile, room]);

  async function change(body: object) {
    if (mutationPending.current) return false;
    mutationPending.current = true;
    mutationEpoch.current += 1;
    setBusy(true);
    setError('');
    try {
      const task = await changeRoomTask(profile, room, body);
      mutationEpoch.current += 1;
      setData((previous) => applyTaskResult(previous, task));
      return true;
    } catch (reason) {
      setError(workbenchError(reason));
      return false;
    } finally {
      mutationPending.current = false;
      setBusy(false);
    }
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    if (directory && await change({
      action: 'create', kind, workspacePath: directory,
      title: fields.get('title'), prompt: fields.get('prompt'),
    })) setCreating(false);
  }

  return <section aria-label="群任务" className="flex-1 min-h-0 overflow-y-auto px-5 py-4">
    <div className="mx-auto max-w-3xl space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold text-slate-900">群任务</h3>
          <p className="mt-1 text-xs text-slate-600">{readOnly ? '历史执行记录和结果' : '成员的执行进度、文件变更和结果会回到这个群。'}</p>
        </div>
        {!readOnly && <button className={primary} disabled={!directory} type="button" aria-expanded={creating} onClick={() => setCreating(!creating)}>
          {creating ? '收起新建' : '新建群任务'}
        </button>}
      </div>
      {!readOnly && !directory && <p className="text-sm text-slate-700">
        {projectRequired ? '先在群设置中选择一个项目。' : '请先在工作台添加一个项目目录。'}
      </p>}
      {creating && !readOnly && <form onSubmit={(event) => void create(event)} className="space-y-3 border-y border-slate-200 py-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <p className="text-xs font-medium">任务类型</p>
            <SelectMenu value={kind} ariaLabel="任务类型" onChange={(value) => setKind(value as RoomTask['kind'])}
              options={[{ value: 'delegate', label: '外派给 Agent' }, { value: 'image', label: '生成图片' }]} />
          </div>
          {!workspacePath && <div className="space-y-1">
            <p className="text-xs font-medium">项目</p>
            <SelectMenu value={currentProject?.id || ''} ariaLabel="群任务项目" onChange={setProject}
              options={viableProjects.map(({ id, name }) => ({ value: id, label: name }))} />
          </div>}
        </div>
        <label className="grid gap-1 text-xs font-medium">任务标题<input name="title" className={field} required maxLength={100} /></label>
        <label className="grid gap-1 text-xs font-medium">交付要求<textarea name="prompt" className={field} required maxLength={8000} rows={3} /></label>
        <button disabled={busy || !directory} className={primary}>创建任务</button>
      </form>}
      {(error || readError) && <p role="alert" className="text-sm text-rose-700">{error || readError}</p>}
      {!data && !readError && <p role="status" className="text-xs text-slate-600">读取群任务…</p>}
      {data?.tasks.length === 0 && !creating && <p className="text-sm text-slate-600">还没有群任务。</p>}
      {data?.tasks.map((task) => <TaskRow key={task.id} profile={profile} room={room} task={task}
        members={data.members} busy={busy} change={change} readOnly={readOnly} />)}
      <RoomStagedWorkflows key={roomStagedWorkflowKey(profile, room, workspacePath)}
        profile={profile} room={room} workspacePath={workspacePath}
        readOnly={readOnly} projectRequired={projectRequired} />
    </div>
  </section>;
}

function TaskRow({ task, members, profile, room, busy, change, readOnly }: {
  task: RoomTask; members: TaskMember[]; profile: string; room: string; busy: boolean; change: TaskChange; readOnly: boolean;
}) {
  const [memberChoice, setMemberChoice] = useState(task.botId || '');
  const [agentChoice, setAgentChoice] = useState(task.agentId || '');
  const [confirm, setConfirm] = useState<TaskAssignment | null>(null);
  const [notice, setNotice] = useState('');
  const eligible = members.filter((member) => task.kind === 'delegate' ? member.agents.length > 0 : member.imageReady);
  const member = eligible.find((value) => value.id === memberChoice) || eligible[0];
  const agent = member?.agents.find((value) => value.id === agentChoice) || member?.agents[0];
  const canStart = taskCanStart(task.status);

  function chooseMember(value: string) {
    setMemberChoice(value);
    setAgentChoice('');
    setConfirm(null);
    setNotice('');
  }

  function chooseAgent(value: string) {
    setAgentChoice(value);
    setConfirm(null);
    setNotice('');
  }

  function openConfirmation() {
    if (confirm) return;
    const frozen = freezeTaskAssignment(task, member, agent);
    if (!frozen) {
      setNotice('所选成员或外部 Agent 当前不可用，请重新选择。');
      return;
    }
    setNotice('');
    setConfirm(frozen);
  }

  async function submitConfirmation() {
    if (!confirm) return;
    const issue = assignmentIssue(task, members, confirm);
    if (issue) { setConfirm(null); setNotice(issue); return; }
    if (await change(taskStartBody(confirm))) setConfirm(null);
  }
  return <article className="space-y-3 border-t border-slate-200 pt-4">
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div>
        <h4 className="text-sm font-semibold text-slate-900">{task.title}</h4>
        <p className="mt-1 break-words text-xs text-slate-600" title={task.cwd}>
          {[task.projectName, task.botId, task.agentName].filter(Boolean).join(' · ')}
        </p>
      </div>
      <span className="rounded-md bg-slate-100 px-2 py-1 text-xs font-medium text-slate-700">{statusText[task.status]}</span>
    </div>
    <p className="whitespace-pre-wrap break-words text-sm text-slate-700">{task.prompt}</p>
    {task.error && <p className="break-words text-xs text-rose-700">{task.error}</p>}
    {task.output && <details open={task.status === 'review'} className="text-sm text-slate-700">
      <summary className="cursor-pointer font-medium">执行输出</summary>
      <p className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-words">{task.output}</p>
    </details>}
    {!!task.changedFiles?.length && <details className="text-xs text-slate-700">
      <summary className="cursor-pointer font-medium">执行期间变更 · {task.changedFiles.length} 个文件</summary>
      <ul className="mt-2 space-y-1">{task.changedFiles.map((file) => <li key={file} className="break-all">{file}</li>)}</ul>
    </details>}
    {task.image && <GeneratedImageView src={roomTaskImageUrl(profile, room, task.id) + '&v=' + encodeURIComponent(task.image.id)} label={task.title} />}
    {task.review && <p className="text-xs text-slate-700">{task.review}</p>}
    {notice && <p role="alert" className="text-xs text-rose-700">{notice}</p>}
    {!readOnly && canStart && (eligible.length > 0 ? <div className="flex flex-wrap items-center gap-2">
      <SelectMenu value={member?.id || ''} ariaLabel={`执行 ${task.title} 的成员`} onChange={chooseMember}
        options={eligible.map(({ id, name }) => ({ value: id, label: name || id }))} />
      {task.kind === 'delegate' && <SelectMenu value={agent?.id || ''} ariaLabel={`${task.title} 的外部 Agent`} onChange={chooseAgent}
        options={(member?.agents || []).map(({ id, name }) => ({ value: id, label: name }))} />}
      <button type="button" className={primary} disabled={busy || !member}
        onClick={openConfirmation}>分配并执行</button>
      {confirm && <div className="w-full space-y-2 rounded-lg bg-slate-100 p-3 text-xs text-slate-700">
        <p className="break-all">{task.kind === 'delegate'
          ? `${confirm.agentName || confirm.botName} 将在 ${confirm.cwd} 执行，授权范围为该项目。`
          : `${confirm.botName} 将按此要求生成图片。`}</p>
        <button type="button" disabled={busy} className={primary} onClick={() => void submitConfirmation()}>确认执行</button>
        <button type="button" className={secondary} onClick={() => { setConfirm(null); setNotice(''); }}>取消</button>
      </div>}
    </div> : <p className="text-xs text-slate-700">{task.kind === 'delegate' ? '请先在成员的 Profile 中授权外部 Agent。' : '请先在成员的 Profile 中配置生图模型和 Key。'}</p>)}
    {!readOnly && task.status === 'running' && <button type="button" className={secondary} disabled={busy}
      onClick={() => void change({ action: 'cancel', id: task.id })}>停止任务</button>}
    {!readOnly && task.status === 'review' && <div className="flex gap-2">
      <button type="button" className={primary} disabled={busy}
        onClick={() => void change({ action: 'review', id: task.id, accepted: true })}>通过验收</button>
      <button type="button" className={secondary} disabled={busy}
        onClick={() => void change({ action: 'review', id: task.id, accepted: false })}>退回任务</button>
    </div>}
  </article>;
}
