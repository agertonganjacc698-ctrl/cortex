import { coreFetch } from '../../lib/coreAuth';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { workbenchError, workbenchQuery } from '../../lib/workbench';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useUIStore } from '../../store/useUIStore';
import { SelectMenu } from '../layout/SelectMenu';

const endpoint = 'http://127.0.0.1:8765/api/workbench/agents';
const leaseEndpoint = 'http://127.0.0.1:8765/api/workbench/agents/lease';
const headers = { 'X-Cortex-Workbench': '1', 'Content-Type': 'application/json' };
const buttonClass = 'rounded-lg px-2 py-1.5 text-xs font-medium text-blue-700 hover:bg-blue-50 disabled:opacity-40';
const statuses: Record<string, string> = {
  connecting: '正在连接', running: '执行中', stopping: '正在停止', cancelled: '已停止', completed: '已返回结果', failed: '执行失败',
};

interface Run {
  id: string;
  agentName: string;
  cwd: string;
  status: string;
  output: string;
  error?: string;
  canContinue: boolean;
}

interface Props { profileId: string; sessionId: string; workspacePath?: string; active?: boolean }

async function readResult(response: Response) {
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || 'Agent 连接失败');
  return body;
}

// Acknowledged mutations are kept per scope until a poll for that scope returns
// them, so a scope switch or a list refresh cannot drop a task that was created.
function rememberAccepted(accepted: Map<string, Run[]>, scope: string, run: Run) {
  const previous = accepted.get(scope) ?? [];
  accepted.set(scope, [run, ...previous.filter((item) => item.id !== run.id)].slice(0, 20));
}

function withAccepted(accepted: Map<string, Run[]>, scope: string, runs: Run[]) {
  const acknowledged = accepted.get(scope);
  if (!acknowledged?.length) return runs;
  const ids = new Set(runs.map((run) => run.id));
  const missing = acknowledged.filter((run) => !ids.has(run.id));
  if (missing.length) return [...missing, ...runs];
  accepted.delete(scope);
  return runs;
}

