import { invoke, isTauri } from '@tauri-apps/api/core';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useEffect, useRef, useState } from 'react';
import { useChatStore } from '../../store/useChatStore';
import { SelectMenu } from '../layout/SelectMenu';

const commandTools = new Set(['bash', 'powershell', 'shell', 'exec', 'run_command', 'terminal']);
const shellModes = new Map<string, 'agent' | 'shell'>();
const buttonClass = 'rounded-md px-2 py-1 text-xs font-medium text-blue-700 hover:bg-blue-50 disabled:opacity-40';

interface TerminalRead {
  cwd: string;
  start: number;
  next: number;
  data: number[];
  running: boolean;
  drained: boolean;
}

interface Props {
  profileId: string;
  sessionId: string;
  workspacePath?: string;
  active: boolean;
  terminalId?: string;
  autoStart?: boolean;
}

function commandText(output: string) {
  if (!output.startsWith('{')) return output;
  try {
    const result = JSON.parse(output);
    if (Array.isArray(result.content)) {
      return result.content.filter((item: { type: string; text?: string }) => item.type === 'text')
        .map((item: { text: string }) => item.text).join('\n') || output;
    }
  } catch { /* The stream may be a plain-text command output. */ }
  return output;
}

function AgentCommands({ sessionId }: { sessionId: string }) {
  const messages = useChatStore((state) => state.sessions.find((item) => item.id === sessionId)?.messages);
  const commands = (messages ?? []).flatMap((message) =>
    (message.toolCalls ?? []).filter((call) => commandTools.has(call.name))
  ).slice(-24);
  const [selected, setSelected] = useState<string>();
  const stopStreaming = useChatStore((state) => state.stopStreaming);
  const runningTurn = useChatStore((state) => state.isStreaming && state.activeSessionId === sessionId);
  const command = commands.find((item) => item.id === selected) ?? commands[commands.length - 1];

  if (!command) {
    return <p className="px-4 py-5 text-xs text-slate-500">当前对话还没有执行命令。</p>;
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="space-y-2 border-b border-slate-200 px-3 py-2">
        <SelectMenu
          value={command.id}
          onChange={setSelected}
          ariaLabel="命令记录"
          options={commands.map((item) => ({
            value: item.id,
            label: String(item.command || item.name).replace(/\s+/g, ' ').slice(0, 95),
          }))}
        />
        <div className="flex items-center justify-between gap-1">
          <p className="text-xs text-slate-600" role="status">
            {command.status === 'running' ? '运行中' : command.status === 'failed' ? '执行失败' : '已结束'}
          </p>
          {runningTurn && command.status === 'running' &&
            <button type="button" className={buttonClass} onClick={stopStreaming}>停止当前回复</button>}
        </div>
      </div>
      <pre className="flex-1 overflow-auto whitespace-pre-wrap break-words px-3 py-2 text-[11px] leading-relaxed text-slate-700 select-text">
        {command.output ? commandText(command.output) : '正在等待命令输出…'}
      </pre>
    </div>
  );
}

