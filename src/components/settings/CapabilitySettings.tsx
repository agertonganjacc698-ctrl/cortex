import { coreFetch } from '../../lib/coreAuth';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  capabilitySettings, connectionAction, listConnections, saveCapabilitySettings, scanLocalConnections,
  type AgentConnection, type CapabilitySettings as Settings, type DetectedLocalAgent, type ImageProvider,
  type LocalDiskScan,
} from '../../lib/capabilities';
import { workbenchError } from '../../lib/workbench';
import { SelectMenu } from '../layout/SelectMenu';
import { useSettingsStore } from '../../store/useSettingsStore';

const field = 'rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-800 focus-visible:outline-blue-500';
const secondary = 'rounded-md px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50 focus-visible:outline-blue-500';
const primary = 'rounded-lg bg-blue-600 px-3 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50 focus-visible:outline-blue-500';
const title = 'text-sm font-semibold text-slate-900';
const hint = 'text-xs leading-relaxed text-slate-600';

const compactField = 'w-full rounded-lg border border-slate-200 bg-white/85 px-2.5 py-1.5 text-[11px] text-slate-700 outline-none focus:ring-2 focus:ring-blue-500/30';
const compactPrimary = 'inline-flex items-center justify-center gap-1 rounded-lg bg-blue-600 px-2.5 py-1.5 text-[10px] font-semibold text-white hover:bg-blue-500 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30';
const compactSecondary = 'inline-flex items-center justify-center gap-1 rounded-lg border border-slate-200 bg-white/70 px-2.5 py-1.5 text-[10px] font-semibold text-slate-600 hover:bg-white disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30';
const compactCard = 'rounded-xl border border-white/90 bg-white/55 p-2.5 shadow-2xs';

type ExternalTransport = 'acp' | 'codex' | 'claude-code';
type ConnectionView = AgentConnection & {
  transport: ExternalTransport;
  projects?: string[];
};

interface DraftConnection {
  id: string;
  name: string;
  transport: ExternalTransport;
  command: string;
  argsText: string;
  projectsText: string;
}

const transportOptions: Array<{ value: ExternalTransport; label: string }> = [
  { value: 'acp', label: 'ACP' },
  { value: 'codex', label: 'Codex' },
  { value: 'claude-code', label: 'Claude Code' },
];

const transportLabels: Record<ExternalTransport, string> = {
  acp: 'ACP',
  codex: 'Codex',
  'claude-code': 'Claude Code',
};

const detectedTemplates: Array<{
  preset: string;
  transport: ExternalTransport;
  label: string;
  icon: string;
  description: string;
  args?: string[];
}> = [
  {
    preset: 'codex',
    transport: 'codex',
    label: 'Codex',
    icon: 'terminal',
    description: '本机 Codex CLI',
  },
  {
    preset: 'claude-code',
    transport: 'claude-code',
    label: 'Claude Code',
    icon: 'smart_toy',
    description: '本机 Claude Code CLI',
  },
  {
    preset: 'dsh', transport: 'acp', label: 'DeepSeek Harness', icon: 'terminal',
    description: '本机 dsh CLI · ACP', args: ['--profile', 'acp'],
  },
  {
    preset: 'opencode', transport: 'acp', label: 'OpenCode', icon: 'terminal',
    description: '本机 OpenCode CLI · ACP', args: ['acp'],
  },
];

const connectionIdPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function isExternalTransport(value: unknown): value is ExternalTransport {
  return value === 'acp' || value === 'codex' || value === 'claude-code';
}

function normalizeConnections(raw: AgentConnection[]): ConnectionView[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((connection) => {
    const maybeProjects = (connection as AgentConnection & { projects?: unknown }).projects;
    return {
      ...connection,
      transport: isExternalTransport(connection.transport) ? connection.transport : 'acp',
      projects: Array.isArray(maybeProjects)
        ? maybeProjects.filter((item): item is string => typeof item === 'string')
        : [],
    };
  });
}

