import { coreFetch } from '../../lib/coreAuth';
import { useEffect, useRef, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { ensureDesktopCore } from '../../lib/desktopCore';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { useSubagentStore } from '../../store/useSubagentStore';
import { useChatStore } from '../../store/useChatStore';
import { useUIStore } from '../../store/useUIStore';
import { useProfileStore } from '../../store/useProfileStore';
import {
  readWorkbenchContext, WORKBENCH_BASE, WORKBENCH_HEADERS, WORKBENCH_PROTOCOL, workbenchError, workbenchJson,
  type WorkbenchContext, type WorkbenchScope,
} from '../../lib/workbench';
import type { Message } from '../../types';
import { WorkspaceBrowser } from './WorkspaceBrowser';
import { WorkspaceTerminal } from './WorkspaceTerminal';
import { ExternalAgentsPanel } from './ExternalAgentsPanel';
import { GeneratedImageView } from './GeneratedImageView';
import { imageUrl } from '../../lib/capabilities';
import { ImageComposer } from '../chat/ImageComposer';
import { WorkbenchLauncher, workbenchIcon as icon, type LauncherAction } from './WorkbenchLauncher';
import { revealWorkspacePath, WorkbenchActivity } from './WorkbenchActivity';
import { WorkbenchFileView, WorkbenchPageEditor, WorkbenchSideChat } from './WorkbenchViews';
import {
  WORKBENCH_OPEN_FILE_EVENT, WORKBENCH_SIDE_EVENT,
  type WorkbenchOpenFileRequest,
} from '../../lib/workbenchSurface';
import { WORKBENCH_OPEN_LINK_EVENT, type ChatLinkResolution } from '../../lib/chatLinks';
import { joinWorkspacePath } from '../../lib/turnDeliverables';

const emptyMessages: Message[] = [];
const widthKey = 'cortex-right-panel-width';
const defaultWidth = 420;
const minWidth = 300;
function initialWidth() {
  try {
    return Math.max(minWidth, Number(localStorage.getItem(widthKey)) || defaultWidth);
  } catch {
    return defaultWidth;
  }
}

export function RightArtifactPanel() {
  const profileId = useProfileStore((s) => s.currentProfileId);
  const session = useChatStore((s) => s.sessions.find((item) => item.id === s.activeSessionId));
  const project = useWorkspaceStore((s) => s.projects.find((item) => item.id === session?.projectId));
  const isOpen = useWorkspaceStore((s) => s.isRightPanelOpen);
  const isMaximized = useWorkspaceStore((s) => s.isRightPanelMaximized);
  const setMaximized = useWorkspaceStore((s) => s.setRightPanelMaximized);
  const isBotsOpen = useUIStore((s) => s.isBotsOpen);
  const visible = isOpen && !isBotsOpen;
  const [width, setWidth] = useState(initialWidth);
  const [isResizing, setIsResizing] = useState(false);
  const widthLimit = () => Math.max(minWidth, window.innerWidth - 480);
  const resize = useRef<{ x: number; width: number; current: number } | null>(null);

  useEffect(() => {
    const fit = () => setWidth((value) => Math.min(value, widthLimit()));
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, []);

  useEffect(() => {
    if (!visible || !isMaximized) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setMaximized(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [visible, isMaximized, setMaximized]);

  const scope: WorkbenchScope = {
    profileId,
    sessionId: session?.id || '',
    projectId: project?.id,
    workspacePath: project?.folderPath,
  };
  const scopeKey = JSON.stringify([scope.profileId, scope.sessionId, scope.projectId, scope.workspacePath]);
  return (
    <aside
      aria-label="当前工作区"
      aria-hidden={!visible || undefined}
      inert={!visible}
      style={{ width: !visible ? 0 : isMaximized ? 'calc(100% - 18rem)' : width }}
      className={`relative z-30 flex h-full shrink-0 flex-col overflow-hidden border-l bg-white/85 text-slate-700 ${
        isResizing ? '' : 'transition-[width,opacity] duration-250 ease-[cubic-bezier(0.16,1,0.3,1)]'
      } ${visible ? 'border-slate-200/70 opacity-100' : 'pointer-events-none border-transparent opacity-0'}`}
    >
      {visible && !isMaximized && (
        <div
          aria-label="调整工作区宽度"
          role="separator"
          aria-orientation="vertical"
          tabIndex={0}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
            event.preventDefault();
            const next = Math.min(widthLimit(), Math.max(minWidth, width + (event.key === 'ArrowLeft' ? 20 : -20)));
            setWidth(next);
            try { localStorage.setItem(widthKey, String(next)); } catch { /* Storage can be unavailable. */ }
          }}
          onPointerDown={(event) => {
            event.preventDefault();
            setIsResizing(true);
            resize.current = { x: event.clientX, width, current: width };
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={(event) => {
            const state = resize.current;
            if (!state) return;
            state.current = Math.min(widthLimit(), Math.max(minWidth, state.width + state.x - event.clientX));
            setWidth(state.current);
          }}
          onLostPointerCapture={() => {
            setIsResizing(false);
            if (!resize.current) return;
            try { localStorage.setItem(widthKey, String(resize.current.current)); } catch { /* Optional preference. */ }
            resize.current = null;
          }}
          className="absolute inset-y-0 -left-1 z-40 w-2 cursor-col-resize touch-none transition-colors hover:bg-blue-400/40"
        />
      )}
      {/* Lock inner workbench width during drawer collapse/expand so text and tabs slide cleanly without reflow tearing */}
      <div
        className="flex min-h-0 flex-1 flex-col"
        style={isMaximized ? undefined : { minWidth: `${width}px` }}
      >
        <ScopedWorkbench
          key={scopeKey} scopeKey={scopeKey} scope={scope} visible={visible}
          title={project?.name || session?.title || '工作区'} messages={session?.messages ?? emptyMessages}
          maximized={isMaximized} toggleMaximize={() => setMaximized(!isMaximized)} />
      </div>
    </aside>
  );
}

interface ScopedProps {
  scopeKey: string;
  scope: WorkbenchScope;
  title: string;
  messages: Message[];
  visible: boolean;
  maximized: boolean;
  toggleMaximize: () => void;
}

type TabKind = Exclude<LauncherAction, 'runway'> | 'file' | 'diff' | 'image';
type WorkbenchTab = {
  id: string;
  kind: TabKind;
  label: string;
  value?: string;
  excerpt?: string;
  initialDraft?: string;
};
type WorkbenchTabs = { tabs: WorkbenchTab[]; active: string };
const emptyTabs: WorkbenchTabs = { tabs: [], active: 'home' };
const tabStorage = 'cortex-workbench-tabs-v1';
const tabIcons: Record<TabKind, string> = {
  browser: 'language', terminal: 'terminal', side: 'forum', page: 'article',
  activity: 'folder_open', agents: 'hub', create: 'image',
  file: 'description', diff: 'difference', image: 'image',
};
const tabButton = 'grid shrink-0 place-items-center rounded-lg p-1.5 text-slate-600 hover:bg-slate-100 hover:text-slate-950 focus-visible:outline-blue-500';
const tabActive = 'bg-blue-50 font-semibold text-blue-800';
const tabIdle = 'text-slate-700 hover:bg-slate-100';
const maxTabs = 18;
const pathName = (path: string) => path.split(/[\\/]/).pop() || path;

function allTabs(): Array<[string, WorkbenchTabs]> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(tabStorage) || '[]');
    return Array.isArray(stored) ? stored : [];
  } catch { return []; }
}

function loadTabs(key: string): WorkbenchTabs {
  const stored = allTabs().find((item) => Array.isArray(item) && item[0] === key)?.[1];
  if (!stored || !Array.isArray(stored.tabs)) return emptyTabs;
  const tabs = stored.tabs.filter((item) =>
    item && Object.prototype.hasOwnProperty.call(tabIcons, item.kind) && typeof item.id === 'string' && typeof item.label === 'string'
  ).slice(0, maxTabs);
  return { tabs, active: tabs.some(({ id }) => id === stored.active) ? stored.active : 'home' };
}

function persistTabs(key: string, next: WorkbenchTabs) {
  try {
    const recent = allTabs().filter((item) => Array.isArray(item) && item[0] !== key).slice(-39);
    // Excerpts and draft prompts stay in memory. The corresponding messages
    // are saved separately once the user sends a side-chat turn.
    recent.push([key, { ...next, tabs: next.tabs.map(({ excerpt, initialDraft, ...tab }) => tab) }]);
    localStorage.setItem(tabStorage, JSON.stringify(recent));
  } catch { /* Tab layout persistence is optional. */ }
}

function ScopedWorkbench({ scopeKey, scope, title, messages, visible, maximized, toggleMaximize }: ScopedProps) {
  const { profileId, sessionId, projectId, workspacePath } = scope;
  const [layout, setLayout] = useState(() => loadTabs(scopeKey));
  const [context, setContext] = useState<WorkbenchContext>();
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [focusSearch, setFocusSearch] = useState(0);
  const [fileOpenRequest, setFileOpenRequest] = useState<WorkbenchOpenFileRequest | null>(null);
  const explicitTerminal = useRef(new Set<string>());
  const browserTools = useRef(new Set<string>());
  const tabList = useRef<HTMLDivElement>(null);
  const openWorkbench = useWorkspaceStore((state) => state.setRightPanelOpen);
  const selectedAgent = useSubagentStore((state) =>
    state.scopeKey === JSON.stringify([profileId, sessionId]) ? state.selectedId : null);

  useEffect(() => { persistTabs(scopeKey, layout); }, [scopeKey, layout]);

  function activate(id: string) {
    setFeedback('');
    setLayout((previous) => ({ ...previous, active: id }));
  }

  function openTab(tab: WorkbenchTab, bringForward = true) {
    setLayout((previous) => {
      const existing = previous.tabs.find((item) => item.id === tab.id);
      if (existing) return bringForward ? { ...previous, active: existing.id } : previous;
      if (previous.tabs.length >= maxTabs) return previous;
      return { tabs: [...previous.tabs, tab], active: bringForward ? tab.id : previous.active };
    });
    if (layout.tabs.length >= maxTabs && !layout.tabs.some(({ id }) => id === tab.id)) {
      setFeedback('已打开 18 个标签。关闭一个标签后可继续打开。');
    }
  }

  function side(prompt = '', excerpt = '') {
    openWorkbench(true);
    openTab({ id: `side-${crypto.randomUUID()}`, kind: 'side', label: '侧边聊天', excerpt, initialDraft: prompt });
  }

  function web(address: string, kind?: 'local' | 'web') {
    let parsed: URL;
    try { parsed = new URL(address); } catch { return; }
    // Defense in depth: the shared link resolver already blocks these, and the
    // server validates again. Never let a non-http URL or credentials through.
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return;
    openWorkbench(true);
    const local = kind ? kind === 'local' : ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
    if (local) {
      setLayout((previous) => {
        const tab = { id: 'browser', kind: 'browser' as const, label: '开发浏览器', value: address };
        if (previous.tabs.some(({ id }) => id === tab.id)) {
          return { ...previous, tabs: previous.tabs.map((item) => item.id === tab.id ? tab : item), active: tab.id };
        }
        if (previous.tabs.length >= maxTabs) return previous;
        return { tabs: [...previous.tabs, tab], active: tab.id };
      });
      return;
    }
    setLayout((previous) => {
      const existing = previous.tabs.find((tab) => tab.kind === 'browser' && tab.value === address);
      if (existing) return { ...previous, active: existing.id };
      if (previous.tabs.length >= maxTabs) return previous;
      const tab = { id: `web-${crypto.randomUUID()}`, kind: 'browser' as const, label: parsed.hostname, value: address };
      return { tabs: [...previous.tabs, tab], active: tab.id };
    });
    if (layout.tabs.length >= maxTabs && !layout.tabs.some((tab) => tab.kind === 'browser' && tab.value === address)) {
      setFeedback('已打开 18 个标签。关闭一个标签后可继续打开。');
    }
  }

  function launch(action: LauncherAction) {
    if (action === 'runway') { web('https://app.runwayml.com/'); return; }
    if (action === 'side') { side('', window.getSelection()?.toString().slice(0, 8000) || ''); return; }
    if (action === 'terminal') {
      const id = `terminal-${crypto.randomUUID()}`;
      explicitTerminal.current.add(id);
      openTab({ id, kind: 'terminal', label: '终端' });
      return;
    }
    const labels = { browser: '开发浏览器', page: '新建页面', activity: '项目活动', agents: '外部 Agent', create: '生成图片' };
    openTab({ id: action === 'page' ? `page-${crypto.randomUUID()}` : action, kind: action, label: labels[action] });
  }

  useEffect(() => {
    if (!sessionId) return;
    const openSide = (event: Event) => {
      if (useUIStore.getState().isBotsOpen) return;
      const info = (event as CustomEvent<{ prompt?: string; excerpt?: string }>).detail;
      side(info?.prompt, info?.excerpt);
    };
    // Chat links (Markdown + RichBlock) arrive through one shared event. Local
    // dev URLs reuse the existing dev-browser tab; web URLs use the existing
    // manual-browser tab surface, which the server validates again.
    const openChatLink = (event: Event) => {
      const detail = (event as CustomEvent<ChatLinkResolution>).detail;
      if (!detail) return;
      if (detail.kind !== 'local' && detail.kind !== 'web') {
        if (detail.reason) setFeedback(detail.reason);
        return;
      }
      if (!detail.href) return;
      setFeedback('');
      web(detail.href, detail.kind);
    };
    const focus = (event: KeyboardEvent) => {
      if ((!event.metaKey && !event.ctrlKey) || event.altKey || event.shiftKey ||
          event.key.toLowerCase() !== 'k' || useUIStore.getState().isBotsOpen || useUIStore.getState().isSettingsOpen) return;
      event.preventDefault();
      openWorkbench(true);
      activate('home');
      setFocusSearch((value) => value + 1);
    };
    window.addEventListener(WORKBENCH_SIDE_EVENT, openSide);
    window.addEventListener(WORKBENCH_OPEN_LINK_EVENT, openChatLink);
    window.addEventListener('keydown', focus);
    return () => {
      window.removeEventListener(WORKBENCH_SIDE_EVENT, openSide);
      window.removeEventListener(WORKBENCH_OPEN_LINK_EVENT, openChatLink);
      window.removeEventListener('keydown', focus);
    };
  }, [sessionId, scopeKey, layout.tabs.length]);

  // Deliverable cards hand off a validated workspace-relative path. Accept it
  // only for the mounted Profile + session, then wait for the real Workbench
  // context before comparing roots and opening the existing file tab.
  useEffect(() => {
    if (!sessionId) return;
    const onOpenFile = (event: Event) => {
      const request = (event as CustomEvent<WorkbenchOpenFileRequest>).detail;
      if (!request || typeof request !== 'object') return;
      if (request.profileId !== profileId || request.sessionId !== sessionId) return;
      if (request.projectId && projectId && request.projectId !== projectId) return;
      if (request.workspacePath && workspacePath && request.workspacePath !== workspacePath) return;
      if (typeof request.rootDir !== 'string' || !request.rootDir) return;
      if (typeof request.path !== 'string' || !request.path) return;
      // Reveal the panel before its context resolves; the file itself opens
      // only after the live root is known and exactly matches the event.
      openWorkbench(true);
      setFileOpenRequest(request);
    };
    window.addEventListener(WORKBENCH_OPEN_FILE_EVENT, onOpenFile);
    return () => window.removeEventListener(WORKBENCH_OPEN_FILE_EVENT, onOpenFile);
  }, [profileId, sessionId, projectId, workspacePath, openWorkbench]);

  useEffect(() => {
    if (!fileOpenRequest) return;
    const root = context?.rootDir;
    if (!root) return;
    const request = fileOpenRequest;
    setFileOpenRequest(null);
    if (request.rootDir !== root) {
      setFeedback('该产物不属于当前工作区，未打开。');
      return;
    }
    const fullPath = joinWorkspacePath(root, request.path);
    if (!fullPath) {
      setFeedback('产物路径无效，未打开。');
      return;
    }
    setFeedback('');
    openFile('file', fullPath, pathName(request.path));
  }, [fileOpenRequest, context?.rootDir]);

  useEffect(() => {
    if (selectedAgent) openTab({ id: 'activity', kind: 'activity', label: '项目活动' });
  }, [selectedAgent]);

  const lastMessage = messages[messages.length - 1];
  const browserTool = lastMessage?.toolCalls?.filter((item) => item.name === 'workspace_browser').at(-1);
  useEffect(() => {
    if (!browserTool?.id || browserTools.current.has(browserTool.id)) return;
    browserTools.current.add(browserTool.id);
    openTab({ id: 'browser', kind: 'browser', label: '开发浏览器' }, layout.active === 'home' && browserTool.status === 'running');
  }, [browserTool?.id]);

  useEffect(() => {
    if (!visible || !sessionId) return;
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      const request = new AbortController();
      const abortRequest = () => request.abort();
      stop.signal.addEventListener('abort', abortRequest, { once: true });
      const timeout = setTimeout(abortRequest, 7500);
      const { signal } = request;
      try {
        if (isTauri()) {
          const startup = await ensureDesktopCore();
          if (startup.state !== 'ready') throw new Error(startup.message);
          if (stop.signal.aborted) return;
        }
        const health = await workbenchJson<{ workbenchProtocol?: number; workbenchSurfaceProtocol?: number }>(
          await coreFetch(`${WORKBENCH_BASE}/health`, { signal, cache: 'no-store' }), 'Cortex Core 暂不可用',
        );
        if (health.workbenchProtocol !== WORKBENCH_PROTOCOL || health.workbenchSurfaceProtocol !== 1) {
          throw new Error('仍连接到旧版 Cortex Core。结束旧版运行后，点重试连接新版。');
        }
        const next = await readWorkbenchContext({ profileId, sessionId, projectId, workspacePath }, signal);
        if (!stop.signal.aborted) { setContext(next); setError(''); }
      } catch (reason) {
        if (!stop.signal.aborted) setError(workbenchError(reason));
      } finally {
        clearTimeout(timeout);
        stop.signal.removeEventListener('abort', abortRequest);
      }
      if (!stop.signal.aborted) timer = setTimeout(read, 4000);
    }
    void read();
    return () => { stop.abort(); clearTimeout(timer); };
  }, [visible, profileId, sessionId, projectId, workspacePath, refresh]);

  async function reconnect() {
    if (isTauri()) {
      const startup = await ensureDesktopCore({ refresh: true });
      if (startup.state !== 'ready') setError(startup.message);
    }
    setRefresh((value) => value + 1);
  }

  const root = context?.rootDir;
  const options = { profileId, sessionId, projectId, workspacePath: root };
  const ready = visible && Boolean(root) && !error;
  const rootOpen = (path: string) => {
    setFeedback('');
    const full = path.startsWith('/') ? path : `${root}/${path}`;
    void revealWorkspacePath(full).catch((reason) => setFeedback(workbenchError(reason)));
  };

  function openFile(kind: 'file' | 'diff' | 'image', path: string, name = pathName(path)) {
    const type = kind === 'file' && /^工作台页面\//.test(path) && path.endsWith('.md') ? 'page' : kind;
    const existing = layout.tabs.find((tab) => tab.kind === type && tab.value === path);
    if (existing) return activate(existing.id);
    openTab({ id: `${type}-${crypto.randomUUID()}`, kind: type, label: name, value: path });
  }

  function close(tab: WorkbenchTab) {
    if (tab.kind === 'terminal' && isTauri()) {
      void invoke('terminal_stop', { profileId, sessionId: tab.id, workspacePath: root }).catch(() => {});
    }
    if (tab.kind === 'browser' && root && tab.id !== 'browser') {
      void coreFetch(`${WORKBENCH_BASE}/api/workbench/browser`, {
        method: 'POST', headers: { ...WORKBENCH_HEADERS, 'Content-Type': 'application/json' },
        body: JSON.stringify({ profile: profileId, sessionId, workspacePath: root, browserTabId: tab.id, action: 'stop' }),
      }).catch(() => {});
    }
    setLayout((previous) => {
      const index = previous.tabs.findIndex(({ id }) => id === tab.id);
      const tabs = previous.tabs.filter(({ id }) => id !== tab.id);
      const active = previous.active === tab.id ? tabs[Math.max(index - 1, 0)]?.id || 'home' : previous.active;
      return { tabs, active };
    });
  }

  function renderTab(tab: WorkbenchTab) {
    const active = ready && layout.active === tab.id;
    if (!root || !context) return null;
    switch (tab.kind) {
      case 'browser':
        return <WorkspaceBrowser {...options} active={active} initialAddress={tab.value}
          browserTabId={tab.id === 'browser' ? undefined : tab.id} onOpenAddress={web} />;
      case 'terminal':
        return <WorkspaceTerminal {...options} active={active} terminalId={tab.id} autoStart={explicitTerminal.current.has(tab.id)} />;
      case 'agents':
        return <ExternalAgentsPanel {...options} active={active} />;
      case 'activity':
        return <WorkbenchActivity scope={{ ...scope, workspacePath: workspacePath || root }} context={context} messages={messages} active={active}
          refresh={() => setRefresh((previous) => previous + 1)}
          onArtifact={(artifact) => openFile(artifact.imageId ? 'image' : 'file', artifact.imageId || artifact.path, artifact.name)}
          onDiff={(file) => openFile('diff', file)} />;
      case 'image':
        return <div className="p-4">{tab.value && <GeneratedImageView src={imageUrl(scope, tab.value)} label={tab.label} />}</div>;
      case 'file':
      case 'diff':
        return tab.value && <WorkbenchFileView file={{ type: tab.kind, path: tab.value, label: tab.label }} root={root}
          refresh={refresh} onAsk={(excerpt) => side('', excerpt)} onOpen={() => rootOpen(tab.value!)} />;
      case 'page':
        return <WorkbenchPageEditor scope={options} file={tab.value} onCreated={(page) => {
          setLayout((previous) => ({ ...previous, tabs: previous.tabs.map((item) =>
            item.id === tab.id ? { ...item, label: page.title, value: page.path } : item) }));
          setRefresh((value) => value + 1);
        }} />;
      case 'side':
        return <WorkbenchSideChat scope={options} id={tab.id} mainMessages={messages} initialDraft={tab.initialDraft} excerpt={tab.excerpt} />;
      case 'create':
        return <div className="mx-auto max-w-lg p-4"><ImageComposer draft="" close={() => close(tab)} /></div>;
    }
  }

  const order = ['home', ...layout.tabs.map(({ id }) => id)];
  useEffect(() => {
    const active = tabList.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    active?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [layout.active]);

  function navigateTabs(event: React.KeyboardEvent, id: string) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const index = order.indexOf(id);
    const next = event.key === 'Home' ? order[0] : event.key === 'End' ? order[order.length - 1]
      : order[(order.length + index + (event.key === 'ArrowRight' ? 1 : -1)) % order.length];
    activate(next);
    document.getElementById(`workbench-tab-${next}`)?.focus();
  }

  const currentTab = layout.tabs.find(({ id }) => id === layout.active);
  const filePath = currentTab?.value && ['file', 'diff', 'page'].includes(currentTab.kind)
    ? currentTab.value : '';
  const breadcrumb = root && filePath.startsWith(root + '/') ? filePath.slice(root.length + 1) : filePath;

  return (
    <div className="@container flex min-h-0 flex-1 flex-col overflow-hidden bg-slate-50/70">
      <header className="flex h-11 shrink-0 items-center gap-1 border-b border-slate-200/90 bg-white/85 pl-2 pr-1.5">
        <div ref={tabList} role="tablist" aria-label="工作台标签" className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto no-scrollbar py-1">
          <button type="button" role="tab" id="workbench-tab-home" aria-controls="workbench-panel-home" aria-selected={layout.active === 'home'}
            tabIndex={layout.active === 'home' ? 0 : -1}
            className={`flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs ${layout.active === 'home' ? tabActive : tabIdle}`}
            onClick={() => activate('home')} onKeyDown={(event) => navigateTabs(event, 'home')}>
            {icon('space_dashboard', 'text-[16px]')} 工作台
          </button>
          {layout.tabs.map((tab) => (
            <div key={tab.id} className={`flex shrink-0 items-center gap-0.5 rounded-lg ${layout.active === tab.id ? tabActive : tabIdle}`}>
              <button type="button" role="tab" id={`workbench-tab-${tab.id}`} aria-controls={`workbench-panel-${tab.id}`} aria-selected={layout.active === tab.id}
                tabIndex={layout.active === tab.id ? 0 : -1} title={tab.label}
                className="flex max-w-40 items-center gap-1.5 px-2 py-1.5 text-xs focus-visible:outline-blue-500"
                onClick={() => activate(tab.id)} onKeyDown={(event) => navigateTabs(event, tab.id)}>
                {icon(tabIcons[tab.kind], 'text-[16px]')}<span className="truncate">{tab.label}</span>
              </button>
              <button type="button" aria-label={`关闭标签 ${tab.label}`} title={`关闭 ${tab.label}`} tabIndex={layout.active === tab.id ? 0 : -1}
                className="mr-1 grid h-5 w-5 place-items-center rounded hover:bg-slate-200 focus-visible:outline-blue-500"
                onClick={() => close(tab)}>{icon('close', 'text-[14px]')}</button>
            </div>
          ))}
        </div>
        <button type="button" className={tabButton} aria-label="打开新内容" title="打开新内容"
          onClick={() => { activate('home'); setFocusSearch((value) => value + 1); }}>{icon('add')}</button>
        <button type="button" className={tabButton} title={maximized ? '还原工作区' : '放大工作区'}
          aria-label={maximized ? '还原工作区' : '放大工作区'} onClick={toggleMaximize}>{icon(maximized ? 'close_fullscreen' : 'open_in_full')}</button>
      </header>
      <div className="flex min-h-10 shrink-0 items-center gap-2 border-b border-slate-200/90 px-3 py-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 text-xs" aria-label="当前项目与文件">
          <span className="shrink-0 text-slate-500">{icon('folder', 'text-[16px]')}</span>
          <span className={`font-semibold text-slate-900 ${breadcrumb ? 'max-w-[40%]' : ''} truncate`} title={root || title}>{title}</span>
          {breadcrumb ? <>
            <span aria-hidden="true" className="shrink-0 text-slate-500">{icon('chevron_right', 'text-[14px]')}</span>
            <span className="min-w-0 flex-1 truncate text-slate-700" title={filePath}>{breadcrumb}</span>
          </> : context && (context.projectName !== title || context.gitBranch) ? <span className="truncate text-[11px] text-slate-600" title={root}>
            {[context.projectName !== title ? context.projectName : '', context.gitBranch || ''].filter(Boolean).join(' · ')}
          </span> : null}
        </div>
        <button type="button" className={tabButton} title="刷新工作区" aria-label="刷新工作区"
          onClick={() => setRefresh((value) => value + 1)}>{icon('refresh', 'text-[16px]')}</button>
      </div>
      {!sessionId && <p className="px-4 py-3 text-xs text-slate-600">打开一条对话后即可使用工作台。</p>}
      {error && <div role="status" className="flex flex-wrap items-center gap-2 border-b border-slate-200 px-4 py-2 text-xs text-slate-700">
        <span>{error}</span>
        <button type="button" className="font-semibold text-blue-700 hover:underline" onClick={() => void reconnect()}>重试连接</button>
      </div>}
      {sessionId && !root && !error && <p role="status" className="px-4 py-3 text-xs text-slate-600">正在读取工作台…</p>}
      {feedback && <p role="status" className="px-4 py-2 text-xs text-slate-700">{feedback}</p>}
      <div role="tabpanel" id="workbench-panel-home" aria-labelledby="workbench-tab-home"
        className={layout.active === 'home' ? 'min-h-0 flex-1 overflow-auto' : 'hidden'}>
        <WorkbenchLauncher scope={options} ready={ready} focus={focusSearch}
          onAddress={web} onAction={launch} onFile={({ name, path }) => openFile('file', path, name)} />
      </div>
      {layout.tabs.map((tab) => (
        <div key={tab.id} role="tabpanel" id={`workbench-panel-${tab.id}`} aria-labelledby={`workbench-tab-${tab.id}`}
          className={layout.active === tab.id ? 'min-h-0 flex-1 overflow-auto' : 'hidden'}>
          {renderTab(tab)}
        </div>
      ))}
    </div>
  );
}

export default RightArtifactPanel;
