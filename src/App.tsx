import React, { useEffect } from 'react';
import { WindowTitleBar } from './components/layout/WindowTitleBar';
import { Sidebar } from './components/sidebar/Sidebar';
import { TopBar } from './components/chat/TopBar';
import { ChatContainer } from './components/chat/ChatContainer';
import { FloatingInput } from './components/chat/FloatingInput';
import { RightArtifactPanel } from './components/workspace/RightArtifactPanel';
import { ExecutionDrawer } from './components/pipeline/ExecutionDrawer';
import { SettingsModal } from './components/settings/SettingsModal';
import { ProfileModal } from './components/profile/ProfileModal';
import { ApprovalDialog } from './components/approval/ApprovalDialog';
import { useUIStore } from './store/useUIStore';
import { useChatStore } from './store/useChatStore';
import { useSettingsStore } from './store/useSettingsStore';
import { cortexEngine } from './lib/cortexEngine';

export const App: React.FC = () => {
  const { isSettingsOpen, isProfileOpen } = useUIStore();
  const liquidGlass = useSettingsStore((state) => state.liquidGlass);
  const globalHotkey = useSettingsStore((state) => state.globalHotkey);
  const isBlurred = isSettingsOpen || isProfileOpen;

  useEffect(() => {
    document.documentElement.dataset.liquidGlass = liquidGlass ? 'on' : 'off';
  }, [liquidGlass]);

  // Open a specific chat from `?session=<id>` (used by the sidebar's
  // "open in new window" action).
  useEffect(() => {
    const sessionId = new URLSearchParams(window.location.search).get('session');
    if (!sessionId) return;
    const { sessions, setActiveSession } = useChatStore.getState();
    if (sessions.some((session) => session.id === sessionId)) {
      setActiveSession(sessionId);
    }
  }, []);

  // In-app quick focus (the OS-level global hotkey needs extra permissions).
  useEffect(() => {
    if (!globalHotkey) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.altKey && event.code === 'Space') {
        event.preventDefault();
        const textarea = document.querySelector('textarea');
        textarea?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [globalHotkey]);

  useEffect(() => {
    // Start (or probe) the bridge first, then ask it for the model catalog —
    // fetching concurrently races the backend startup and leaves the model
    // list empty until the next reload.
    const { piAgent: piConfig, setPiAgentConnected, fetchModelStatus } = useSettingsStore.getState();
    (async () => {
      const res = await cortexEngine.testConnection(piConfig.serverUrl);
      setPiAgentConnected(res.success, res.latencyMs);
      await fetchModelStatus();
      // Pre-spawn the engine for this window so the first prompt is instant.
      void cortexEngine.prewarm();
    })();
  }, []);

  return (
    <div className="relative w-full h-screen overflow-hidden flex flex-col bg-[#eef2f7] text-slate-800 font-body select-none">
      {/* Tahoe Ambient Luminous Background Orbs for Frosted Glass Depth */}
      <div className="absolute -top-32 -left-32 w-96 h-96 rounded-full bg-blue-300/20 blur-3xl pointer-events-none" />
      <div className="absolute top-1/3 -right-20 w-[420px] h-[420px] rounded-full bg-indigo-200/20 blur-3xl pointer-events-none" />
      <div className="absolute -bottom-20 left-1/3 w-96 h-96 rounded-full bg-sky-200/20 blur-3xl pointer-events-none" />

      {/* ================= Layer 1: Unified Window Chrome Titlebar ================= */}
      {/* Spans full window width: traffic lights space + navigation buttons + center doc title + layout toggles */}
      <WindowTitleBar />

      {/* ================= 3-Column Studio Workspace (Below Layer 1) ================= */}
      <div
        className={`flex-1 min-h-0 flex w-full overflow-hidden relative transition-all duration-300 ease-out ${
          isBlurred ? 'scale-[0.985] blur-sm brightness-95 pointer-events-none' : ''
        }`}
      >
        {/* Column 1: Left Navigation & Projects/Sessions Sidebar */}
        <Sidebar />

        {/* Column 2: Center Main Agent Canvas */}
        <main className="flex-1 flex flex-col h-full overflow-hidden relative bg-white/60 backdrop-blur-md">
          {/* Layer 2: Chat Toolbar (Session title, Work Details, Language, Settings) */}
          <TopBar />

          {/* Chat Stream with Codex-style Agent Action Beads & Previews */}
          <ChatContainer />

          {/* Bottom Docked Input Capsule (with + Attach, Full Access badge, Model & Reasoning Popover, Voice, Send) */}
          <FloatingInput />
        </main>

        {/* Column 3: Right Artifacts & Output Inspector Panel (Collapsible) */}
        <RightArtifactPanel />
      </div>

      {/* ================= Modals & Slide-out Drawers ================= */}
      <ExecutionDrawer />
      <SettingsModal />
      <ProfileModal />
      <ApprovalDialog />
    </div>
  );
};

export default App;
