import { ChatSaveNotice } from './components/persistence/ChatSaveNotice';
import React, { useEffect, useState } from 'react';
import { WindowTitleBar } from './components/layout/WindowTitleBar';
import { Sidebar } from './components/sidebar/Sidebar';
import { TopBar } from './components/chat/TopBar';
import { ChatContainer } from './components/chat/ChatContainer';
import { FloatingInput } from './components/chat/FloatingInput';
import { RightArtifactPanel } from './components/workspace/RightArtifactPanel';
import { SettingsModal } from './components/settings/SettingsModal';
import { ProfileModal } from './components/profile/ProfileModal';
import { ScheduledTasksModal } from './components/tasks/ScheduledTasksModal';
import { KanbanBoardModal } from './components/kanban/KanbanBoardModal';
import { BotsPage } from './components/bots/BotsPage';
import { initChatPersistence } from './lib/chatPersistence';
import { useUIStore } from './store/useUIStore';
import { useChatStore } from './store/useChatStore';
import { useSettingsStore } from './store/useSettingsStore';
import { useWorkspaceStore } from './store/useWorkspaceStore';
import { useProfileStore } from './store/useProfileStore';
import { cortexEngine } from './lib/cortexEngine';

export const App: React.FC = () => {
  const { isSettingsOpen, isProfileOpen, isKanbanOpen, isTasksOpen, isBotsOpen } = useUIStore();
  const isRightPanelMaximized = useWorkspaceStore((state) => state.isRightPanelMaximized);
  const liquidGlass = useSettingsStore((state) => state.liquidGlass);
  const globalHotkey = useSettingsStore((state) => state.globalHotkey);
  // Bots is a destination in the main workspace, not a modal: it must not dim
  // or blur the app shell around it.
  const isBlurred = isSettingsOpen || isProfileOpen || isKanbanOpen || isTasksOpen;
  const [coreError, setCoreError] = useState<string | null>(null);
  const [coreRetry, setCoreRetry] = useState({ attempt: 0, confirmLegacy: false });
  const [legacyCore, setLegacyCore] = useState(false);
  const [confirmingUpgrade, setConfirmingUpgrade] = useState(false);

  useEffect(() => {
    document.documentElement.dataset.liquidGlass = liquidGlass ? 'on' : 'off';
  }, [liquidGlass]);

  // Open a specific chat from `?session=<id>` (used by the sidebar's
  // "open in new window" action).
  useEffect(() => {
    const sessionId = new URLSearchParams(window.location.search).get('session');
    if (!sessionId) return;
    const { sessions, setActiveSession, forkSession } = useChatStore.getState();
    const forkedFrom = window.sessionStorage.getItem('cortex-forked-from');
    const forkedId = window.sessionStorage.getItem('cortex-forked-session');

    // A new window must own a new conversation id. Reusing the opener's id
    // shares the engine session file and lets both windows overwrite each other.
    if (forkedFrom === sessionId && forkedId && sessions.some((session) => session.id === forkedId)) {
      setActiveSession(forkedId);
      return;
    }

    if (sessions.some((session) => session.id === sessionId)) {
      const id = forkSession(sessionId);
      if (id) {
        window.sessionStorage.setItem('cortex-forked-from', sessionId);
        window.sessionStorage.setItem('cortex-forked-session', id);
      }
    }
  }, []);

  // In-app quick focus (the OS-level global hotkey needs extra permissions).
  useEffect(() => {
    if (!globalHotkey) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.altKey && event.code === 'Space') {
        event.preventDefault();
        const textarea =
          document.querySelector<HTMLTextAreaElement>('[data-cortex-composer-normal] textarea') ||
          document.querySelector<HTMLTextAreaElement>('main textarea');
        textarea?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [globalHotkey]);

  // Desktop keyboard shortcuts:
  // Cmd/Ctrl + ,        -> toggle Settings
  // Cmd/Ctrl + K        -> focus sidebar conversation search
  // Cmd/Ctrl + B        -> toggle left conversation sidebar (outside text inputs)
  // Cmd/Ctrl + N        -> start a new conversation (when no modal is open)
  // Shift + Cmd/Ctrl + A -> archive current active session (matches Sidebar ⇧⌘A)
  useEffect(() => {
    const isEditableTarget = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false;
      const tag = target.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || target.isContentEditable;
    };

    const onShortcut = (event: KeyboardEvent) => {
      if (event.isComposing || event.altKey) return;
      const mod = event.metaKey || event.ctrlKey;
      if (!mod) return;

      const key = event.key.toLowerCase();
      const ui = useUIStore.getState();
      const anyModalOpen =
        ui.isSettingsOpen || ui.isProfileOpen || ui.isKanbanOpen || ui.isTasksOpen;

      if (event.shiftKey) {
        if (key === 'a' && !anyModalOpen && !isEditableTarget(event.target)) {
          const chat = useChatStore.getState();
          if (chat.activeSessionId) {
            event.preventDefault();
            chat.archiveSession(chat.activeSessionId);
          }
        }
        return;
      }

      if (key === ',') {
        event.preventDefault();
        ui.setSettingsOpen(!ui.isSettingsOpen);
        return;
      }

      if (key === 'k' && !anyModalOpen) {
        event.preventDefault();
        window.dispatchEvent(new CustomEvent('cortex-focus-sidebar-search'));
        return;
      }

      if (key === 'b' && !anyModalOpen && !isEditableTarget(event.target)) {
        event.preventDefault();
        window.dispatchEvent(new CustomEvent('cortex-toggle-sidebar'));
        return;
      }

      if (key === 'n' && !anyModalOpen) {
        event.preventDefault();
        if (ui.isBotsOpen) ui.setBotsOpen(false);
        useChatStore.getState().createNewChat(null);
        window.requestAnimationFrame(() => {
          const textarea = document.querySelector<HTMLTextAreaElement>('main textarea');
          textarea?.focus();
        });
      }
    };

    window.addEventListener('keydown', onShortcut);
    return () => window.removeEventListener('keydown', onShortcut);
  }, []);

  useEffect(() => {
    // Start (or probe) the bridge first. Loading conversations before core is
    // ready can overwrite the last good disk snapshot with an empty session.
    const { coreBridge: bridgeConfig, setCoreBridgeConnected, fetchModelStatus } = useSettingsStore.getState();
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    async function connect(confirmLegacy = false) {
      const res = await cortexEngine.testConnection(bridgeConfig.serverUrl, confirmLegacy);
      if (cancelled) return;
      setCoreBridgeConnected(res.success, res.latencyMs);
      setCoreError(res.success ? null : res.error || '无法连接 Cortex Core');
      setLegacyCore(res.coreState === 'legacy');
      if (res.coreState !== 'legacy') setConfirmingUpgrade(false);
      if (!res.success) {
        if (res.coreState === 'waiting' || res.coreState === 'legacy') {
          retryTimer = setTimeout(() => void connect(), 3500);
        }
        return;
      }
      // Conversations are profile-scoped: resolve the persisted profile before
      // the first GET so a stale id cannot hydrate another profile's chats.
      await useProfileStore.getState().fetchProfiles();
      if (cancelled) return;
      // loadFromDisk() retries until core is ready and only writes after a
      // successful read, so starting it here is safe even on a slow launch.
      initChatPersistence();
      // The engine catalog can be briefly empty while core is spawning. Retry
      // instead of leaving the model picker blank until the next reload.
      for (let attempt = 0; !cancelled && attempt < 4; attempt += 1) {
        if (!useProfileStore.getState().loaded) {
          await useProfileStore.getState().fetchProfiles();
        }
        await fetchModelStatus();
        if (
          useSettingsStore.getState().models.length > 0 &&
          useProfileStore.getState().loaded
        ) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 600));
      }
      // Pre-spawn the engine for this window so the first prompt is instant.
      if (!cancelled) void cortexEngine.prewarm();
    }
    void connect(coreRetry.confirmLegacy);
    return () => { cancelled = true; clearTimeout(retryTimer); };
  }, [coreRetry]);

  return (
    <div className="relative w-full h-screen overflow-clip flex flex-col bg-[#eef2f7] text-slate-800 font-body select-none">
      {/* Tahoe Ambient Luminous Background Glows (pure radial gradients — zero GPU blur-filter tiles) */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0"
        style={{
          backgroundImage:
            'radial-gradient(460px circle at 0% 0%, rgba(147, 197, 253, 0.24), transparent 70%), radial-gradient(500px circle at 100% 40%, rgba(199, 210, 254, 0.24), transparent 70%), radial-gradient(460px circle at 45% 100%, rgba(186, 230, 253, 0.24), transparent 70%)',
        }}
      />

      {/* ================= Layer 1: Unified Window Chrome Titlebar ================= */}
      {/* Spans full window width: traffic lights space + navigation buttons + center doc title + layout toggles */}
      <WindowTitleBar />

      <ChatSaveNotice />

      {coreError && (
        <div className="mx-4 mt-2 rounded-xl border border-amber-200 bg-amber-50/95 px-3 py-2 text-[11px] text-amber-800 flex items-center gap-2 shrink-0">
          <span className="material-symbols-outlined text-[16px] shrink-0">warning</span>
          <span className="flex-1 break-words" role="status">
            {legacyCore && confirmingUpgrade ? '切换会结束旧版 Core 中仍在运行的对话和任务。' : coreError}
          </span>
          <button
            type="button"
            onClick={() => setCoreRetry(({ attempt }) => ({ attempt: attempt + 1, confirmLegacy: false }))}
            className="px-2.5 py-1 rounded-lg bg-white border border-amber-200 text-amber-700 text-[10px] font-semibold shrink-0"
          >
            重试连接
          </button>
          {legacyCore && (confirmingUpgrade ? <>
            <button type="button" className="px-2.5 py-1 rounded-lg bg-white text-amber-800 text-[10px] font-semibold shrink-0"
              onClick={() => setConfirmingUpgrade(false)}>
              继续等待
            </button>
            <button type="button" className="px-2.5 py-1 rounded-lg bg-amber-700 text-white text-[10px] font-semibold shrink-0"
              onClick={() => {
                setLegacyCore(false);
                setConfirmingUpgrade(false);
                setCoreRetry(({ attempt }) => ({ attempt: attempt + 1, confirmLegacy: true }));
              }}>
              确认切换
            </button>
          </> : <button type="button" onClick={() => setConfirmingUpgrade(true)}
            className="px-2.5 py-1 rounded-lg bg-amber-700 text-white text-[10px] font-semibold shrink-0">
            切换新版 Core
          </button>)}
        </div>
      )}

      {/* ================= 3-Column Studio Workspace (Below Layer 1) ================= */}
      <div
        className={`flex-1 min-h-0 flex w-full overflow-clip relative ${
          isBlurred ? 'pointer-events-none' : ''
        }`}
      >
        {/* Column 1: Left Navigation & Projects/Sessions Sidebar */}
        <Sidebar />

        {/* Column 2: Center Main Agent Canvas */}
        <main
          className={`flex-1 min-w-0 flex flex-col h-full overflow-hidden relative bg-white/80 transition-opacity duration-200 ease-[cubic-bezier(0.16,1,0.3,1)] ${
            isRightPanelMaximized && !isBotsOpen
              ? 'opacity-0 pointer-events-none'
              : 'opacity-100'
          }`}
        >
          {isBotsOpen && <BotsPage />}

          {/* Keep the conversation canvas mounted while Bots is open so live
              streams, drafts, scroll and the right workspace survive. It stays
              laid out but invisible, so scroll math keeps working. */}
          <div
            aria-hidden={isBotsOpen || undefined}
            inert={isBotsOpen}
            className={
              isBotsOpen
                ? 'absolute inset-0 flex flex-col invisible pointer-events-none'
                : 'flex-1 min-h-0 flex flex-col relative'
            }
          >
            {/* Layer 2: Chat Toolbar (Session title, Work Details, Language, Settings) */}
            <TopBar />

            {/* Chat Stream with Codex-style Agent Action Beads & Previews */}
            <ChatContainer />

            {/* Bottom Docked Input Capsule (with + Attach, Full Access badge, Model & Reasoning Popover, Voice, Send) */}
            <FloatingInput />
          </div>
        </main>

        {/* Column 3: Right Artifacts & Output Inspector Panel (Collapsible) */}
        <RightArtifactPanel />
      </div>

      {/* ================= Modals & Slide-out Drawers ================= */}
      <SettingsModal />
      <ProfileModal />
      <ScheduledTasksModal />
      <KanbanBoardModal />
    </div>
  );
};

export default App;