function parseLines(value: string): string[] {
  return Array.from(
    new Set(
      value
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
    )
  );
}

function isAbsoluteProjectPath(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\');
}

function uniqueConnectionId(base: string, connections: ConnectionView[]): string {
  let candidate = base;
  let suffix = 2;
  while (connections.some((connection) => connection.id === candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

function createDraft(
  transport: ExternalTransport,
  connections: ConnectionView[],
  command = ''
): DraftConnection {
  const label = transportLabels[transport];
  return {
    id: uniqueConnectionId(transport, connections),
    name: label === 'ACP' ? 'ACP Agent' : label,
    transport,
    command,
    argsText: '',
    projectsText: '',
  };
}

export function AgentConnectionSettings() {
  const [connections, setConnections] = useState<ConnectionView[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState('');
  const [editing, setEditing] = useState<DraftConnection | null>(null);
  const [busy, setBusy] = useState('');
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');
  const [remove, setRemove] = useState('');
  const [detected, setDetected] = useState<DetectedLocalAgent[]>([]);
  const [disk, setDisk] = useState<LocalDiskScan>();
  const coreConnected = useSettingsStore((state) => state.coreBridge.isConnected);
  const [detecting, setDetecting] = useState(true);
  const [pickingProjects, setPickingProjects] = useState(false);

  const detect = useCallback(async (signal?: AbortSignal, quiet = false) => {
    if (!quiet) {
      setDetecting(true);
      setListLoading(true);
    }
    try {
      const snapshot = await scanLocalConnections(signal);
      if (signal?.aborted) return;
      setConnections(normalizeConnections(snapshot.connections));
      setDetected(snapshot.detected);
      setDisk(snapshot.diskScan);
      setListError('');
    } catch (reason) {
      if (!signal?.aborted) {
        setListError(workbenchError(reason));
        setDisk(undefined);
      }
    } finally {
      if (!signal?.aborted && !quiet) {
        setDetecting(false);
        setListLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void detect(controller.signal);
    return () => controller.abort();
  }, [coreConnected, detect]);

  useEffect(() => {
    if (disk?.state !== 'running') return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      await detect(controller.signal, true);
      if (!controller.signal.aborted) timer = setTimeout(poll, 1800);
    }
    timer = setTimeout(poll, 1800);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [disk?.state, detect]);

  async function act(action: string, body: object, success: string) {
    setBusy(action);
    setFeedback('');
    setError('');
    try {
      await connectionAction({ action, ...body });
      if (action !== 'test') await detect(undefined, action.endsWith('-disk-scan'));
      if (action === 'save') setEditing(null);
      setRemove('');
      setFeedback(success);
    } catch (reason) {
      setError(workbenchError(reason));
    } finally {
      setBusy('');
    }
  }

  function openTemplate(transport: ExternalTransport, template?: typeof detectedTemplates[number]) {
    const draft = createDraft(transport, connections);
    if (template) {
      draft.id = uniqueConnectionId(template.preset, connections);
      draft.name = template.label;
      draft.argsText = (template.args || []).join('\n');
    }
    setEditing(draft);
    setError('');
    setFeedback('');
    setRemove('');
  }

  function editConnection(connection: ConnectionView) {
    setEditing({
      id: connection.id,
      name: connection.name || connection.id,
      transport: connection.transport,
      command: connection.command,
      argsText: connection.args.join('\n'),
      projectsText: (connection.projects || []).join('\n'),
    });
    setError('');
    setFeedback('');
    setRemove('');
  }

  function addDetected(agent: DetectedLocalAgent, label: string) {
    void act('register-local', { transport: agent.transport, preset: agent.preset, command: agent.command }, `已添加 ${label}。`);
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editing || busy) return;
    const id = editing.id.trim();
    if (!connectionIdPattern.test(id)) {
      setError('连接标识需以小写字母或数字开头，只含 . _ -，最长 64 位。');
      return;
    }
    if (!editing.command.trim()) {
      setError('请填写可执行文件的绝对路径。');
      return;
    }
    const projects = parseLines(editing.projectsText);
    const relativeProject = projects.find((item) => !isAbsoluteProjectPath(item));
    if (relativeProject) {
      setError(`批准的目录必须是绝对路径：${relativeProject}`);
      return;
    }
    const args = editing.argsText
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0);
    void act(
      'save',
      {
        connection: {
          id,
          name: editing.name.trim() || id,
          transport: editing.transport,
          command: editing.command.trim(),
          args,
          projects,
        },
      },
      '连接已保存，可在 Profile 管理中授权。'
    );
  }

  async function appendApprovedProject() {
    if (!editing || pickingProjects) return;
    setPickingProjects(true);
    setError('');
    try {
      const response = await coreFetch('http://127.0.0.1:8765/api/pick-folder', {
        method: 'POST',
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        throw new Error(
          typeof data?.error === 'string'
            ? data.error
            : `选择目录失败 (${response.status})`
        );
      }
      const picked = typeof data?.path === 'string' ? data.path.trim() : '';
      if (!picked) return;
      setEditing((current) => {
        if (!current) return current;
        const projects = parseLines(current.projectsText);
        if (projects.includes(picked)) return current;
        return {
          ...current,
          projectsText: [...projects, picked].join('\n'),
        };
      });
    } catch (reason) {
      setError(workbenchError(reason));
    } finally {
      setPickingProjects(false);
    }
  }

  const primaryResults = new Set(detectedTemplates.map((template) =>
    detected.find((item) => (item.preset ?? item.transport) === template.preset)));
  const additionalResults = detected.filter((item) => !primaryResults.has(item));
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h4 className={title}>外部 Agent</h4>
          <p className={hint}>
            添加本机 Agent 后，可在 Bots 里选用。需要执行项目任务时，在对应 Profile 中授权。
          </p>
        </div>
        <button className={compactPrimary} type="button" onClick={() => openTemplate('acp')}>
          <span className="material-symbols-outlined text-[14px]">add</span>
          手动添加 ACP
        </button>
      </div>

      <section className="space-y-2">
        <div className="flex items-center gap-2">
          <h5 className="text-xs font-semibold text-slate-800">扫描本机 Agent</h5>
          <button
            type="button"
            onClick={() => void detect()}
            disabled={detecting || Boolean(busy)}
            className="ml-auto inline-flex items-center gap-1 text-[9px] font-semibold text-slate-500 hover:text-slate-700 disabled:opacity-40 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 rounded-md px-1.5 py-0.5"
          >
            <span className={`material-symbols-outlined text-[13px] ${detecting ? 'animate-spin' : ''}`}>
              {detecting ? 'progress_activity' : 'refresh'}
            </span>
            {detecting ? '扫描中…' : '重新扫描'}
          </button>
          <button type="button" className={compactSecondary} disabled={Boolean(busy)}
            onClick={() => void act(disk?.state === 'running' ? 'stop-disk-scan' : 'start-disk-scan', {}, '')}>
            {disk?.state === 'running' ? '停止扫描' : '全盘扫描'}
          </button>
        </div>
        {disk && disk.state !== 'idle' && <p role="status" className="text-xs text-slate-600">
          {disk.state === 'running' ? '正在扫描本机磁盘' : disk.state === 'done' ? '全盘扫描完成' :
            disk.state === 'cancelled' ? '已停止扫描' : '磁盘扫描中断'}
          {disk.directories > 0 && ` · 已检查 ${disk.directories.toLocaleString()} 个目录`}
          {disk.skipped > 0 && ` · ${disk.skipped.toLocaleString()} 个目录无法读取`}
        </p>}

        {listError && (
          <p role="alert" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 break-words">
            {listError}
          </p>
        )}

        <div className="grid gap-2 sm:grid-cols-3">
          {detectedTemplates.map((template) => {
            const match = detected.find((item) => (item.preset ?? item.transport) === template.preset);
            const command = match?.command;
            const registered = connections.find(({ id }) => id === match?.connectionId);
            return (
              <div key={template.preset} className={`${compactCard} flex flex-col gap-1.5`}>
                <div className="flex items-center gap-1.5">
                  <span className="material-symbols-outlined text-[16px] text-violet-600">
                    {template.icon}
                  </span>
                  <span className="text-[11px] font-bold text-slate-700">
                    {template.label}
                  </span>
                  <span
                    className={`ml-auto px-1 py-0.5 rounded text-[8px] font-bold ${
                      command
                        ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                        : 'bg-slate-100 text-slate-500 border border-slate-200'
                    }`}
                  >
                    {detecting ? '扫描中' : registered ? '已添加' : command ? '已找到' : listError ? '待扫描' : '未找到'}
                  </span>
                </div>
                <p className="text-[9px] leading-relaxed text-slate-500">
                  {template.description}
                </p>
                <p className="font-mono text-[8.5px] leading-relaxed text-slate-400 break-all min-h-[2.2em]">
                  {command || (detecting ? '正在查找可执行文件…' : listError ? '连接 Core 后可扫描' : '可手动选择可执行文件')}
                </p>
                <button
                  type="button"
                  disabled={detecting || Boolean(busy)}
                  onClick={() => {
                    if (registered) editConnection(registered);
                    else if (match) addDetected(match, template.label);
                    else openTemplate(template.transport, template);
                  }}
                  className={command && !registered ? compactPrimary : compactSecondary}
                >
                  {registered ? `编辑 ${template.label}` : command ? `添加 ${template.label}` : '手动添加'}
                </button>
              </div>
            );
          })}
          <div className={`${compactCard} flex flex-col gap-1.5`}>
            <div className="flex items-center gap-1.5">
              <span className="material-symbols-outlined text-[16px] text-blue-600">
                cable
              </span>
              <span className="text-[11px] font-bold text-slate-700">ACP</span>
              <span className="ml-auto px-1 py-0.5 rounded text-[8px] font-bold bg-blue-50 text-blue-700 border border-blue-200">
                手动
              </span>
            </div>
            <p className="text-[9px] leading-relaxed text-slate-500">
              其他兼容 ACP v1 的本机程序。
            </p>
            <p className="font-mono text-[8.5px] leading-relaxed text-slate-400 break-all min-h-[2.2em]">
              需要可执行文件与启动参数
            </p>
            <button type="button" onClick={() => openTemplate('acp')} className={compactSecondary}>
              手动添加
            </button>
          </div>
        </div>
        {additionalResults.length > 0 && <div className="space-y-1.5">
          <h6 className="text-xs font-semibold text-slate-700">其他安装位置 · {additionalResults.length}</h6>
          <div className="max-h-64 space-y-1.5 overflow-y-auto">
            {additionalResults.map((agent) => {
              const label = agent.name || agent.preset || 'ACP Agent';
              const existing = connections.find(({ id }) => id === agent.connectionId);
              return <div key={`${agent.transport}:${agent.preset}:${agent.command}`} className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-200 px-2.5 py-1.5">
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-semibold text-slate-700">{label}</p>
                  <p className="break-all font-mono text-[9px] text-slate-600">{agent.command}</p>
                </div>
                <button type="button" className={compactSecondary} disabled={Boolean(busy)}
                  onClick={() => existing ? editConnection(existing) : addDetected(agent, label)}>
                  {existing ? '编辑' : '添加'}
                </button>
              </div>;
            })}
          </div>
        </div>}
      </section>

      <section className="space-y-2 border-t border-slate-200 pt-4">
        <div className="flex flex-wrap items-center gap-2">
          <h5 className="text-[11px] font-bold text-slate-700">
            已登记连接 · {connections.length}
          </h5>
          <span className="text-[9px] text-slate-400">
            测试会启动并初始化对应程序
          </span>
        </div>

        {listLoading && connections.length === 0 ? (
          <div className={`${compactCard} flex items-center gap-1.5 text-[10px] text-slate-500`}>
            <span className="material-symbols-outlined text-[14px] animate-spin">
              progress_activity
            </span>
            正在读取连接…
          </div>
        ) : connections.length === 0 && !listError ? (
          <p className={hint}>还没有连接。可从上方扫描结果添加，或手动登记 ACP。</p>
        ) : (
          <div className="space-y-1.5">
            {connections.map((connection) => {
              const projects = connection.projects || [];
              const label = connection.name || connection.id;
              const removePending = remove === connection.id;
              return (
                <div
                  key={connection.id}
                  className="rounded-xl border border-slate-200/90 bg-white/65 px-3 py-2"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <p className="text-[11px] font-semibold text-slate-800">{label}</p>
                        <span className="px-1.5 py-0.5 rounded-md bg-slate-100 border border-slate-200 text-slate-600 text-[8px] font-bold">
                          {transportLabels[connection.transport]}
                        </span>
                        <span className="text-[8.5px] font-mono text-slate-400">
                          {connection.id}
                        </span>
                        {projects.length > 0 && (
                          <span className="px-1.5 py-0.5 rounded-md bg-indigo-50 border border-indigo-100 text-indigo-600 text-[8px] font-semibold">
                            {projects.length} 个批准目录
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 text-[9px] text-slate-500 font-mono break-all">
                        {connection.command}
                      </p>
                      {connection.args.length > 0 && (
                        <p className="mt-0.5 text-[8.5px] text-slate-400 break-all">
                          参数：{connection.args.join(' ')}
                        </p>
                      )}
                      {projects.length > 0 && (
                        <p className="mt-0.5 text-[8.5px] text-slate-400 break-all">
                          批准目录：{projects.join(' · ')}
                        </p>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-1 shrink-0">
                      <button
                        type="button"
                        className={compactSecondary}
                        disabled={Boolean(busy)}
                        onClick={() =>
                          void act(
                            'test',
                            { id: connection.id },
                            `${label} 的 ${transportLabels[connection.transport]} 连接正常。`
                          )
                        }
                      >
                        {busy === 'test' ? '测试中…' : '测试'}
                      </button>
                      <button
                        type="button"
                        className={compactSecondary}
                        disabled={Boolean(busy)}
                        onClick={() => editConnection(connection)}
                      >
                        编辑
                      </button>
                      {removePending ? (
                        <button
                          type="button"
                          className={`${compactSecondary} !text-rose-700 !border-rose-200 hover:!bg-rose-50`}
                          disabled={Boolean(busy)}
                          onClick={() =>
                            void act('remove', { id: connection.id }, '连接已移除。')
                          }
                        >
                          {busy === 'remove' ? '移除中…' : '确认移除'}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className={compactSecondary}
                          disabled={Boolean(busy)}
                          onClick={() => setRemove(connection.id)}
                        >
                          移除
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {editing && (
        <form
          onSubmit={save}
          className="space-y-2.5 border-t border-slate-200 pt-4"
        >
          <div className="flex flex-wrap items-center gap-2">
            <h5 className="text-[11px] font-bold text-slate-700">
              {connections.some((connection) => connection.id === editing.id)
                ? '编辑连接'
                : '添加连接'}
            </h5>
            <span className="text-[9px] text-slate-400">
              来源、二进制与启动参数都保存在本机配置中
            </span>
          </div>

          <div className="grid gap-2.5 sm:grid-cols-2">
            <label className="grid gap-1 text-[10px] font-semibold text-slate-500">
              连接名称
              <input
                value={editing.name}
                onChange={(event) =>
                  setEditing((current) =>
                    current ? { ...current, name: event.target.value } : current
                  )
                }
                required
                maxLength={80}
                className={compactField}
              />
            </label>
            <label className="grid gap-1 text-[10px] font-semibold text-slate-500">
              连接标识
              <input
                value={editing.id}
                onChange={(event) =>
                  setEditing((current) =>
                    current ? { ...current, id: event.target.value } : current
                  )
                }
                required
                readOnly={connections.some((connection) => connection.id === editing.id)}
                pattern="[a-z0-9][a-z0-9._-]{0,63}"
                spellCheck={false}
                className={`${compactField} font-mono read-only:bg-slate-50 read-only:text-slate-500`}
              />
            </label>
          </div>

          <div className="grid gap-1 text-[10px] font-semibold text-slate-500">
            传输
            <SelectMenu
              value={editing.transport}
              options={transportOptions}
              onChange={(next) =>
                setEditing((current) =>
                  current ? { ...current, transport: next } : current
                )
              }
              ariaLabel="外部 Agent 传输"
            />
          </div>

          <label className="grid gap-1 text-[10px] font-semibold text-slate-500">
            可执行文件绝对路径（二进制）
            <input
              value={editing.command}
              onChange={(event) =>
                setEditing((current) =>
                  current ? { ...current, command: event.target.value } : current
                )
              }
              required
              spellCheck={false}
              placeholder="/usr/local/bin/codex"
              className={`${compactField} font-mono`}
            />
          </label>
          <p className="text-[9px] leading-relaxed text-slate-400">
            保存时由 Cortex 检查绝对路径、文件存在性与可执行权限；错误会原样显示。
          </p>

          <label className="grid gap-1 text-[10px] font-semibold text-slate-500">
            启动参数（每行一个）
            <textarea
              value={editing.argsText}
              onChange={(event) =>
                setEditing((current) =>
                  current ? { ...current, argsText: event.target.value } : current
                )
              }
              rows={3}
              placeholder={'--flag\nvalue'}
              className={`${compactField} resize-y font-mono`}
            />
          </label>

          <div className="grid gap-1 text-[10px] font-semibold text-slate-500">
            <div className="flex flex-wrap items-center gap-2">
              <span>批准的目录（可选，每行一个绝对路径）</span>
              <button
                type="button"
                onClick={() => void appendApprovedProject()}
                disabled={pickingProjects}
                className="inline-flex items-center gap-1 text-[9px] font-semibold text-blue-600 hover:text-blue-700 disabled:opacity-40 cursor-pointer rounded-md px-1.5 py-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30"
              >
                <span className="material-symbols-outlined text-[13px]">
                  {pickingProjects ? 'progress_activity' : 'create_new_folder'}
                </span>
                {pickingProjects ? '选择中…' : '选择目录'}
              </button>
            </div>
            <textarea
              value={editing.projectsText}
              onChange={(event) =>
                setEditing((current) =>
                  current ? { ...current, projectsText: event.target.value } : current
                )
              }
              rows={3}
              aria-label="批准的目录，每行一个绝对路径"
              placeholder={'/Users/me/Projects/app\n/Users/me/Projects/lib'}
              className={`${compactField} resize-y font-mono`}
            />
            <p className="text-[9px] font-normal leading-relaxed text-slate-400">
              仅作为简单的本机操作范围提示；未填写的目录仍需由 Agent/工作台正常授权。
            </p>
          </div>

          <p className="text-[9px] leading-relaxed text-slate-400">
            连接会在本机启动该程序，请只登记你信任的可执行文件。
          </p>
          <div className="flex gap-2">
            <button type="submit" className={compactPrimary} disabled={Boolean(busy)}>
              {busy === 'save' ? '保存中…' : '保存连接'}
            </button>
            <button
              type="button"
              className={compactSecondary}
              disabled={Boolean(busy)}
              onClick={() => {
                setEditing(null);
                setError('');
              }}
            >
              取消
            </button>
          </div>
        </form>
      )}

      {feedback && <p role="status" className={hint}>{feedback}</p>}
      {error && (
        <p role="alert" className="text-[10px] leading-relaxed text-rose-700 whitespace-pre-wrap break-words">
          {error}
        </p>
      )}
    </div>
  );
}

const providers = [
  { value: '', label: '关闭生图' },
  { value: 'google', label: 'Google · Nano Banana' },
  { value: 'openai', label: 'OpenAI · GPT Image' },
];
const defaults = { google: 'gemini-3.1-flash-image', openai: 'gpt-image-2.5-flare' };

export function ProfileCapabilitySettings({ profileId }: { profileId: string }) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [connections, setConnections] = useState<AgentConnection[]>([]);
  const [allowed, setAllowed] = useState<string[]>([]);
  const [provider, setProvider] = useState<ImageProvider>('');
  const [model, setModel] = useState('');
  const [key, setKey] = useState('');
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    Promise.all([capabilitySettings(profileId, controller.signal), listConnections(controller.signal)])
      .then(([data, list]) => {
        if (controller.signal.aborted) return;
        setSettings(data);
        setConnections(list.connections);
        setAllowed(data.delegate.map(({ id }) => id));
        setProvider(data.image.provider);
        setModel(data.image.model);
      })
      .catch((reason) => { if (!controller.signal.aborted) setError(workbenchError(reason)); });
    return () => controller.abort();
  }, [profileId]);

  async function save(change: object, message: string) {
    setBusy(true);
    setFeedback('');
    setError('');
    try {
      const next = await saveCapabilitySettings(profileId, change);
      setSettings(next);
      setKey('');
      setFeedback(message);
    } catch (reason) {
      setError(workbenchError(reason));
    } finally {
      setBusy(false);
    }
  }

  function saveImage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void save({ image: { provider, model, ...(key.trim() && provider ? { apiKey: key.trim() } : {}) } }, '生图设置已保存。');
  }

  return <section className="space-y-5 border-t border-slate-200 pt-4">
    <div className="space-y-2">
      <h4 className={title}>外部 Agent 授权</h4>
      <p className={hint}>这个 Profile 的对话和 Bots 群任务可以调用下列连接。</p>
      {settings && (connections.length > 0 ? connections.map(({ id, name }) => <label key={id} className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={allowed.includes(id)} onChange={(event) =>
          setAllowed(event.target.checked ? [...allowed, id] : allowed.filter((item) => item !== id))} />
        {name}
      </label>) : <p className={hint}>在设置的「外部 Agent」中添加连接后，可以在这里授权。</p>)}
      {connections.length > 0 && <button className={primary} type="button" disabled={busy}
        onClick={() => void save({ delegate: allowed }, '外派授权已保存。')}>保存外派授权</button>}
    </div>
    <form className="space-y-3 border-t border-slate-200 pt-4" onSubmit={saveImage}>
      <h4 className={title}>默认生图模型</h4>
      <p className={hint}>独立于聊天模型。生图从这个 Profile 的服务商账户扣费。</p>
      {settings && <>
        <SelectMenu value={provider} ariaLabel="生图服务商" options={providers}
          onChange={(next) => {
            const value = next as ImageProvider;
            setProvider(value);
            setModel(value ? (settings.image.provider === value ? settings.image.model : defaults[value]) : '');
            setKey('');
          }} />
        {provider && <>
          <label className="grid gap-1 text-xs font-medium">生图模型 ID<input required className={field} value={model} onChange={(e) => setModel(e.target.value)} /></label>
          <label className="grid gap-1 text-xs font-medium">生图 API Key
            <input type="password" autoComplete="new-password" className={field} value={key}
              placeholder={settings.image.hasKey[provider] ? '已配置，留空保留' : '粘贴服务商 API Key'}
              onChange={(e) => setKey(e.target.value)} />
          </label>
          {settings.image.hasKey[provider] && <button type="button" className={secondary} disabled={busy}
            onClick={() => void save({ image: { provider, model, apiKey: null } }, '已移除该服务商的生图 Key。')}>移除生图 Key</button>}
        </>}
        <button className={primary} disabled={busy}>保存生图设置</button>
      </>}
    </form>
    {feedback && <p role="status" className={hint}>{feedback}</p>}
    {error && <p role="alert" className="text-sm text-rose-700">{error}</p>}
  </section>;
}