export function WorkspaceTerminal({ profileId, sessionId, workspacePath, active, terminalId, autoStart }: Props) {
  const nativeSessionId = terminalId || sessionId;
  const scopeKey = JSON.stringify([profileId, nativeSessionId, workspacePath]);
  const [mode, setMode] = useState<'agent' | 'shell'>(() => shellModes.get(scopeKey) || (terminalId ? 'shell' : 'agent'));
  const startedAutomatically = useRef(false);
  const selectMode = (next: 'agent' | 'shell') => {
    if (shellModes.size >= 100 && !shellModes.has(scopeKey)) {
      const first = shellModes.keys().next().value;
      if (first !== undefined) shellModes.delete(first);
    }
    shellModes.set(scopeKey, next);
    setMode(next);
  };
  const [running, setRunning] = useState(false);
  const [cwd, setCwd] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [generation, setGeneration] = useState(0);
  const host = useRef<HTMLDivElement>(null);
  const emulator = useRef<Terminal | null>(null);
  const cursor = useRef(0);
  const pendingWrites = useRef(Promise.resolve());
  const native = isTauri();
  const showShell = active && mode === 'shell' && native;

  useEffect(() => {
    if (!native || !host.current) return;
    const terminal = new Terminal({
      cursorBlink: true,
      fontSize: 12,
      fontFamily: 'Menlo, Monaco, monospace',
      scrollback: 4000,
      theme: { background: '#f8fafc', foreground: '#1e293b', cursor: '#2563eb', selectionBackground: '#bfdbfe' },
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(host.current);
    emulator.current = terminal;
    const input = terminal.onData((data) => {
      pendingWrites.current = pendingWrites.current.then(
        () => invoke<void>('terminal_input', { profileId, sessionId: nativeSessionId, workspacePath, data }),
      ).catch((reason) => { setError(String(reason)); });
    });
    const resize = terminal.onResize(({ cols, rows }) => {
      void invoke('terminal_resize', { profileId, sessionId: nativeSessionId, workspacePath, cols, rows }).catch(() => {});
    });
    const observer = new ResizeObserver(() => {
      if (host.current?.clientWidth && host.current?.clientHeight) fit.fit();
    });
    observer.observe(host.current);
    return () => {
      observer.disconnect();
      input.dispose();
      resize.dispose();
      terminal.dispose();
      emulator.current = null;
    };
  }, [native, profileId, nativeSessionId, workspacePath]);

  useEffect(() => {
    if (!showShell) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const view = await invoke<TerminalRead | null>('terminal_read', {
          profileId, sessionId: nativeSessionId, workspacePath, cursor: cursor.current,
        });
        if (cancelled) return;
        if (view) {
          if (view.start > cursor.current) {
            emulator.current?.writeln('\r\n[较早输出已省略]');
          }
          if (view.next < cursor.current) emulator.current?.reset();
          if (view.data.length) emulator.current?.write(Uint8Array.from(view.data));
          cursor.current = view.next;
          setRunning(view.running);
          setCwd(view.cwd);
        }
        if (view?.running || (view && !view.drained)) timer = setTimeout(poll, 150);
      } catch (reason) {
        if (!cancelled) setError(String(reason));
      }
    }
    void poll();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [showShell, profileId, nativeSessionId, workspacePath, generation]);

  async function execute(action: 'open' | 'stop') {
    setBusy(true);
    setError('');
    try {
      if (action === 'open') {
        const started = await invoke<boolean>('terminal_open', {
          profileId, sessionId: nativeSessionId, workspacePath,
          cols: emulator.current?.cols ?? 80,
          rows: emulator.current?.rows ?? 24,
        });
        if (started) {
          cursor.current = 0;
          emulator.current?.reset();
        }
        setRunning(true);
        emulator.current?.focus();
      } else {
        await invoke('terminal_stop', { profileId, sessionId: nativeSessionId, workspacePath });
      }
      setGeneration((current) => current + 1);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (!showShell || !autoStart || startedAutomatically.current) return;
    startedAutomatically.current = true;
    void execute('open');
  }, [showShell, autoStart]);

  return (
    <section className="flex h-full min-h-0 flex-col" aria-label="终端工作区">
      <div className="flex shrink-0 items-center gap-1 border-b border-slate-200 px-2 py-1.5">
        <button type="button" className={buttonClass} aria-pressed={mode === 'agent'} onClick={() => selectMode('agent')}>Agent 日志</button>
        <button type="button" className={buttonClass} aria-pressed={mode === 'shell'} onClick={() => selectMode('shell')}>交互终端</button>
      </div>
      {mode === 'agent' && <AgentCommands sessionId={sessionId} />}
      <div className={mode === 'shell' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}>
        {native ? (
          <>
            <div className="flex flex-wrap items-center gap-1 border-b border-slate-200 px-2 py-1.5">
              <button type="button" className={buttonClass} disabled={running || busy || !sessionId} onClick={() => void execute('open')}>打开终端</button>
              {running && <button type="button" className={buttonClass} disabled={busy} onClick={() => void execute('stop')}>关闭终端</button>}
              <span role="status" className="ml-auto text-xs text-slate-600">{running ? '运行中' : '已关闭'}</span>
              {cwd && <span className="w-full truncate px-1 text-[11px] text-slate-500" title={cwd}>{cwd}</span>}
            </div>
            {error && <p role="alert" className="px-3 py-2 text-xs text-rose-700">{error}</p>}
            {/* Fit xterm inside the available space so its canvas cannot resize the panel. */}
            <div className="relative min-h-0 min-w-0 flex-1 overflow-hidden bg-slate-50">
              <div ref={host} className="absolute inset-2" />
            </div>
          </>
        ) : (
          <p className="px-4 py-5 text-xs text-slate-500">交互终端在 Cortex 桌面应用中可用。</p>
        )}
      </div>
    </section>
  );
}
