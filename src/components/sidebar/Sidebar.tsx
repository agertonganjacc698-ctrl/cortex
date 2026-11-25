import { coreFetch } from '../../lib/coreAuth';
import React, { useState, useRef, useEffect, useLayoutEffect, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { useUIStore } from '../../store/useUIStore';
import { useShallow } from 'zustand/react/shallow';
import { useChatStore, DEFAULT_PROJECT_ID, broadcastProjectRemoval } from '../../store/useChatStore';
import { useSettingsStore } from '../../store/useSettingsStore';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { useProfileStore, DEFAULT_PROFILE_ID } from '../../store/useProfileStore';
import { useBotsStore } from '../../store/useBotsStore';
import {
  botSessionIdsForProfile,
  canonicalBotChatId,
  planProjectChatRemoval,
} from '../../lib/bots';
import { persistProjectChatRemoval } from '../../lib/chatPersistence';
import { CreateProjectModal } from './CreateProjectModal';
import { SidebarRail } from './SidebarRail';
import { ProfileSwitcher } from '../profiles/ProfileSwitcher';
import { WorkingDots } from '../chat/TurnStepsCard';
import { ProjectItem } from '../../types';

interface MenuCoords {
  top: number;
  left: number;
  maxHeight?: number;
  originClass?: string;
}

const EMPTY_SESSION_MESSAGES: any[] = [];

interface MenuAnchor {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export const Sidebar: React.FC = () => {
  const { isBotsOpen, setBotsOpen, pendingApprovals } = useUIStore(
    useShallow((state) => ({
      isBotsOpen: state.isBotsOpen,
      setBotsOpen: state.setBotsOpen,
      pendingApprovals: state.pendingApprovals,
    }))
  );

  const {
    projects,
    addProject,
    updateProject,
    removeProject,
    togglePinProject,
    toggleExpandProject,
  } = useWorkspaceStore();

  const activeSessionId = useChatStore((state) => state.activeSessionId);
  const streamingSessions = useChatStore((state) => state.streamingSessions);
  const {
    setActiveSession,
    createNewChat,
    setSessionParent,
    renameSession,
    togglePinSession,
    toggleUnreadSession,
    moveSessionToProject,
    setSessionSection,
    archiveSession,
    unarchiveSession,
    deleteSession,
    deleteProjectSessions,
  } = useChatStore(
    useShallow((state) => ({
      setActiveSession: state.setActiveSession,
      createNewChat: state.createNewChat,
      setSessionParent: state.setSessionParent,
      renameSession: state.renameSession,
      togglePinSession: state.togglePinSession,
      toggleUnreadSession: state.toggleUnreadSession,
      moveSessionToProject: state.moveSessionToProject,
      setSessionSection: state.setSessionSection,
      archiveSession: state.archiveSession,
      unarchiveSession: state.unarchiveSession,
      deleteSession: state.deleteSession,
      deleteProjectSessions: state.deleteProjectSessions,
    }))
  );
  // Sidebar only needs metadata. Subscribe to a primitive signature so
  // streaming message text changes do not re-render the whole sidebar.
  const sessionMetaKey = useChatStore((state) =>
    state.sessions
      .map((session) =>
        [
          session.id,
          session.title,
          session.projectId || '',
          session.isPinned ? 1 : 0,
          session.isUnread ? 1 : 0,
          session.isArchived ? 1 : 0,
          session.section || '',
          session.messages.length,
        ].join(':')
      )
      .join('|')
  );
  const sessions = useMemo(
    () =>
      useChatStore.getState().sessions.map((session) => ({
        ...session,
        messages: EMPTY_SESSION_MESSAGES,
      })),
    [sessionMetaKey]
  );

  // A Bot is a Profile: the canonical session is identified by exact id
  // `bot-<currentProfileId>` only. Title, description, projectId and the Work
  // group never decide this, so a normal Work chat titled "Bot Chat" stays a
  // normal Work row.
  const currentProfileId =
    useProfileStore((state) => state.currentProfileId) || DEFAULT_PROFILE_ID;
  const canonicalBotSessionId = canonicalBotChatId(currentProfileId);
  // Matches the Core's private session ids for this Profile, so project
  // removal can never delete a Bot transcript (current or legacy mirror).
  const knownBots = useBotsStore((state) => state.bots);
  const botSessionIds = useMemo(
    () => botSessionIdsForProfile(currentProfileId, knownBots),
    [currentProfileId, knownBots]
  );

  // Hover & selection states
  const [hoveredSessionId, setHoveredSessionId] = useState<string | null>(null);
  const [showCreateProjectModal, setShowCreateProjectModal] = useState(false);
  // The conversation panel starts open. Collapsing only hides the right
  // portion; it stays mounted so search text and list scroll are retained.
  const [isConversationPanelOpen, setIsConversationPanelOpen] = useState(true);
  const showConversationPanel = isConversationPanelOpen && !isBotsOpen;

  // Context Menu state
  const [activeMenuProjectId, setActiveMenuProjectId] = useState<string | null>(null);
  const [activeMenuSessionId, setActiveMenuSessionId] = useState<string | null>(null);
  const [deleteArmedSessionId, setDeleteArmedSessionId] = useState<string | null>(null);
  const [deleteArmedProjectId, setDeleteArmedProjectId] = useState<string | null>(null);
  const projectRemovalInFlight = useRef(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [dragOverProjectId, setDragOverProjectId] = useState<string | null>(null);
  const [menuCoords, setMenuCoords] = useState<MenuCoords | null>(null);
  const [menuAnchor, setMenuAnchor] = useState<MenuAnchor | null>(null);
  const [collapsedSections, setCollapsedSections] = useState<Record<'pinned' | 'projects' | 'work', boolean>>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('cortex-sidebar-sections') || '{}');
      return { pinned: Boolean(saved.pinned), projects: Boolean(saved.projects), work: Boolean(saved.work) };
    } catch {
      return { pinned: false, projects: false, work: false };
    }
  });
  const toggleSection = (key: 'pinned' | 'projects' | 'work') => {
    setCollapsedSections((previous) => {
      const next = { ...previous, [key]: !previous[key] };
      try {
        localStorage.setItem('cortex-sidebar-sections', JSON.stringify(next));
      } catch {}
      return next;
    });
  };
  const expandSection = (key: 'pinned' | 'projects' | 'work') => {
    setCollapsedSections((previous) => {
      if (!previous[key]) return previous;
      const next = { ...previous, [key]: false };
      try {
        localStorage.setItem('cortex-sidebar-sections', JSON.stringify(next));
      } catch {}
      return next;
    });
  };

  // Submenu states
  const [sessionSubmenu, setSessionSubmenu] = useState<'project' | 'section' | 'copy' | 'openWith' | null>(null);
  const [projectSubmenu, setProjectSubmenu] = useState<'section' | null>(null);

  // Inline rename states
  const [editingProjectId, setEditingProjectId] = useState<string | null>(null);
  const [editingProjectName, setEditingProjectName] = useState<string>('');
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [editingSessionTitle, setEditingSessionTitle] = useState<string>('');

  // Toast feedback
  const [toastText, setToastText] = useState<string | null>(null);
  const [toastKind, setToastKind] = useState<'success' | 'error'>('success');

  const menuRef = useRef<HTMLDivElement>(null);
  const conversationPanelRef = useRef<HTMLDivElement>(null);
  const toastTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  const showToast = (msg: string, kind: 'success' | 'error' = 'success') => {
    if (toastTimeoutRef.current) clearTimeout(toastTimeoutRef.current);
    setToastKind(kind);
    setToastText(msg);
    toastTimeoutRef.current = setTimeout(() => {
      setToastText(null);
    }, kind === 'error' ? 5000 : 2200);
  };

  // Close menus on outside click or escape
  useEffect(() => {
    const handleOutsideClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        closeAllMenus();
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        closeAllMenus();
        setEditingSessionId(null);
        setEditingProjectId(null);
      }

      const target = e.target as HTMLElement | null;
      if (target?.closest('input, textarea, [contenteditable="true"]')) return;

      // macOS shortcuts when session is active
      if (activeSessionId) {
        // ⌥⌘R: Rename
        if (e.altKey && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'r') {
          e.preventDefault();
          const cur = sessions.find((s) => s.id === activeSessionId);
          if (cur) {
            setEditingSessionId(cur.id);
            setEditingSessionTitle(cur.title);
          }
        }
        // ⌥⌘P: Toggle Pin
        if (e.altKey && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'p') {
          e.preventDefault();
          togglePinSession(activeSessionId);
        }
        // ⇧⌘U: Mark as unread / read
        if (e.shiftKey && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'u') {
          e.preventDefault();
          toggleUnreadSession(activeSessionId);
        }
        // ⇧⌘A: Archive
        if (e.shiftKey && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a') {
          e.preventDefault();
          archiveSession(activeSessionId);
        }
      }
    };

    if (activeMenuProjectId || activeMenuSessionId) {
      document.addEventListener('mousedown', handleOutsideClick);
      window.addEventListener('scroll', closeAllMenus, true);
    }
    window.addEventListener('keydown', handleKeyDown);

    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
      window.removeEventListener('scroll', closeAllMenus, true);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [activeMenuProjectId, activeMenuSessionId, activeSessionId, sessions, togglePinSession, toggleUnreadSession, archiveSession]);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu || !menuAnchor || (!activeMenuProjectId && !activeMenuSessionId)) return;
    const reposition = () => {
      const width = menu.offsetWidth || 224;
      // Get natural unconstrained height of content so no options are truncated
      const naturalHeight = menu.scrollHeight || (activeMenuSessionId ? 430 : 260);
      const margin = 12;
      const gap = 6;
      const maxAvailableHeight = window.innerHeight - 2 * margin;
      const maxHeight = Math.min(naturalHeight, maxAvailableHeight);

      const spaceBelow = window.innerHeight - menuAnchor.bottom - margin - gap;
      const spaceAbove = menuAnchor.top - margin - gap;

      let top: number;
      let originClass: string;

      if (spaceBelow >= naturalHeight) {
        // Fits comfortably below anchor
        top = menuAnchor.bottom + gap;
        originClass = 'origin-top-left ios-spring-pop-tl';
      } else if (spaceAbove >= naturalHeight) {
        // Fits comfortably above anchor
        top = menuAnchor.top - gap - naturalHeight;
        originClass = 'origin-bottom-left ios-spring-pop-bl';
      } else {
        // Anchor is in the middle: align within viewport so all options remain 100% visible
        if (spaceBelow >= spaceAbove) {
          top = Math.max(margin, window.innerHeight - naturalHeight - margin);
          originClass = 'origin-top-left ios-spring-pop-tl';
        } else {
          top = Math.min(
            window.innerHeight - naturalHeight - margin,
            Math.max(margin, menuAnchor.top - gap - naturalHeight)
          );
          originClass = 'origin-bottom-left ios-spring-pop-bl';
        }
      }

      const left = Math.max(
        margin,
        Math.min(menuAnchor.left - 8, window.innerWidth - width - margin)
      );

      setMenuCoords((previous) => {
        if (
          previous &&
          Math.abs(previous.top - top) < 1 &&
          Math.abs(previous.left - left) < 1 &&
          Math.abs((previous.maxHeight ?? 0) - maxHeight) < 1 &&
          previous.originClass === originClass
        ) {
          return previous;
        }
        return { top, left, maxHeight, originClass };
      });
    };
    reposition();
    const observer = new ResizeObserver(reposition);
    observer.observe(menu);
    window.addEventListener('resize', reposition);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', reposition);
    };
  }, [activeMenuProjectId, activeMenuSessionId, menuAnchor]);

  const closeAllMenus = () => {
    setActiveMenuProjectId(null);
    setActiveMenuSessionId(null);
    setMenuCoords(null);
    setMenuAnchor(null);
    setSessionSubmenu(null);
    setProjectSubmenu(null);
  };

  // The rail's Conversations item returns from the Bots page to the previously
  // active conversation and reveals the list. It never selects another chat.
  const openConversationPanel = () => {
    if (isBotsOpen) setBotsOpen(false);
    setIsConversationPanelOpen(true);
  };

  const toggleConversationPanel = () => {
    if (isBotsOpen) {
      openConversationPanel();
      return;
    }
    if (isConversationPanelOpen) {
      // Portaled context menus are outside the clipped panel; dismiss them
      // rather than leaving an anchor floating over the collapsed rail.
      closeAllMenus();
      setEditingSessionId(null);
      setEditingProjectId(null);
      const activeElement = document.activeElement;
      if (
        activeElement instanceof HTMLElement &&
        conversationPanelRef.current?.contains(activeElement)
      ) {
        activeElement.blur();
      }
    }
    setIsConversationPanelOpen((open) => !open);
  };

  useEffect(() => {
    const handleToggleSidebar = () => {
      toggleConversationPanel();
    };
    const handleFocusSearch = () => {
      openConversationPanel();
      window.requestAnimationFrame(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      });
    };
    window.addEventListener('cortex-toggle-sidebar', handleToggleSidebar);
    window.addEventListener('cortex-focus-sidebar-search', handleFocusSearch);
    return () => {
      window.removeEventListener('cortex-toggle-sidebar', handleToggleSidebar);
      window.removeEventListener('cortex-focus-sidebar-search', handleFocusSearch);
    };
  });

  // Open Project context menu
  const openProjectMenu = (e: React.MouseEvent, projectId: string) => {
    e.stopPropagation();
    e.preventDefault();
    const isContextMenu = e.button === 2 || e.type === 'contextmenu';
    const menuWidth = 208;
    const menuHeight = 260;
    const margin = 12;
    const gap = 6;
    let top = 0;
    let left = 0;
    let originClass = 'origin-top-left ios-spring-pop-tl';

    if (isContextMenu) {
      left = Math.max(margin, Math.min(e.clientX, window.innerWidth - menuWidth - margin));
      if (e.clientY + menuHeight + margin > window.innerHeight) {
        top = Math.max(margin, e.clientY - menuHeight);
        originClass = 'origin-bottom-left ios-spring-pop-bl';
      } else {
        top = e.clientY + 2;
        originClass = 'origin-top-left ios-spring-pop-tl';
      }
      setMenuAnchor({ top: e.clientY, bottom: e.clientY, left: e.clientX, right: e.clientX });
    } else {
      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
      left = Math.max(margin, Math.min(rect.left - 8, window.innerWidth - menuWidth - margin));
      if (rect.bottom + menuHeight + gap + margin > window.innerHeight) {
        if (rect.top - menuHeight - gap >= margin) {
          top = rect.top - menuHeight - gap;
          originClass = 'origin-bottom-left ios-spring-pop-bl';
        } else {
          top = Math.max(margin, window.innerHeight - menuHeight - margin);
          originClass = 'origin-bottom-left ios-spring-pop-bl';
        }
      } else {
        top = rect.bottom + gap;
        originClass = 'origin-top-left ios-spring-pop-tl';
      }
      setMenuAnchor({ top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right });
    }

    setMenuCoords({ top, left, maxHeight: menuHeight, originClass });
    setActiveMenuProjectId((prev) => (prev === projectId ? null : projectId));
    setActiveMenuSessionId(null);
    setProjectSubmenu(null);
    setSessionSubmenu(null);
  };

  // Open Session context menu (Matching Figure 4: media_1794762438133_8fee2775.png)
  const openSessionMenu = (e: React.MouseEvent, sessionId: string) => {
    e.stopPropagation();
    e.preventDefault();
    const isContextMenu = e.button === 2 || e.type === 'contextmenu';
    const menuWidth = 224;
    const menuHeight = 430;
    const margin = 12;
    const gap = 6;
    let top = 0;
    let left = 0;
    let originClass = 'origin-top-left ios-spring-pop-tl';

    if (isContextMenu) {
      left = Math.max(margin, Math.min(e.clientX, window.innerWidth - menuWidth - margin));
      if (e.clientY + menuHeight + margin > window.innerHeight) {
        top = Math.max(margin, e.clientY - menuHeight);
        originClass = 'origin-bottom-left ios-spring-pop-bl';
      } else {
        top = e.clientY + 2;
        originClass = 'origin-top-left ios-spring-pop-tl';
      }
      setMenuAnchor({ top: e.clientY, bottom: e.clientY, left: e.clientX, right: e.clientX });
    } else {
      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
      left = Math.max(margin, Math.min(rect.left - 8, window.innerWidth - menuWidth - margin));
      if (rect.bottom + menuHeight + gap + margin > window.innerHeight) {
        if (rect.top - menuHeight - gap >= margin) {
          top = rect.top - menuHeight - gap;
          originClass = 'origin-bottom-left ios-spring-pop-bl';
        } else {
          top = Math.max(margin, window.innerHeight - menuHeight - margin);
          originClass = 'origin-bottom-left ios-spring-pop-bl';
        }
      } else {
        top = rect.bottom + gap;
        originClass = 'origin-top-left ios-spring-pop-tl';
      }
      setMenuAnchor({ top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right });
    }

    setMenuCoords({ top, left, maxHeight: menuHeight, originClass });
    setActiveMenuSessionId((prev) => (prev === sessionId ? null : sessionId));
    setActiveMenuProjectId(null);
    setSessionSubmenu(null);
    setProjectSubmenu(null);
  };

  // Project Actions
  const handleCreateProject = (
    name: string,
    folderPath?: string,
    memoryMode?: string,
    folderKind?: 'code' | 'work'
  ) => {
    const id = addProject({
      name,
      folderPath,
      folderKind: folderKind ?? (folderPath ? 'code' : 'work'),
      memoryMode,
      isExpanded: true,
      isPinned: false,
    });
    createNewChat(id);
  };

  const handleStartEditProject = (project: ProjectItem) => {
    setEditingProjectId(project.id);
    setEditingProjectName(project.name);
    closeAllMenus();
  };

  const handleSaveEditProject = (id: string) => {
    if (editingProjectName.trim()) {
      updateProject(id, { name: editingProjectName.trim() });
    }
    setEditingProjectId(null);
  };

  const handleRevealInFinder = async (folderPath?: string) => {
    const target =
      folderPath ||
      projects.find((project) => project.id === DEFAULT_PROJECT_ID)?.folderPath ||
      projects[0]?.folderPath;
    if (!target) {
      showToast('该项目没有本地目录');
      closeAllMenus();
      return;
    }
    try {
      let bridgeBase = 'http://127.0.0.1:8765';
      try {
        const parsed = new URL(
          useSettingsStore.getState().coreBridge.serverUrl || 'ws://127.0.0.1:8765/agent'
        );
        bridgeBase = `${parsed.protocol === 'wss:' ? 'https:' : 'http:'}//${parsed.host}`;
      } catch {}
      const res = await coreFetch(`${bridgeBase}/api/open-finder`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: target }),
      });
      if (!res.ok) throw new Error('open-finder failed');
      showToast('已在 Finder 中定位目录');
    } catch (err) {
      console.warn('Failed to reveal in Finder:', err);
      showToast('无法在 Finder 中定位目录');
    }
    closeAllMenus();
  };

  // Session Actions
  const handleStartRenameSession = (session: { id: string; title: string }) => {
    setEditingSessionId(session.id);
    setEditingSessionTitle(session.title);
    closeAllMenus();
  };

  const handleSaveRenameSession = (id: string) => {
    if (editingSessionTitle.trim()) {
      renameSession(id, editingSessionTitle.trim());
    }
    setEditingSessionId(null);
  };

  const handleShareSession = (sessionId: string) => {
    // Read from live store so real messages (not EMPTY_SESSION_MESSAGES) are copied.
    const s = useChatStore.getState().sessions.find((x) => x.id === sessionId);
    if (!s) return;
    const content = `# ${s.title}\n*Cortex Session (${s.lastUpdated})*\n\n` +
      s.messages
        .map((m) => `### ${m.role === 'user' ? '👤 User' : '🤖 Cortex'}\n${m.content}`)
        .join('\n\n---\n\n');
    navigator.clipboard.writeText(content);
    showToast('已复制完整对话 Markdown 分享内容');
    closeAllMenus();
  };

  const handleCopyAction = (type: 'link' | 'content' | 'id', sessionId: string) => {
    const s = useChatStore.getState().sessions.find((x) => x.id === sessionId);
    if (!s) return;
    if (type === 'link') {
      navigator.clipboard.writeText(`cortex://chat/${s.id}`);
      showToast('已复制会话链接到剪贴板');
    } else if (type === 'id') {
      navigator.clipboard.writeText(s.id);
      showToast('已复制会话 ID 到剪贴板');
    } else {
      const fullText = s.messages.map((m) => `${m.role}: ${m.content}`).join('\n\n');
      navigator.clipboard.writeText(fullText || s.title);
      showToast('已复制对话完整文本到剪贴板');
    }
    closeAllMenus();
  };

  const handleOpenInNewWindow = (sessionId: string) => {
    try {
      const source = sessions.find((item) => item.id === sessionId);
      // Open a new conversation inside THIS app window: it may read its
      // opener (parentSessionId flows into the mention allow-list) and
      // continue the task. No separate app window is spawned.
      const newId = createNewChat(source?.projectId ?? null);
      setSessionParent(newId, sessionId);
      setActiveSession(newId);
      showToast('已创建新对话（可继续原任务）');
    } catch {
      showToast('无法创建新对话');
    }
    closeAllMenus();
  };

  const sortedProjects = [...projects].sort((a, b) => (b.isPinned ? 1 : 0) - (a.isPinned ? 1 : 0));
  // The canonical Bot Chat is opened from the Bots modal, not from an ordinary
  // sidebar row. Excluding it from every grouping by exact id prevents a
  // renamed, pinned, archived or project-assigned Bot Chat from appearing under
  // Work/projects/pinned/archived. Search intentionally keeps its normal
  // session behavior, and an ordinary chat titled "Bot Chat" with a different
  // id still renders normally.
  const groupedSessions = sessions.filter((session) => session.id !== canonicalBotSessionId);
  const registeredProjectIds = new Set(projects.map((project) => project.id));
  const hasDefaultProject = registeredProjectIds.has(DEFAULT_PROJECT_ID);
  const unassignedSessions = groupedSessions
    .filter(
      (session) =>
        (!session.projectId || (session.projectId === DEFAULT_PROJECT_ID && !hasDefaultProject)) &&
        !session.isArchived &&
        !session.isPinned
    )
    .sort((a, b) => (b.isPinned ? 1 : 0) - (a.isPinned ? 1 : 0));
  const missingProjectSessions = groupedSessions.filter(
    (session) =>
      session.projectId &&
      session.projectId !== DEFAULT_PROJECT_ID &&
      !registeredProjectIds.has(session.projectId) &&
      !session.isArchived &&
      !session.isPinned
  );
  // Pinned conversations get their own top section and leave their home lists.
  const pinnedSessions = groupedSessions.filter((s) => s.isPinned && !s.isArchived);
  const pinnedProjects = sortedProjects.filter((project) => project.isPinned);
  const regularProjects = sortedProjects.filter((project) => !project.isPinned);
  const searchTerm = searchQuery.trim().toLowerCase();
  const searchResults = searchTerm
    ? useChatStore.getState().sessions
        .filter(
          (session) =>
            !session.isArchived &&
            (session.title.toLowerCase().includes(searchTerm) ||
              session.messages.some((message) =>
                (message.content || '').toLowerCase().includes(searchTerm)
              ))
        )
        .slice(0, 50)
    : [];
  const archivedSessions = groupedSessions.filter((session) => session.isArchived);

  const renderSessionRow = (session: (typeof sessions)[0]) => {
    const isActive = session.id === activeSessionId;
    const isHovered = hoveredSessionId === session.id;
    const isMenuOpen = activeMenuSessionId === session.id;
    const isWorking = Boolean(streamingSessions[session.id]);
    const needsApproval = pendingApprovals.some((req) => req.sessionId === session.id);
    const showRowActions = isHovered || isMenuOpen;

    return (
      <div
        key={session.id}
        draggable
        onDragStart={(event) => {
          event.dataTransfer.setData('text/cortex-session', session.id);
          event.dataTransfer.effectAllowed = 'move';
        }}
        onClick={() => {
          if (session.isArchived) unarchiveSession(session.id);
          setActiveSession(session.id);
          if (session.isUnread) toggleUnreadSession(session.id);
        }}
        onContextMenu={(e) => openSessionMenu(e, session.id)}
        onMouseEnter={() => setHoveredSessionId(session.id)}
        onMouseLeave={() => setHoveredSessionId(null)}
        className={`flex items-center justify-between px-3 py-2 rounded-xl cursor-pointer text-xs transition-[background-color,border-color,color,box-shadow,transform] duration-150 ios-spring-press-subtle relative group border ${
          isActive
            ? 'bg-white text-blue-600 font-semibold border-slate-200/80 shadow-[0_1px_3px_rgba(15,23,42,0.06)]'
            : 'border-transparent text-slate-600 hover:text-slate-900 hover:bg-white/65 font-medium'
        }`}
      >
        {/* Left: Unread dot + Title */}
        <div className="flex items-center min-w-0 flex-1 pr-2">
          {session.isUnread && !isWorking && !needsApproval && (
            <span
              className="w-2 h-2 rounded-full bg-blue-500 mr-2 shrink-0 shadow-xs"
              title="未读"
            />
          )}
          {editingSessionId === session.id ? (
            <input
              type="text"
              value={editingSessionTitle}
              onChange={(e) => setEditingSessionTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleSaveRenameSession(session.id);
                if (e.key === 'Escape') setEditingSessionId(null);
              }}
              onBlur={() => handleSaveRenameSession(session.id)}
              autoFocus
              onClick={(e) => e.stopPropagation()}
              className="bg-white border border-blue-400 rounded px-1.5 py-0.5 text-xs font-semibold text-slate-800 outline-none w-full shadow-inner"
            />
          ) : (
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="truncate text-xs leading-5">{session.title}</span>
              {session.section && (
                <span className="shrink-0 text-[8px] px-1 py-0.2 rounded bg-slate-200/70 text-slate-500">
                  {session.section}
                </span>
              )}
            </div>
          )}
        </div>

        {/* Right: Working 2x2 dots / approval dot when idle (hidden cleanly when hover actions appear) */}
        {(needsApproval || isWorking) && (
          <div
            className={`shrink-0 flex items-center transition-opacity duration-150 ${
              showRowActions ? 'opacity-0' : 'opacity-100 group-hover:opacity-0'
            }`}
          >
            {needsApproval ? (
              <span
                data-session-approval="true"
                className="w-2 h-2 rounded-full bg-amber-500 animate-pulse"
                title="等待确认"
              />
            ) : (
              <WorkingDots
                size="sm"
                data-session-working="true"
                className={isActive ? 'text-blue-600' : 'text-blue-500'}
                title="正在工作中"
              />
            )}
          </div>
        )}

        {/* Right: Hover-only ... and 📌 action buttons (zero layout jitter when hidden) */}
        <div
          data-session-actions="true"
          className={`absolute right-1.5 top-1/2 -translate-y-1/2 flex items-center gap-0.5 rounded-lg px-1 py-0.5 transition-opacity duration-150 ${
            showRowActions
              ? 'opacity-100 pointer-events-auto'
              : 'opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto'
          } ${
            isMenuOpen
              ? 'bg-white shadow-xs border border-slate-200/70'
              : isActive
                ? 'bg-white/95'
                : 'bg-slate-50/90 backdrop-blur-xs'
          }`}
        >
          <button
            type="button"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => openSessionMenu(e, session.id)}
            className={`w-5 h-5 rounded-md hover:bg-slate-100 hover:text-slate-800 flex items-center justify-center transition-colors cursor-pointer ${
              isMenuOpen ? 'bg-slate-100 text-slate-900' : 'text-slate-400'
            }`}
            title="更多选项"
          >
            <span className="material-symbols-outlined text-[15px]">more_horiz</span>
          </button>

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              const willPin = !session.isPinned;
              togglePinSession(session.id);
              expandSection(willPin ? 'pinned' : 'work');
            }}
            className={`w-5 h-5 rounded-md hover:bg-slate-100 flex items-center justify-center transition-colors cursor-pointer ${
              session.isPinned
                ? 'text-blue-600'
                : 'text-slate-400 hover:text-slate-700'
            }`}
            title={session.isPinned ? '取消置顶' : '置顶'}
          >
            <span className="material-symbols-outlined text-[14px]">
              push_pin
            </span>
          </button>
        </div>
      </div>
    );
  };

  const renderSectionHeader = (
    key: 'pinned' | 'projects' | 'work',
    label: string,
    count?: number,
    actions?: React.ReactNode
  ) => (
    <div className="flex items-center px-2">
      <button
        type="button"
        onClick={() => toggleSection(key)}
        className="flex items-center gap-1 px-1.5 py-1 text-[11px] font-semibold text-slate-500 hover:bg-white/40 rounded-lg transition-colors"
      >
        <span>{label}</span>
        {typeof count === 'number' && count > 0 && (
          <span className="text-[9px] font-mono text-slate-400/80">{count}</span>
        )}
        <span
          className={`material-symbols-outlined text-[14px] text-slate-400 transition-transform ${
            collapsedSections[key] ? '' : 'rotate-90'
          }`}
        >
          chevron_right
        </span>
      </button>
      {actions && <div className="ml-auto flex items-center gap-0.5">{actions}</div>}
    </div>
  );

  const conversationPanel = (
    <>
      {/* Toast Feedback */}
      {toastText && typeof document !== 'undefined' && createPortal(
        <div className={`fixed bottom-6 left-1/2 -translate-x-1/2 bg-slate-900/90 text-white text-xs px-4 py-2 rounded-xl backdrop-blur-md shadow-2xl z-[9999] animate-in fade-in zoom-in-95 duration-200 flex items-center gap-2 ${toastKind === 'error' ? 'ring-1 ring-rose-400/60' : ''}`}>
          <span className={`material-symbols-outlined text-[16px] ${toastKind === 'error' ? 'text-rose-400' : 'text-emerald-400'}`}>
            {toastKind === 'error' ? 'error' : 'check_circle'}
          </span>
          <span>{toastText}</span>
        </div>,
        document.body
      )}

      <div className="flex shrink-0 flex-col gap-2 px-3 pb-1 pt-2.5">
        <header className="flex h-9 items-center gap-2.5 px-2.5">
          <img src="/cortex-logo.png" alt="" width={28} height={28}
            className="h-7 w-7 shrink-0 object-contain" draggable={false} />
          <span className="text-sm font-semibold tracking-tight text-slate-900">Cortex</span>
        </header>
        <ProfileSwitcher />

        <button
          type="button"
          onClick={() => {
            // The primary New Conversation button creates a standalone chat,
            // outside any project. Project chats are created from a folder.
            createNewChat(null);
          }}
          className="group flex min-h-9 w-full items-center gap-2 px-2.5 rounded-xl bg-white/75 hover:bg-white text-blue-600 border border-slate-200/70 font-semibold shadow-xs cursor-pointer ios-spring-button focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
        >
          <span aria-hidden="true" className="material-symbols-outlined text-[16px] text-blue-600 group-hover:rotate-90 transition-transform duration-150 motion-reduce:transition-none">
            add
          </span>
          <span className="text-xs">新建对话</span>
        </button>
        <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-white/55 border border-slate-200/60 focus-within:border-slate-300 focus-within:bg-white/80 transition-colors">
          <span aria-hidden="true" className="material-symbols-outlined text-[15px] text-slate-400">search</span>
          <input
            ref={searchInputRef}
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                setSearchQuery('');
                event.currentTarget.blur();
              }
            }}
            placeholder="搜索会话..."
            aria-label="搜索会话"
            className="w-full bg-transparent text-[11px] text-slate-700 placeholder-slate-400 outline-none"
          />
          {searchQuery ? (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="w-4 h-4 rounded-full hover:bg-slate-200/70 text-slate-400 flex items-center justify-center shrink-0"
              title="清除搜索"
            >
              <span className="material-symbols-outlined text-[12px]">close</span>
            </button>
          ) : (
            <kbd className="hidden sm:inline-flex items-center rounded border border-slate-200/80 bg-white/80 px-1 py-0.5 font-mono text-[9px] leading-none text-slate-400 shrink-0">
              ⌘K
            </kbd>
          )}
        </div>
      </div>

      {/* ================= 4. Project Folders & Threads List ================= */}
      <div className="px-2 pt-1 flex-1 overflow-y-auto no-scrollbar space-y-1">
        {searchTerm ? (
          <div className="space-y-0.5 pb-2">
            <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
              搜索结果 · {searchResults.length}
            </div>
            {searchResults.length === 0 ? (
              <p className="px-3 py-4 text-[11px] text-slate-400">没有匹配的会话</p>
            ) : (
              searchResults.map((session) => {
                const project = projects.find(
                  (item) => item.id === (session.projectId || DEFAULT_PROJECT_ID)
                );
                return (
                  <div
                    key={session.id}
                    onClick={() => {
                      setActiveSession(session.id);
                      if (session.isUnread) toggleUnreadSession(session.id);
                      setSearchQuery('');
                    }}
                    className={`px-3 py-1.5 rounded-xl cursor-pointer transition-colors ${
                      session.id === activeSessionId
                        ? 'bg-white/80 text-blue-700'
                        : 'hover:bg-white/50 text-slate-600'
                    }`}
                  >
                    <div className="text-[11px] font-medium truncate">{session.title}</div>
                    <div className="text-[9px] text-slate-400 truncate">
                      {project?.name || 'Work'} · {session.lastUpdated}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        ) : (
          <>
            {/* 0. Pinned conversations */}
            {(pinnedSessions.length > 0 || pinnedProjects.length > 0) && (
              <div className="space-y-0.5 mb-1.5">
                {renderSectionHeader(
                  'pinned',
                  '置顶',
                  pinnedSessions.length + pinnedProjects.length
                )}
                <div
                  className={`grid transition-[grid-template-rows,opacity] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                    collapsedSections.pinned
                      ? 'grid-rows-[0fr] opacity-0 pointer-events-none'
                      : 'grid-rows-[1fr] opacity-100'
                  }`}
                >
                  <div className="overflow-hidden">
                    <div className="space-y-0.5 pt-0.5">
                    {pinnedSessions.map((session) => renderSessionRow(session))}
                    {pinnedProjects.map((project) => {
                      const projectSessions = groupedSessions
                        .filter(
                          (session) =>
                            session.projectId === project.id &&
                            !session.isArchived &&
                            !session.isPinned
                        )
                        .sort((a, b) => (b.isPinned ? 1 : 0) - (a.isPinned ? 1 : 0));
                      return (
                        <div key={`pinned-project-${project.id}`}>
                          <div
                            onClick={() => toggleExpandProject(project.id)}
                            onContextMenu={(event) => openProjectMenu(event, project.id)}
                            className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl hover:bg-white/50 cursor-pointer text-slate-700 group"
                          >
                            <span
                              className={`material-symbols-outlined text-[13px] text-slate-400 transition-transform ${
                                project.isExpanded ? 'rotate-90' : 'rotate-0'
                              }`}
                            >
                              chevron_right
                            </span>
                            <span className="material-symbols-outlined text-[16px] text-blue-600">
                              {project.isExpanded ? 'folder_open' : 'folder'}
                            </span>
                            <span className="text-xs font-semibold truncate">{project.name}</span>
                            <span className="material-symbols-outlined text-[12px] text-blue-500">
                              push_pin
                            </span>
                            <div className={`ml-auto flex items-center gap-0.5 transition-opacity ${activeMenuProjectId === project.id ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'}`}>
                              <button
                                onMouseDown={(event) => event.stopPropagation()}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  openProjectMenu(event, project.id);
                                }}
                                className="w-5 h-5 rounded hover:bg-white/80 flex items-center justify-center text-slate-400 hover:text-slate-700"
                                title="项目操作"
                              >
                                <span className="material-symbols-outlined text-[14px]">more_horiz</span>
                              </button>
                              <button
                                onClick={(event) => {
                                  event.stopPropagation();
                                  createNewChat(project.id);
                                }}
                                className="w-5 h-5 rounded hover:bg-white/80 flex items-center justify-center text-slate-400 hover:text-slate-700"
                                title={`在「${project.name}」下新建对话`}
                              >
                                <span className="material-symbols-outlined text-[14px]">add</span>
                              </button>
                            </div>
                          </div>
                          <div
                            className={`grid transition-[grid-template-rows,opacity] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                              project.isExpanded
                                ? 'grid-rows-[1fr] opacity-100'
                                : 'grid-rows-[0fr] opacity-0 pointer-events-none'
                            }`}
                          >
                            <div className="overflow-hidden">
                              <div className="space-y-0.5 pl-3 pr-1 pt-1 pb-0.5">
                                {projectSessions.length === 0 ? (
                                  <div className="px-3 py-1 text-[10px] text-slate-400 italic">
                                    暂无会话
                                  </div>
                                ) : (
                                  projectSessions.map((session) => renderSessionRow(session))
                                )}
                              </div>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* 1. Projects category: always visible even when all projects are removed or pinned */}
            <div className="space-y-0.5 mb-1" data-sidebar-section="projects">
              {renderSectionHeader(
                'projects',
                '项目',
                regularProjects.length,
                <>
                  <button
                    onClick={() => {
                      const input = document.querySelector<HTMLInputElement>(
                        'input[placeholder="搜索会话..."]'
                      );
                      input?.focus();
                    }}
                    className="w-6 h-6 rounded hover:bg-white/60 text-slate-400 hover:text-slate-700 flex items-center justify-center"
                    title="筛选会话"
                  >
                    <span className="material-symbols-outlined text-[15px]">filter_list</span>
                  </button>
                  <button
                    onClick={() => setShowCreateProjectModal(true)}
                    className="w-6 h-6 rounded hover:bg-white/60 hover:text-slate-700 transition-colors flex items-center justify-center text-slate-400 cursor-pointer"
                    title="创建项目 / 添加本地文件夹"
                  >
                    <span className="material-symbols-outlined text-[16px]">create_new_folder</span>
                  </button>
                </>
              )}
              <div
                className={`grid transition-[grid-template-rows,opacity] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                  collapsedSections.projects
                    ? 'grid-rows-[0fr] opacity-0 pointer-events-none'
                    : 'grid-rows-[1fr] opacity-100'
                }`}
              >
                <div className="overflow-hidden">
                  <div className="space-y-0.5 pt-0.5">
              {regularProjects.length === 0 && (
                <div className="px-3 py-1.5 text-[11px] text-slate-400 italic">
                  {projects.length === 0 ? '暂无项目' : '暂无未置顶项目'}
                </div>
              )}
              {regularProjects.map((project) => {
              const projectSessions = groupedSessions
                .filter(
                  (s) => s.projectId === project.id && !s.isArchived && !s.isPinned
                )
                .sort((a, b) => (b.isPinned ? 1 : 0) - (a.isPinned ? 1 : 0));

              return (
                <div key={project.id} className="mb-1 relative">
                  {/* Project Row */}
                  <div
                    onClick={() => toggleExpandProject(project.id)}
                    onContextMenu={(e) => openProjectMenu(e, project.id)}
                    onDragOver={(event) => {
                      event.preventDefault();
                      event.dataTransfer.dropEffect = 'move';
                      setDragOverProjectId(project.id);
                    }}
                    onDragLeave={() => setDragOverProjectId(null)}
                    onDrop={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      const sessionId = event.dataTransfer.getData('text/cortex-session');
                      if (sessionId) {
                        moveSessionToProject(sessionId, project.id);
                        showToast(`已移动到「${project.name}」`);
                      }
                      setDragOverProjectId(null);
                    }}
                    className={`flex items-center justify-between px-3 py-1.5 text-slate-800 hover:bg-white/50 cursor-pointer group rounded-xl transition-colors select-none ${
                      activeMenuProjectId === project.id ? 'bg-white/70 shadow-2xs' : ''
                    } ${dragOverProjectId === project.id ? 'ring-2 ring-blue-300/60 bg-blue-50/60' : ''}`}
                  >
                    <div className="flex items-center gap-1.5 truncate flex-1 min-w-0 mr-1">
                      <span
                        className={`material-symbols-outlined text-[13px] text-slate-400 transition-transform duration-200 shrink-0 ${
                          project.isExpanded ? 'rotate-90' : 'rotate-0'
                        }`}
                      >
                        chevron_right
                      </span>
                      <span className="material-symbols-outlined text-[17px] text-blue-600 shrink-0">
                        {project.isExpanded ? 'folder_open' : 'folder'}
                      </span>
                      {editingProjectId === project.id ? (
                        <input
                          type="text"
                          value={editingProjectName}
                          onChange={(e) => setEditingProjectName(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') handleSaveEditProject(project.id);
                            if (e.key === 'Escape') setEditingProjectId(null);
                          }}
                          onBlur={() => handleSaveEditProject(project.id)}
                          autoFocus
                          onClick={(e) => e.stopPropagation()}
                          className="bg-white border border-blue-400 rounded px-1.5 py-0.5 text-xs font-bold text-slate-800 outline-none w-full shadow-inner"
                        />
                      ) : (
                        <div className="flex items-center gap-1.5 truncate">
                          <span className="font-bold text-xs tracking-tight truncate">
                            {project.name}
                          </span>
                          {project.isPinned && (
                            <span
                              className="material-symbols-outlined text-[13px] text-blue-500 shrink-0"
                              title="已置顶"
                            >
                              push_pin
                            </span>
                          )}
                          {project.section && (
                            <span className="text-[9px] px-1 py-0.2 rounded bg-slate-200/70 text-slate-500 font-normal shrink-0">
                              {project.section}
                            </span>
                          )}
                          {(() => {
                            const kind = project.folderKind ?? (project.folderPath ? 'code' : 'work');
                            return (
                              <span
                                className={`text-[8px] px-1 py-0.2 rounded font-semibold shrink-0 ${
                                  kind === 'code'
                                    ? 'bg-blue-500/10 text-blue-600 border border-blue-500/20'
                                    : 'bg-slate-100 text-slate-500 border border-slate-200'
                                }`}
                                title={kind === 'code' ? '代码项目（Codex 式 code 型）' : '工作项目（work 型）'}
                              >
                                {kind === 'code' ? 'code' : 'work'}
                              </span>
                            );
                          })()}
                        </div>
                      )}
                    </div>

                    {/* Right controls: ... (More Menu) + Add New Chat directly to THIS folder */}
                    <div className="flex items-center gap-0.5 text-slate-400 opacity-0 group-hover:opacity-100 transition-opacity shrink-0">
                      <button
                        type="button"
                        onMouseDown={(e) => e.stopPropagation()}
                        onClick={(e) => openProjectMenu(e, project.id)}
                        className={`w-5 h-5 rounded hover:bg-white/80 hover:text-slate-700 flex items-center justify-center transition-colors cursor-pointer ${
                          activeMenuProjectId === project.id ? 'bg-white text-slate-800 opacity-100' : ''
                        }`}
                        title="项目操作"
                      >
                        <span className="material-symbols-outlined text-[15px]">more_horiz</span>
                      </button>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          createNewChat(project.id);
                        }}
                        className="w-5 h-5 rounded hover:bg-white/80 hover:text-slate-700 flex items-center justify-center transition-colors cursor-pointer"
                        title={`在「${project.name}」下新建对话`}
                      >
                        <span className="material-symbols-outlined text-[15px]">add</span>
                      </button>
                    </div>
                  </div>

                  {/* Threads inside this project: CSS grid-rows transition keeps padding/margins inside the 0fr track so collapse never snaps or stutters */}
                  <div
                    className={`grid transition-[grid-template-rows,opacity] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                      project.isExpanded
                        ? 'grid-rows-[1fr] opacity-100'
                        : 'grid-rows-[0fr] opacity-0 pointer-events-none'
                    }`}
                  >
                    <div className="overflow-hidden">
                      <div className="space-y-0.5 pl-3 pr-1 pt-1 pb-0.5">
                        {projectSessions.length === 0 ? (
                          <div className="px-3 py-1.5 text-[11px] text-slate-400 italic">
                            暂无会话
                          </div>
                        ) : (
                          projectSessions.map((session) => renderSessionRow(session))
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              );
                })}
                  </div>
                </div>
              </div>
            </div>

            {missingProjectSessions.length > 0 && (
              <div className="space-y-0.5 mt-1">
                <p className="px-3 py-1.5 text-[11px] font-semibold text-slate-500">未登记的项目会话</p>
                {missingProjectSessions.map((session) => renderSessionRow(session))}
              </div>
            )}

            {/* 2. Work: independent chats outside projects (always keep section header even when emptied) */}
            <div className="space-y-0.5 mt-1" data-sidebar-section="work">
              {renderSectionHeader(
                'work',
                'Work',
                unassignedSessions.length,
                <button
                  onClick={() => createNewChat(null)}
                  className="w-6 h-6 rounded hover:bg-white/60 text-slate-400 hover:text-slate-700 flex items-center justify-center cursor-pointer"
                  title="新建 Work 对话"
                >
                  <span className="material-symbols-outlined text-[16px]">add</span>
                </button>
              )}
              <div
                className={`grid transition-[grid-template-rows,opacity] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                  collapsedSections.work
                    ? 'grid-rows-[0fr] opacity-0 pointer-events-none'
                    : 'grid-rows-[1fr] opacity-100'
                }`}
              >
                <div className="overflow-hidden">
                  <div className="space-y-0.5 pt-0.5">
                    {unassignedSessions.length === 0 ? (
                      <div className="px-3 py-1.5 text-[11px] text-slate-400 italic">暂无会话</div>
                    ) : (
                      unassignedSessions.map((session) => renderSessionRow(session))
                    )}
                  </div>
                </div>
              </div>
            </div>
          </>
        )}

        {!searchTerm && archivedSessions.length > 0 && (
          <div className="mt-2 pt-1 border-t border-slate-200/60">
            <button
              onClick={() => setShowArchived((value) => !value)}
              className="w-full flex items-center justify-between px-3 py-1.5 rounded-xl text-[11px] text-slate-500 hover:bg-white/50 transition-colors"
            >
              <span className="flex items-center gap-1.5">
                <span className="material-symbols-outlined text-[14px]">inventory_2</span>
                已归档 · {archivedSessions.length}
              </span>
              <span
                className={`material-symbols-outlined text-[14px] transition-transform duration-200 ${
                  showArchived ? 'rotate-180' : 'rotate-0'
                }`}
              >
                expand_more
              </span>
            </button>
            <div
              className={`grid transition-[grid-template-rows,opacity] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                showArchived
                  ? 'grid-rows-[1fr] opacity-100'
                  : 'grid-rows-[0fr] opacity-0 pointer-events-none'
              }`}
            >
              <div className="overflow-hidden">
                <div className="space-y-0.5 pl-2 pt-1 pb-0.5">
                  {archivedSessions.map((session) => (
                    <div
                      key={session.id}
                      className="flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] text-slate-500 hover:bg-white/50"
                    >
                      <span className="truncate flex-1" title={session.title}>
                        {session.title}
                      </span>
                      <button
                        onClick={() => {
                          unarchiveSession(session.id);
                          showToast('已恢复会话');
                        }}
                        className="w-5 h-5 rounded hover:bg-white text-slate-400 hover:text-blue-600 flex items-center justify-center transition-colors"
                        title="恢复会话"
                      >
                        <span className="material-symbols-outlined text-[13px]">unarchive</span>
                      </button>
                      <button
                        onClick={() => {
                          if (deleteArmedSessionId === session.id) {
                            deleteSession(session.id);
                            setDeleteArmedSessionId(null);
                            showToast('已删除会话');
                          } else {
                            setDeleteArmedSessionId(session.id);
                            setTimeout(() => setDeleteArmedSessionId(null), 3000);
                          }
                        }}
                        className={`w-5 h-5 rounded flex items-center justify-center transition-colors ${
                          deleteArmedSessionId === session.id
                            ? 'bg-rose-50 text-rose-600'
                            : 'hover:bg-rose-50 text-slate-400 hover:text-rose-500'
                        }`}
                        title={
                          deleteArmedSessionId === session.id
                            ? '再次点击确认删除'
                            : '删除会话'
                        }
                      >
                        <span className="material-symbols-outlined text-[13px]">delete</span>
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* ================= 5. Project Context Menu (Image 1: media_1794686958748_52b71e30.png) ================= */}
      {activeMenuProjectId && menuCoords && typeof document !== 'undefined' && createPortal(
        <div
          ref={menuRef}
          onClick={(e) => e.stopPropagation()}
          style={{ top: menuCoords.top, left: menuCoords.left, maxHeight: menuCoords.maxHeight }}
          className={`cortex-context-menu fixed w-48 max-h-[calc(100vh-24px)] overflow-visible bg-white/95 backdrop-blur-2xl rounded-2xl p-1.5 shadow-[0_16px_40px_rgba(0,0,0,0.18)] border border-slate-200/90 z-[9999] ${
            menuCoords.originClass || 'origin-top-left ios-spring-pop-tl'
          } select-none font-body text-slate-700 text-xs`}
        >
          {(() => {
            const project = projects.find((p) => p.id === activeMenuProjectId);
            if (!project) return null;
            // Exact-project Work chats (active + archived) that this removal
            // would delete. Bot transcripts and unassigned Work chats are
            // never counted or deleted.
            const projectChatCount = planProjectChatRemoval({
              projectId: project.id,
              sessions,
              botSessionIds,
            }).deleteIds.length;

            return (
              <>
                {/* 1. 置顶 */}
                <button
                  onClick={() => {
                    const willPin = !project.isPinned;
                    togglePinProject(project.id);
                    expandSection(willPin ? 'pinned' : 'projects');
                    closeAllMenus();
                  }}
                  className="w-full flex items-center gap-2.5 px-3 py-1.5 rounded-xl hover:bg-slate-100 text-slate-700 transition-colors cursor-pointer ios-spring-press-subtle"
                >
                  <span className="material-symbols-outlined text-[16px] text-slate-600">
                    push_pin
                  </span>
                  <span>{project.isPinned ? '取消置顶' : '置顶'}</span>
                </button>

                {/* 2. 编辑 */}
                <button
                  onClick={() => handleStartEditProject(project)}
                  className="w-full flex items-center gap-2.5 px-3 py-1.5 rounded-xl hover:bg-slate-100 text-slate-700 transition-colors cursor-pointer ios-spring-press-subtle"
                >
                  <span className="material-symbols-outlined text-[16px] text-slate-600">
                    settings
                  </span>
                  <span>编辑</span>
                </button>

                <div className="h-[1px] bg-slate-100 my-1 mx-1" />

                {/* 3. 分区 > */}
                <div
                  className="relative"
                  onMouseEnter={() => setProjectSubmenu('section')}
                  onMouseLeave={() => setProjectSubmenu(null)}
                >
                  <button
                    onClick={() =>
                      setProjectSubmenu(projectSubmenu === 'section' ? null : 'section')
                    }
                    className="w-full flex items-center justify-between px-3 py-1.5 rounded-xl hover:bg-slate-100 text-slate-700 transition-colors cursor-pointer ios-spring-press-subtle"
                  >
                    <div className="flex items-center gap-2.5">
                      <span className="material-symbols-outlined text-[16px] text-slate-600">
                        format_list_bulleted
                      </span>
                      <span>分区</span>
                    </div>
                    <span className="material-symbols-outlined text-[14px] text-slate-400">
                      chevron_right
                    </span>
                  </button>

                  {projectSubmenu === 'section' && (
                    <div className="absolute left-[calc(100%+6px)] top-0 w-36 bg-white/95 backdrop-blur-2xl rounded-xl p-1.5 shadow-[0_12px_32px_rgba(0,0,0,0.15)] border border-slate-200/90 z-[101] origin-top-left ios-spring-pop-tl space-y-0.5">
                      {['默认分区', '前端开发', '核心架构', '实验工程'].map((sec) => (
                        <button
                          key={sec}
                          onClick={() => {
                            updateProject(project.id, { section: sec });
                            closeAllMenus();
                          }}
                          className={`w-full text-left px-2.5 py-1.5 rounded-lg text-xs transition-colors cursor-pointer ${
                            project.section === sec
                              ? 'bg-blue-50 text-blue-600 font-semibold'
                              : 'hover:bg-slate-100 text-slate-700'
                          }`}
                        >
                          {sec}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {/* 4. 在 Finder 中显示 */}
                <button
                  onClick={() => handleRevealInFinder(project.folderPath)}
                  className="w-full flex items-center gap-2.5 px-3 py-1.5 rounded-xl hover:bg-slate-100 text-slate-700 transition-colors cursor-pointer ios-spring-press-subtle"
                >
                  <span className="material-symbols-outlined text-[16px] text-slate-600">
                    folder
                  </span>
                  <span>在 Finder 中显示</span>
                </button>

                <div className="h-[1px] bg-slate-100 my-1 mx-1" />

                {/* 5. 归档聊天 */}
                <button
                  onClick={() => {
                    const toArchive = sessions.filter((s) => s.projectId === project.id);
                    toArchive.forEach((s) => archiveSession(s.id));
                    showToast(`已归档「${project.name}」下的所有聊天`);
                    closeAllMenus();
                  }}
                  className="w-full flex items-center gap-2.5 px-3 py-1.5 rounded-xl hover:bg-slate-100 text-slate-700 transition-colors cursor-pointer ios-spring-press-subtle"
                >
                  <span className="material-symbols-outlined text-[16px] text-slate-600">
                    inventory_2
                  </span>
                  <span>归档聊天</span>
                </button>

                <div className="h-[1px] bg-slate-100 my-1 mx-1" />

                {/* 6. 移除项目 — deregisters the project in Cortex only. The
                    on-disk folder is never deleted or renamed. */}
                <button
                  onClick={() => {
                    const isDefaultBucket = project.id === DEFAULT_PROJECT_ID;
                    const remove = async () => {
                      if (projectRemovalInFlight.current) return;
                      projectRemovalInFlight.current = true;
                      try {
                        if (isDefaultBucket) {
                          sessions
                            .filter((s) => s.projectId === DEFAULT_PROJECT_ID)
                            .forEach((s) => moveSessionToProject(s.id, undefined));
                          removeProject(project.id);
                          showToast(`已移除「${project.name}」`);
                          closeAllMenus();
                        } else {
                          await persistProjectChatRemoval(project.id, currentProfileId);
                          broadcastProjectRemoval(currentProfileId, project.id);
                          if (useProfileStore.getState().currentProfileId === currentProfileId) {
                            deleteProjectSessions(project.id);
                          }
                          removeProject(project.id);
                          showToast(`已移除项目「${project.name}」及关联聊天`);
                          closeAllMenus();
                        }
                      } catch (error) {
                        showToast(
                          error instanceof Error ? error.message : '移除项目失败，请重试。',
                          'error'
                        );
                      } finally {
                        projectRemovalInFlight.current = false;
                        setDeleteArmedProjectId(null);
                      }
                    };
                    if (deleteArmedProjectId !== project.id) {
                      setDeleteArmedProjectId(project.id);
                      showToast(
                        isDefaultBucket
                          ? `将移除「${project.name}」目录项（原有对话会保留在 Work 中）。再次点击确认。`
                          : projectChatCount
                            ? `移除「${project.name}」将删除本 Profile 下的 ${projectChatCount} 条关联聊天（含归档）。再次点击确认。`
                            : `「${project.name}」没有关联聊天。再次点击确认移除项目。`
                      );
                      setTimeout(() => setDeleteArmedProjectId(null), 3000);
                      return;
                    }
                    void remove();
                  }}
                  className="w-full flex items-center gap-2.5 px-3 py-1.5 rounded-xl hover:bg-rose-50 text-rose-600 transition-colors cursor-pointer ios-spring-press-subtle"
                >
                  <span className="material-symbols-outlined text-[16px] text-rose-500">
                    close
                  </span>
                  <span>
                    {deleteArmedProjectId === project.id
                      ? project.id === DEFAULT_PROJECT_ID
                        ? '再次点击确认移除'
                        : `再次点击确认（删除 ${projectChatCount} 条聊天）`
                      : '移除项目'}
                  </span>
                </button>
              </>
            );
          })()}
        </div>,
        document.body
      )}

      {/* ================= 6. Session Context Menu (Image 4: media_1794762438133_8fee2775.png) ================= */}
      {activeMenuSessionId && menuCoords && typeof document !== 'undefined' && createPortal(
        <div
          ref={menuRef}
          onClick={(e) => e.stopPropagation()}
          style={{ top: menuCoords.top, left: menuCoords.left }}
          className={`cortex-context-menu fixed w-52 sm:w-56 overflow-visible bg-white/[0.97] backdrop-blur-2xl rounded-2xl p-1.5 shadow-[0_16px_40px_rgba(0,0,0,0.18)] border border-slate-200/90 z-[9999] ${
            menuCoords.originClass || 'origin-top-left ios-spring-pop-tl'
          } select-none font-body text-slate-700 text-xs`}
        >
          {(() => {
            const session = sessions.find((s) => s.id === activeMenuSessionId);
            if (!session) return null;

            return (
              <>
                {/* 1. 重命名 ⌥⌘R */}
                <button
                  onClick={() => handleStartRenameSession(session)}
                  className="w-full flex items-center justify-between px-3 py-1.5 rounded-xl hover:bg-slate-100 text-slate-700 transition-colors cursor-pointer ios-spring-press-subtle"
                >
                  <div className="flex items-center gap-2.5">
                    <span className="material-symbols-outlined text-[16px] text-slate-600">
                      edit
                    </span>
                    <span>重命名</span>
                  </div>
                  <span className="font-mono text-[11px] text-slate-400">⌥⌘R</span>
                </button>

                {/* 2. 置顶 ⌥⌘P */}
                <button
                  onClick={() => {
                    const willPin = !session.isPinned;
                    togglePinSession(session.id);
                    expandSection(willPin ? 'pinned' : 'work');
                    closeAllMenus();
                  }}
                  className="w-full flex items-center justify-between px-3 py-1.5 rounded-xl hover:bg-slate-100 text-slate-700 transition-colors cursor-pointer ios-spring-press-subtle"
                >
                  <div className="flex items-center gap-2.5">
                    <span className="material-symbols-outlined text-[16px] text-slate-600">
                      push_pin
                    </span>
                    <span>{session.isPinned ? '取消置顶' : '置顶'}</span>
                  </div>
                  <span className="font-mono text-[11px] text-slate-400">⌥⌘P</span>
                </button>

                {/* 3. 标记为未读 ⇧⌘U */}
                <button
                  onClick={() => {
                    toggleUnreadSession(session.id);
                    closeAllMenus();
                  }}
                  className="w-full flex items-center justify-between px-3 py-1.5 rounded-xl hover:bg-slate-100 text-slate-700 transition-colors cursor-pointer ios-spring-press-subtle"
                >
                  <div className="flex items-center gap-2.5">
                    <span className="material-symbols-outlined text-[16px] text-slate-600">
                      visibility
                    </span>
                    <span>{session.isUnread ? '标记为已读' : '标记为未读'}</span>
                  </div>
                  <span className="font-mono text-[11px] text-slate-400">⇧⌘U</span>
                </button>

                {/* 4. 项目 > (Submenu: Move session to another project folder) */}
                <div
                  className="relative"
                  onMouseEnter={() => setSessionSubmenu('project')}
                  onMouseLeave={() => setSessionSubmenu(null)}
                >
                  <button
                    onClick={() =>
                      setSessionSubmenu(sessionSubmenu === 'project' ? null : 'project')
                    }
                    className="w-full flex items-center justify-between px-3 py-1.5 rounded-xl hover:bg-slate-100 text-slate-700 transition-colors cursor-pointer ios-spring-press-subtle"
                  >
                    <div className="flex items-center gap-2.5">
                      <span className="material-symbols-outlined text-[16px] text-slate-600">
                        drive_file_move
                      </span>
                      <span>项目</span>
                    </div>
                    <span className="material-symbols-outlined text-[14px] text-slate-400">
                      chevron_right
                    </span>
                  </button>

                  {sessionSubmenu === 'project' && (
                    <div className="absolute left-[calc(100%+6px)] top-0 w-44 bg-white/95 backdrop-blur-2xl rounded-xl p-1.5 shadow-[0_12px_32px_rgba(0,0,0,0.15)] border border-slate-200/90 z-[101] origin-top-left ios-spring-pop-tl space-y-0.5">
                      <div className="px-2 py-1 text-[10px] font-semibold text-slate-400 uppercase tracking-wider">
                        移动到项目
                      </div>
                      <button
                        onClick={() => {
                          moveSessionToProject(session.id, undefined);
                          showToast('已移至 Work');
                          closeAllMenus();
                        }}
                        className={`w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg text-xs transition-colors cursor-pointer ${
                          !session.projectId || !projects.some((p) => p.id === session.projectId)
                            ? 'bg-blue-50 text-blue-600 font-semibold'
                            : 'hover:bg-slate-100 text-slate-700'
                        }`}
                      >
                        <span className="truncate">Work（无项目）</span>
                        {(!session.projectId || !projects.some((p) => p.id === session.projectId)) && (
                          <span className="material-symbols-outlined text-[14px] text-blue-600">
                            check
                          </span>
                        )}
                      </button>
                      {projects.map((p) => {
                        const isCurrent = session.projectId === p.id;
                        return (
                          <button
                            key={p.id}
                            onClick={() => {
                              moveSessionToProject(session.id, p.id);
                              showToast(`已移动到项目「${p.name}」`);
                              closeAllMenus();
                            }}
                            className={`w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg text-xs transition-colors cursor-pointer ${
                              isCurrent
                                ? 'bg-blue-50 text-blue-600 font-semibold'
                                : 'hover:bg-slate-100 text-slate-700'
                            }`}
                          >
                            <span className="truncate">{p.name}</span>
                            {isCurrent && (
                              <span className="material-symbols-outlined text-[14px] text-blue-600">
                                check
                              </span>
                            )}
                          </button>
                        );
                      })}
                      <div className="h-[1px] bg-slate-100 my-1 mx-1" />
                      <button
                        onClick={() => {
                          closeAllMenus();
                          setShowCreateProjectModal(true);
                        }}
                        className="w-full flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs hover:bg-blue-50 text-blue-600 transition-colors cursor-pointer font-medium"
                      >
                        <span className="material-symbols-outlined text-[14px]">add</span>
                        <span>新建项目...</span>
                      </button>
                    </div>
                  )}
                </div>

                {/* 5. 分区 > */}
                <div
                  className="relative"
                  onMouseEnter={() => setSessionSubmenu('section')}
                  onMouseLeave={() => setSessionSubmenu(null)}
                >
                  <button
                    onClick={() =>
                      setSessionSubmenu(sessionSubmenu === 'section' ? null : 'section')
                    }
                    className="w-full flex items-center justify-between px-3 py-1.5 rounded-xl hover:bg-slate-100 text-slate-700 transition-colors cursor-pointer ios-spring-press-subtle"
                  >
                    <div className="flex items-center gap-2.5">
                      <span className="material-symbols-outlined text-[16px] text-slate-600">
                        format_list_bulleted
                      </span>
                      <span>分区</span>
                    </div>
                    <span className="material-symbols-outlined text-[14px] text-slate-400">
                      chevron_right
                    </span>
                  </button>

                  {sessionSubmenu === 'section' && (
                    <div className="absolute left-[calc(100%+6px)] top-0 w-36 bg-white/95 backdrop-blur-2xl rounded-xl p-1.5 shadow-[0_12px_32px_rgba(0,0,0,0.15)] border border-slate-200/90 z-[101] origin-top-left ios-spring-pop-tl space-y-0.5">
                      {['默认分区', '前端开发', '核心架构', '实验工程'].map((sec) => (
                        <button
                          key={sec}
                          onClick={() => {
                            setSessionSection(session.id, sec);
                            showToast(`已将分区设为「${sec}」`);
                            closeAllMenus();
                          }}
                          className={`w-full text-left px-2.5 py-1.5 rounded-lg text-xs transition-colors cursor-pointer ${
                            session.section === sec
                              ? 'bg-blue-50 text-blue-600 font-semibold'
                              : 'hover:bg-slate-100 text-slate-700'
                          }`}
                        >
                          {sec}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div className="h-[1px] bg-slate-100 my-1 mx-1" />

                {/* 6. 分享 */}
                <button
                  onClick={() => handleShareSession(session.id)}
                  className="w-full flex items-center gap-2.5 px-3 py-1.5 rounded-xl hover:bg-slate-100 text-slate-700 transition-colors cursor-pointer ios-spring-press-subtle"
                >
                  <span className="material-symbols-outlined text-[16px] text-slate-600">
                    ios_share
                  </span>
                  <span>分享</span>
                </button>

                {/* 7. 复制 > */}
                <div
                  className="relative"
                  onMouseEnter={() => setSessionSubmenu('copy')}
                  onMouseLeave={() => setSessionSubmenu(null)}
                >
                  <button
                    onClick={() =>
                      setSessionSubmenu(sessionSubmenu === 'copy' ? null : 'copy')
                    }
                    className="w-full flex items-center justify-between px-3 py-1.5 rounded-xl hover:bg-slate-100 text-slate-700 transition-colors cursor-pointer ios-spring-press-subtle"
                  >
                    <div className="flex items-center gap-2.5">
                      <span className="material-symbols-outlined text-[16px] text-slate-600">
                        content_copy
                      </span>
                      <span>复制</span>
                    </div>
                    <span className="material-symbols-outlined text-[14px] text-slate-400">
                      chevron_right
                    </span>
                  </button>

                  {sessionSubmenu === 'copy' && (
                    <div className="absolute left-[calc(100%+6px)] top-0 w-36 bg-white/95 backdrop-blur-2xl rounded-xl p-1.5 shadow-[0_12px_32px_rgba(0,0,0,0.15)] border border-slate-200/90 z-[101] origin-top-left ios-spring-pop-tl space-y-0.5">
                      <button
                        onClick={() => handleCopyAction('content', session.id)}
                        className="w-full text-left px-2.5 py-1.5 rounded-lg text-xs hover:bg-slate-100 text-slate-700 transition-colors cursor-pointer"
                      >
                        复制完整内容
                      </button>
                      <button
                        onClick={() => handleCopyAction('id', session.id)}
                        className="w-full text-left px-2.5 py-1.5 rounded-lg text-xs hover:bg-slate-100 text-slate-700 transition-colors cursor-pointer"
                      >
                        复制会话 ID
                      </button>
                      <button
                        onClick={() => handleCopyAction('link', session.id)}
                        className="w-full text-left px-2.5 py-1.5 rounded-lg text-xs hover:bg-slate-100 text-slate-700 transition-colors cursor-pointer"
                      >
                        复制会话链接
                      </button>
                    </div>
                  )}
                </div>

                <div className="h-[1px] bg-slate-100 my-1 mx-1" />

                {/* 8. 新对话继续任务 */}
                <button
                  onClick={() => handleOpenInNewWindow(session.id)}
                  className="w-full flex items-center gap-2.5 px-3 py-1.5 rounded-xl hover:bg-slate-100 text-slate-700 transition-colors cursor-pointer ios-spring-press-subtle"
                >
                  <span className="material-symbols-outlined text-[16px] text-slate-600">
                    fork_right
                  </span>
                  <span>新对话继续任务</span>
                </button>

                {/* 9. 打开方式 > */}
                <div
                  className="relative"
                  onMouseEnter={() => setSessionSubmenu('openWith')}
                  onMouseLeave={() => setSessionSubmenu(null)}
                >
                  <button
                    onClick={() =>
                      setSessionSubmenu(sessionSubmenu === 'openWith' ? null : 'openWith')
                    }
                    className="w-full flex items-center justify-between px-3 py-1.5 rounded-xl hover:bg-slate-100 text-slate-700 transition-colors cursor-pointer ios-spring-press-subtle"
                  >
                    <div className="flex items-center gap-2.5">
                      <span className="material-symbols-outlined text-[16px] text-slate-600">
                        arrow_outward
                      </span>
                      <span>打开方式</span>
                    </div>
                    <span className="material-symbols-outlined text-[14px] text-slate-400">
                      chevron_right
                    </span>
                  </button>

                  {sessionSubmenu === 'openWith' && (
                    <div className="absolute left-[calc(100%+6px)] bottom-0 w-36 bg-white/95 backdrop-blur-2xl rounded-xl p-1.5 shadow-[0_12px_32px_rgba(0,0,0,0.15)] border border-slate-200/90 z-[101] origin-bottom-left ios-spring-pop-bl space-y-0.5">
                      <button
                        onClick={() => {
                          const proj = projects.find((p) => p.id === session.projectId);
                          handleRevealInFinder(proj?.folderPath);
                        }}
                        className="w-full text-left px-2.5 py-1.5 rounded-lg text-xs hover:bg-slate-100 text-slate-700 transition-colors cursor-pointer"
                      >
                        在 Finder 中显示
                      </button>
                      {import.meta.env.DEV && (
                        <button
                          onClick={() => {
                            window.open(window.location.origin, '_blank');
                            closeAllMenus();
                          }}
                          className="w-full text-left px-2.5 py-1.5 rounded-lg text-xs hover:bg-slate-100 text-slate-700 transition-colors cursor-pointer"
                        >
                          在浏览器中预览
                        </button>
                      )}
                    </div>
                  )}
                </div>

                <div className="h-[1px] bg-slate-100 my-1 mx-1" />

                {/* 10. 归档 ⇧⌘A */}
                <button
                  onClick={() => {
                    archiveSession(session.id);
                    showToast('已归档当前会话');
                    closeAllMenus();
                  }}
                  className="w-full flex items-center justify-between px-3 py-1.5 rounded-xl hover:bg-slate-100 text-slate-700 transition-colors cursor-pointer ios-spring-press-subtle"
                >
                  <div className="flex items-center gap-2.5">
                    <span className="material-symbols-outlined text-[16px] text-slate-600">
                      inventory_2
                    </span>
                    <span>归档</span>
                  </div>
                  <span className="font-mono text-[11px] text-slate-400">⇧⌘A</span>
                </button>

                <button
                  onClick={() => {
                    if (deleteArmedSessionId === session.id) {
                      deleteSession(session.id);
                      setDeleteArmedSessionId(null);
                      showToast('已删除会话');
                      closeAllMenus();
                    } else {
                      setDeleteArmedSessionId(session.id);
                      setTimeout(() => setDeleteArmedSessionId(null), 3000);
                    }
                  }}
                  className="w-full flex items-center gap-2.5 px-3 py-1.5 rounded-xl hover:bg-rose-50 text-rose-600 transition-colors cursor-pointer ios-spring-press-subtle"
                >
                  <span className="material-symbols-outlined text-[16px] text-rose-500">
                    delete
                  </span>
                  <span>
                    {deleteArmedSessionId === session.id ? '再次点击确认删除' : '删除会话'}
                  </span>
                </button>
              </>
            );
          })()}
        </div>,
        document.body
      )}

      {/* Footer Info (Settings lives on the always-available rail) */}
      <div className="mt-auto p-3 border-t border-slate-200/50 flex items-center justify-between text-[11px] text-slate-400">
        <span className="font-mono text-[10px]">Cortex v1.1.45</span>
      </div>

      {/* Create Project Modal */}
      <CreateProjectModal
        isOpen={showCreateProjectModal}
        onClose={() => setShowCreateProjectModal(false)}
        onCreateProject={handleCreateProject}
      />
    </>
  );

  return (
    <aside
      className={`h-full flex bg-white/75 border-r border-slate-200/70 select-none text-slate-700 shrink-0 z-30 font-body relative overflow-hidden transition-[width] duration-200 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none ${
        showConversationPanel ? 'w-72' : 'w-12'
      }`}
    >
      <SidebarRail
        isPanelOpen={showConversationPanel}
        onTogglePanel={toggleConversationPanel}
        onOpenConversations={openConversationPanel}
      />

      {/* Keep the mounted list's width and scroll position while hiding it;
          toggle visibility alongside opacity so WebKit drops offscreen layers when collapsed. */}
      <div
        ref={conversationPanelRef}
        id="sidebar-conversation-panel"
        aria-hidden={!showConversationPanel}
        inert={!showConversationPanel}
        className={`w-60 h-full shrink-0 flex flex-col transition-[opacity,visibility] duration-150 ${
          showConversationPanel
            ? 'opacity-100 visible'
            : 'opacity-0 invisible pointer-events-none'
        }`}
      >
        {conversationPanel}
      </div>
    </aside>
  );
};

export default Sidebar;