export function ExternalAgentsPanel({ profileId, sessionId, workspacePath, active = true }: Props) {
  const [agents, setAgents] = useState<{ id: string; name: string; transport: string }[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [selection, setSelection] = useState('');
  const [agentId, setAgentId] = useState('');
  const [prompt, setPrompt] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pollError, setPollError] = useState('');
  const [dispatchError, setDispatchError] = useState('');
  const selected = runs.find((run) => run.id === selection) ?? runs[0];
  const chosen = agents.some((agent) => agent.id === agentId) ? agentId : agents[0]?.id || '';
  const scope = [profileId, sessionId, workspacePath || ''].join('\u0000');
  const scopeRef = useRef(scope);
  // Mutation generation: a poll may only apply data captured before the latest
  // acknowledged mutation. Scope changes also advance it.
  const mutationRef = useRef(0);
  // Identifies the latest submit (or scope switch); older POST results are ignored.
  const operationRef = useRef(0);
  // Synchronous double-submission guard; state alone can lag behind rapid events.
  const busyRef = useRef(false);
  const acceptedRef = useRef(new Map<string, Run[]>());
  const leaseRef = useRef<{ scope: string; token: string; expiresAt: number } | null>(null);
  const wakeRef = useRef<() => void>(() => {});
  const isMainAgentProfile = profileId === 'default';

  useLayoutEffect(() => {
    if (scopeRef.current === scope) return;
    scopeRef.current = scope;
    leaseRef.current = null;
    mutationRef.current += 1;
    operationRef.current += 1;
    busyRef.current = false;
    setAgents([]);
    setRuns([]);
    setSelection('');
    setPrompt('');
    setLoaded(false);
    setBusy(false);
    setPollError('');
    setDispatchError('');
  }, [scope]);

  useEffect(() => () => { operationRef.current += 1; }, []);

  useEffect(() => {
    if (!sessionId || !active) return;
    const query = workbenchQuery({ profileId, sessionId, workspacePath });
    const originScope = scope;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    let cancelled = false;
    // Identifies the newest read. A retired read may still settle late, but it
    // can neither publish its result nor schedule the next poll.
    let sequence = 0;

    function schedule(delay: number) {
      clearTimeout(timeout);
      timeout = setTimeout(() => void refresh(), delay);
    }

    async function refresh() {
      if (cancelled) return;
      const token = ++sequence;
      const generation = mutationRef.current;
      controller?.abort();
      const request = new AbortController();
      controller = request;
      // Retire a status read that never settles even if fetch ignores the abort,
      // so a hung request cannot wedge the poll loop.
      const deadline = setTimeout(() => {
        if (cancelled || token !== sequence) return;
        sequence += 1;
        controller = undefined;
        request.abort();
        schedule(750);
      }, 7500);
      try {
        const data = await readResult(await coreFetch(`${endpoint}?${query}`, { headers, signal: request.signal }));
        if (cancelled || token !== sequence || scopeRef.current !== originScope) return;
        if (generation !== mutationRef.current) return;
        setAgents(data.agents);
        setRuns(withAccepted(acceptedRef.current, originScope, data.runs));
        setLoaded(true);
        setPollError('');
      } catch (reason) {
        if (cancelled || token !== sequence || scopeRef.current !== originScope) return;
        if (generation === mutationRef.current) setPollError(workbenchError(reason));
      } finally {
        clearTimeout(deadline);
        if (cancelled || token !== sequence) return;
        controller = undefined;
        schedule(750);
      }
    }

    function wake() {
      if (cancelled) return;
      // An accepted mutation retires the in-flight read and refreshes at once,
      // instead of waiting for a read that snapshotted the old status.
      clearTimeout(timeout);
      void refresh();
    }

    wakeRef.current = wake;
    void refresh();
    return () => {
      cancelled = true;
      sequence += 1;
      controller?.abort();
      clearTimeout(timeout);
      if (wakeRef.current === wake) wakeRef.current = () => {};
    };
  }, [profileId, sessionId, workspacePath, active]);

  async function acquireAgentToken(expectedScope: string): Promise<string> {
    const cached = leaseRef.current;
    if (cached && cached.scope === expectedScope && cached.expiresAt - Date.now() > 30_000) {
      return cached.token;
    }
    if (!isTauri()) {
      throw new Error('当前浏览器预览未接入桌面端可信身份凭据；请在 Cortex 桌面端主 Agent 工作台或通过主 Agent 对话工具调度外部 Agent。');
    }
    const uiSecret = await invoke<string>('get_workbench_agent_secret');
    const lease = await readResult(await coreFetch(leaseEndpoint, {
      method: 'POST',
      headers: { ...headers, 'X-Cortex-UI-Secret': uiSecret },
      body: JSON.stringify({ profile: profileId, sessionId, workspacePath }),
    }));
    const token = String(lease?.token || '');
    const expiresAt = Number(lease?.expiresAt || 0);
    if (!token) throw new Error('未能获取工作台外部 Agent 会话凭据');
    if (scopeRef.current === expectedScope) {
      leaseRef.current = { scope: expectedScope, token, expiresAt };
    }
    return token;
  }

  async function submit(action: 'start' | 'cancel' | 'followup') {
    if (busyRef.current || (action !== 'cancel' && !prompt.trim())) return;
    const operation = ++operationRef.current;
    const originScope = scopeRef.current;
    busyRef.current = true;
    setBusy(true);
    // Only a retry or an explicit dismissal clears the previous dispatch error.
    setDispatchError('');
    try {
      const agentToken = await acquireAgentToken(originScope);
      if (operationRef.current !== operation || scopeRef.current !== originScope) return;
      const response = await coreFetch(endpoint, {
        method: 'POST',
        headers: { ...headers, 'X-Cortex-Agent-Token': agentToken },
        body: JSON.stringify({
          action, profile: profileId, sessionId, workspacePath, id: selected?.id, agentId: chosen, prompt,
        }),
      });
      if (response.status === 401) leaseRef.current = null;
      const next = await readResult(response);
      // The server accepted this operation: remember it for its own scope even
      // if that scope is already gone.
      rememberAccepted(acceptedRef.current, originScope, next);
      if (operationRef.current !== operation || scopeRef.current !== originScope) return;
      mutationRef.current += 1;
      setRuns((previous) => [next, ...previous.filter((run) => run.id !== next.id)]);
      setSelection(next.id);
      if (action !== 'cancel') setPrompt('');
      wakeRef.current();
    } catch (reason) {
      if (operationRef.current !== operation || scopeRef.current !== originScope) return;
      setDispatchError(workbenchError(reason));
    } finally {
      if (operationRef.current === operation) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  }

  return (
    <section aria-label="外部 Agent 工作区" className="flex min-h-full flex-col">
      <div className="border-b border-slate-200 px-3 py-3">
        <h2 className="text-xs font-semibold text-slate-800">外部 Agent</h2>
        {!isMainAgentProfile ? (
          <p className="mt-2 text-xs leading-relaxed text-slate-500">
            专业 Profile 不具备调度外部 Agent 的权限；如需使用外部 Agent，请切换到主 Agent 工作台。
          </p>
        ) : loaded && agents.length === 0 ? (
          <div className="mt-2 text-xs leading-relaxed text-slate-500">
            <p>尚未登记 ACP Agent。</p>
            <button type="button" className="mt-1 font-medium text-blue-700 hover:underline" onClick={() => {
              useUIStore.getState().setSettingsActiveTab('tab-external-agents');
              useUIStore.getState().setSettingsOpen(true);
            }}>添加连接</button>
          </div>
        ) : agents.length > 0 ? (
          <form className="mt-2 space-y-2" onSubmit={(event) => { event.preventDefault(); void submit('start'); }}>
            <SelectMenu value={chosen} ariaLabel="选择外部 Agent" onChange={setAgentId}
              options={agents.map((agent) => ({ value: agent.id, label: `${agent.name} · ${agent.transport.toUpperCase()}` }))} />
            <textarea aria-label="外部 Agent 任务" placeholder="描述要交给外部 Agent 的任务" value={prompt}
              onChange={(event) => setPrompt(event.target.value)} maxLength={12000}
              className="min-h-20 w-full resize-y rounded-lg border border-slate-200 bg-white p-2 text-xs outline-none focus:border-blue-400" />
            <button type="submit" className={buttonClass} disabled={busy || !prompt.trim()}>开始任务</button>
            {selected?.canContinue && <button type="button" disabled={busy || !prompt.trim()}
              className={buttonClass} onClick={() => void submit('followup')}>继续会话</button>}
          </form>
        ) : <p className="mt-2 text-xs text-slate-500">正在读取连接配置…</p>}
        {pollError && <p className="mt-2 text-xs text-rose-700" role="alert">{pollError}</p>}
        {dispatchError && (
          <div className="mt-2 flex items-start justify-between gap-2">
            <p className="text-xs text-rose-700" role="alert">{dispatchError}</p>
            <button type="button" aria-label="关闭任务错误" className="text-xs text-slate-500 hover:text-slate-800"
              onClick={() => setDispatchError('')}>关闭</button>
          </div>
        )}
      </div>
      {selected && (
        <div className="px-3 py-3">
          <SelectMenu value={selected.id} ariaLabel="外部 Agent 任务记录" onChange={setSelection}
            options={runs.map((run) => ({ value: run.id, label: `${run.agentName} · ${statuses[run.status] || run.status}` }))} />
          <p className="mt-2 truncate text-[11px] text-slate-500" title={selected.cwd}>{selected.cwd}</p>
          <div className="mt-1 flex items-center justify-between">
            <span className="text-xs text-slate-600" role="status">{statuses[selected.status] || selected.status}</span>
            {['connecting', 'running'].includes(selected.status) &&
              <button type="button" disabled={busy} className={buttonClass} onClick={() => void submit('cancel')}>停止任务</button>}
          </div>
          {selected.error && <p role="alert" className="mt-2 text-xs text-rose-700">{selected.error}</p>}
          {selected.output && <pre className="mt-2 select-text whitespace-pre-wrap break-words rounded-lg bg-slate-50 p-2 text-[11px] leading-relaxed">{selected.output}</pre>}
        </div>
      )}
    </section>
  );
}
