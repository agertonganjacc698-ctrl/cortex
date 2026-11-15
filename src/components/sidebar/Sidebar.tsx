import React, { useState, useRef, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { isTauri } from '@tauri-apps/api/core';
import { WebviewWindow } from '@tauri-apps/api/webviewWindow';
import { useUIStore } from '../../store/useUIStore';
import { useChatStore, DEFAULT_PROJECT_ID } from '../../store/useChatStore';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { CreateProjectModal } from './CreateProjectModal';
import { ProjectItem } from '../../types';

interface MenuCoords {
  top: number;
  left: number;
}

export const Sidebar: React.FC = () => {
  const { profile, setProfileOpen, setSettingsOpen, setSettingsActiveTab, toggleDrawer } =
    useUIStore();

  const {
    projects,
    addProject,
    updateProject,
    removeProject,
    togglePinProject,
    toggleExpandProject,
  } = useWorkspaceStore();

  const {
    sessions,
    activeSessionId,
    setActiveSession,
    createNewChat,
    renameSession,
    togglePinSession,
    toggleUnreadSession,
    moveSessionToProject,
    setSessionSection,
    archiveSession,
    unarchiveSession,
    deleteSession,
  } = useChatStore();

  // Hover & selection states
  const [hoveredSessionId, setHoveredSessionId] = useState<string | null>(null);
  const [showCreateProjectModal, setShowCreateProjectModal] = useState(false);

  // Context Menu state
  const [activeMenuProjectId, setActiveMenuProjectId] = useState<string | null>(null);
  const [activeMenuSessionId, setActiveMenuSessionId] = useState<string | null>(null);
  const [deleteArmedSessionId, setDeleteArmedSessionId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [dragOverProjectId, setDragOverProjectId] = useState<string | null>(null);
  const [menuCoords, setMenuCoords] = useState<MenuCoords | null>(null);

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

  const menuRef = useRef<HTMLDivElement>(null);
  const toastTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  const showToast = (msg: string) => {
    if (toastTimeoutRef.current) clearTimeout(toastTimeoutRef.current);
    setToastText(msg);
    toastTimeoutRef.current = setTimeout(() => {
      setToastText(null);
    }, 2200);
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

  const closeAllMenus = () => {
    setActiveMenuProjectId(null);
    setActiveMenuSessionId(null);
    setMenuCoords(null);
    setSessionSubmenu(null);
    setProjectSubmenu(null);
  };

  // Open Project context menu
  const openProjectMenu = (e: React.MouseEvent, projectId: string) => {
    e.stopPropagation();
    e.preventDefault();
    const isContextMenu = e.button === 2 || e.type === 'contextmenu';
    let top = 0;
    let left = 0;
    const menuWidth = 200;
    const menuHeight = 260;

    if (isContextMenu) {
      top = Math.max(12, Math.min(e.clientY + 4, window.innerHeight - menuHeight - 12));
      left = Math.max(12, Math.min(e.clientX + 4, window.innerWidth - menuWidth - 12));
    } else {
      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
      top = Math.max(12, Math.min(rect.bottom + 4, window.innerHeight - menuHeight - 12));
      // Anchor directly under ... and cascade outward to the right into the main area
      left = Math.max(12, Math.min(rect.left - 12, window.innerWidth - menuWidth - 12));
    }

    setMenuCoords({ top, left });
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
    let top = 0;
    let left = 0;
    const menuWidth = 216;
    const menuHeight = 410;

    if (isContextMenu) {
      top = Math.max(12, Math.min(e.clientY + 4, window.innerHeight - menuHeight - 12));
      left = Math.max(12, Math.min(e.clientX + 4, window.innerWidth - menuWidth - 12));
    } else {
      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
      top = Math.max(12, Math.min(rect.bottom + 4, window.innerHeight - menuHeight - 12));
      // Anchor directly under ... and cascade outward to the right into the main canvas area
      left = Math.max(12, Math.min(rect.left - 12, window.innerWidth - menuWidth - 12));
    }

    setMenuCoords({ top, left });
    setActiveMenuSessionId((prev) => (prev === sessionId ? null : sessionId));
    setActiveMenuProjectId(null);
    setSessionSubmenu(null);
    setProjectSubmenu(null);
  };

  // Project Actions
  const handleCreateProject = (name: string, folderPath?: string, memoryMode?: string) => {
    const id = addProject({
      name,
      folderPath,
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
    const target = folderPath || '/Users/zy/Desktop/cortex';
    try {
      await fetch('http://127.0.0.1:8765/api/open-finder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: target }),
      });
      showToast('已在 Finder 中定位目录');
    } catch (err) {
      console.warn('Failed to reveal in Finder:', err);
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
    const s = sessions.find((x) => x.id === sessionId);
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
    const s = sessions.find((x) => x.id === sessionId);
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
    const label = `session-${Date.now()}`;
    try {
      const session = sessions.find((item) => item.id === sessionId);
      if (session) {
        window.localStorage.setItem(
          'cortex-window-handoff',
          JSON.stringify({ session, at: Date.now() })
        );
      }
      const query = `session=${encodeURIComponent(sessionId)}&fresh=1`;
      if (isTauri()) {
        const url = import.meta.env.DEV
          ? `${window.location.origin}/?${query}`
          : `index.html?${query}`;
        new WebviewWindow(label, { url, width: 1280, height: 860, title: 'Cortex' });
      } else {
        window.open(
          `${window.location.origin}/?${query}`,
          '_blank',
          'width=1280,height=860'
        );
      }
      showToast('已在新窗口中打开');
    } catch {
      showToast('无法打开新窗口');
    }
    closeAllMenus();
  };

  const sortedProjects = [...projects].sort((a, b) => (b.isPinned ? 1 : 0) - (a.isPinned ? 1 : 0));
  const searchTerm = searchQuery.trim().toLowerCase();
  const searchResults = searchTerm
    ? sessions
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
  const archivedSessions = sessions.filter((session) => session.isArchived);

  return (
    <aside className="w-72 h-full flex flex-col bg-white/45 backdrop-blur-[44px] border-r border-slate-200/60 shadow-[14px_0_40px_rgba(0,0,0,0.02)] select-none text-slate-700 shrink-0 z-30 font-body relative">
      {/* Toast Feedback */}
      {toastText && typeof document !== 'undefined' && createPortal(
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 bg-slate-900/90 text-white text-xs px-4 py-2 rounded-xl backdrop-blur-md shadow-2xl z-[9999] animate-in fade-in zoom-in-95 duration-200 flex items-center gap-2">
          <span className="material-symbols-outlined text-[16px] text-emerald-400">check_circle</span>
          <span>{toastText}</span>
        </div>,
        document.body
      )}

      {/* ================= 1. User Profile Card (Pinned at Top) ================= */}
      <div className="p-3 pb-1">
        <div
          onClick={() => setProfileOpen(true)}
          className="p-2.5 liquid-glass rounded-2xl cursor-pointer hover:bg-white/70 transition-all duration-200 group border border-white/80 shadow-xs ios-spring-card"
          title="点击编辑个人资料"
        >
          <div className="flex items-center gap-3">
            <div className="relative flex-shrink-0">
              <div className="w-10 h-10 rounded-full overflow-hidden border-[1.5px] border-white shadow-xs ring-2 ring-blue-500/10 bg-gradient-to-tr from-blue-500 to-indigo-600 flex items-center justify-center text-white font-bold text-sm">
                <img
                  src={profile.avatarUrl}
                  alt={profile.name}
                  className="w-full h-full object-cover"
                  onError={(e) => {
                    (e.target as HTMLElement).style.display = 'none';
                  }}
                />
                <span className="select-none font-semibold text-xs">
                  {profile.name ? profile.name.slice(0, 1) : 'w'}
                </span>
              </div>
              <div className="absolute bottom-0 right-0 w-2.5 h-2.5 bg-emerald-500 border-2 border-white rounded-full" />
            </div>
            <div className="flex flex-col min-w-0 flex-1 justify-center">
              <span className="text-xs font-bold text-slate-800 truncate tracking-tight">
                {profile.name}
              </span>
              {profile.bio && profile.bio !== '极态自主 Agent 工程师' && (
                <span className="text-[10px] text-slate-400 truncate mt-0.5">
                  {profile.bio}
                </span>
              )}
            </div>
            <button
              onClick={(event) => {
                event.stopPropagation();
                setProfileOpen(true);
              }}
              className="w-6 h-6 rounded-full flex items-center justify-center hover:bg-white/60 text-slate-400 group-hover:text-slate-700 transition-colors cursor-pointer ios-spring-press-subtle"
              title="编辑个人资料"
            >
              <span className="material-symbols-outlined text-[16px]">more_horiz</span>
            </button>
          </div>
        </div>
      </div>

      {/* ================= 2. Action Buttons & Quick Nav ================= */}
      <div className="p-3 pt-1 space-y-2">
        {/* + New Conversation Primary Button */}
        <button
          onClick={() => {
            const activeSession = sessions.find((s) => s.id === activeSessionId);
            const targetProj = activeSession?.projectId || projects[0]?.id || DEFAULT_PROJECT_ID;
            createNewChat(targetProj);
          }}
          className="w-full flex items-center gap-2.5 px-3.5 py-2.5 rounded-xl bg-white/75 hover:bg-white text-blue-600 border border-slate-200/70 font-semibold shadow-xs cursor-pointer group ios-spring-button"
        >
          <span className="material-symbols-outlined text-[18px] text-blue-600 group-hover:rotate-90 transition-transform duration-300">
            add
          </span>
          <span className="text-xs">New Conversation</span>
        </button>

        {/* Quick Nav Links: Automations & Customizations */}
        <div className="space-y-0.5">
          <button
            onClick={toggleDrawer}
            className="w-full flex items-center gap-2.5 px-3 py-1.5 rounded-xl text-slate-600 hover:text-slate-900 hover:bg-white/50 transition-colors font-medium cursor-pointer ios-spring-press-subtle"
          >
            <span className="material-symbols-outlined text-[18px] text-slate-500">
              schedule
            </span>
            <span className="text-xs">执行详情</span>
          </button>

          <button
            onClick={() => {
              setSettingsActiveTab('tab-skills');
              setSettingsOpen(true);
            }}
            className="w-full flex items-center gap-2.5 px-3 py-1.5 rounded-xl text-slate-600 hover:text-slate-900 hover:bg-white/50 transition-colors font-medium cursor-pointer ios-spring-press-subtle"
          >
            <span className="material-symbols-outlined text-[18px] text-slate-500">
              extension
            </span>
            <span className="text-xs">技能与知识库</span>
          </button>
        </div>
      </div>

      {/* Search */}
      <div className="px-3 pb-1">
        <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-white/55 border border-slate-200/60 focus-within:border-slate-300 focus-within:bg-white/80 transition-colors">
          <span className="material-symbols-outlined text-[15px] text-slate-400">search</span>
          <input
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') setSearchQuery('');
            }}
            placeholder="搜索会话..."
            className="w-full bg-transparent text-[11px] text-slate-700 placeholder-slate-400 outline-none"
          />
          {searchQuery && (
            <button
              onClick={() => setSearchQuery('')}
              className="w-4 h-4 rounded-full hover:bg-slate-200/70 text-slate-400 flex items-center justify-center shrink-0"
              title="清除搜索"
            >
              <span className="material-symbols-outlined text-[12px]">close</span>
            </button>
          )}
        </div>
      </div>

      {/* ================= 3. Projects Section Header ================= */}
      <div className="flex items-center justify-between px-4 pt-2 pb-1 text-slate-400 text-[11px] font-semibold uppercase tracking-wider">
        <span>Projects</span>
        <button
          onClick={() => setShowCreateProjectModal(true)}
          className="w-5 h-5 rounded hover:bg-white/60 hover:text-slate-700 transition-colors flex items-center justify-center text-slate-400 cursor-pointer ios-spring-press"
          title="创建项目 / 添加本地文件夹"
        >
          <span className="material-symbols-outlined text-[16px]">create_new_folder</span>
        </button>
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
                      {project?.name || '默认工作区'} · {session.lastUpdated}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        ) : (
        sortedProjects.map((project) => {
          // Filter sessions belonging strictly to this project folder
          const projectSessions = sessions
            .filter((s) => (s.projectId || DEFAULT_PROJECT_ID) === project.id && !s.isArchived)
            .sort((a, b) => (b.isPinned ? 1 : 0) - (a.isPinned ? 1 : 0));

          return (
            <div key={project.id} className="space-y-0.5 mb-1 relative">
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
                <div className="flex items-center gap-2 truncate flex-1 min-w-0 mr-1">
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
                      // Creates chat strictly inside this project folder!
                      createNewChat(project.id);
                    }}
                    className="w-5 h-5 rounded hover:bg-white/80 hover:text-slate-700 flex items-center justify-center transition-colors cursor-pointer"
                    title={`在「${project.name}」下新建对话`}
                  >
                    <span className="material-symbols-outlined text-[15px]">add</span>
                  </button>
                </div>
              </div>

              {/* Threads inside this project */}
              {project.isExpanded && (
                <div className="space-y-0.5 pl-2 mt-0.5">
                  {projectSessions.map((session) => {
                    const isActive = session.id === activeSessionId;
                    const isHovered = hoveredSessionId === session.id;
                    const isMenuOpen = activeMenuSessionId === session.id;

                    return (
                      <div
                        key={session.id}
                        draggable
                        onDragStart={(event) => {
                          event.dataTransfer.setData('text/cortex-session', session.id);
                          event.dataTransfer.effectAllowed = 'move';
                        }}
                        onClick={() => {
                          setActiveSession(session.id);
                          if (session.isUnread) toggleUnreadSession(session.id);
                        }}
                        onContextMenu={(e) => openSessionMenu(e, session.id)}
                        onMouseEnter={() => setHoveredSessionId(session.id)}
                        onMouseLeave={() => setHoveredSessionId(null)}
                        className={`flex items-center justify-between px-3 py-2 rounded-xl cursor-pointer text-xs transition-all ios-spring-press-subtle relative group ${
                          isActive
                            ? 'liquid-glass-extreme text-blue-700 font-semibold border border-white/90 shadow-[0_2px_8px_rgba(0,0,0,0.02)]'
                            : 'text-slate-600 hover:text-slate-900 hover:bg-white/45 font-medium'
                        }`}
                      >
                        {/* Left: Unread dot + Title */}
                        <div className="flex items-center min-w-0 flex-1 pr-2">
                          {session.isUnread && (
                            <span
                              className="w-2 h-2 rounded-full bg-blue-500 mr-2 shrink-0 animate-pulse shadow-sm"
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
                              <span className="truncate text-xs">{session.title}</span>
                              {session.section && (
                                <span className="shrink-0 text-[8px] px-1 py-0.2 rounded bg-slate-200/70 text-slate-500">
                                  {session.section}
                                </span>
                              )}
                            </div>
                          )}
                        </div>

                        {/* Right: ... and 📌 buttons matching Figure 1 & Figure 3 */}
                        <div className="flex items-center gap-1 shrink-0">
                          {/* If not hovered and not active, but pinned: show pin icon */}
                          {session.isPinned && !isHovered && !isActive && !isMenuOpen && (
                            <span className="material-symbols-outlined text-[14px] text-blue-500 shrink-0">
                              push_pin
                            </span>
                          )}

                          {/* Action group on hover or active */}
                          <div
                            className={`flex items-center gap-0.5 ${
                              isActive || isHovered || isMenuOpen ? 'opacity-100' : 'opacity-0'
                            } transition-opacity`}
                          >
                            {/* ... (More Options) Button */}
                            <button
                              type="button"
                              onMouseDown={(e) => e.stopPropagation()}
                              onClick={(e) => openSessionMenu(e, session.id)}
                              className={`w-5 h-5 rounded hover:bg-white/80 hover:text-slate-800 flex items-center justify-center transition-colors cursor-pointer ${
                                isMenuOpen ? 'bg-white/90 text-slate-900 shadow-xs' : 'text-slate-400'
                              }`}
                              title="更多选项"
                            >
                              <span className="material-symbols-outlined text-[15px]">more_horiz</span>
                            </button>

                            {/* 📌 (Pin) Button */}
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                togglePinSession(session.id);
                              }}
                              className={`w-5 h-5 rounded hover:bg-white/80 flex items-center justify-center transition-colors cursor-pointer ${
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
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })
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
              <span className="material-symbols-outlined text-[14px]">
                {showArchived ? 'expand_less' : 'expand_more'}
              </span>
            </button>
            {showArchived && (
              <div className="space-y-0.5 pl-2 mt-0.5">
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
                      className="w-5 h-5 rounded hover:bg-white text-slate-400 hover:text-blue-600 flex items-center justify-center"
                      title="恢复会话"
                    >
                      <span className="material-symbols-outlined text-[13px]">unarchive</span>
                    </button>
                    <button
                      onClick={() => {
                        deleteSession(session.id);
                        showToast('已删除会话');
                      }}
                      className="w-5 h-5 rounded hover:bg-rose-50 text-slate-400 hover:text-rose-500 flex items-center justify-center"
                      title="删除会话"
                    >
                      <span className="material-symbols-outlined text-[13px]">delete</span>
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* ================= 5. Project Context Menu (Image 1: media_1794686958748_52b71e30.png) ================= */}
      {activeMenuProjectId && menuCoords && typeof document !== 'undefined' && createPortal(
        <div
          ref={menuRef}
          onClick={(e) => e.stopPropagation()}
          style={{ top: menuCoords.top, left: menuCoords.left }}
          className="fixed w-48 bg-white/95 backdrop-blur-2xl rounded-2xl p-1.5 shadow-[0_16px_40px_rgba(0,0,0,0.18)] border border-slate-200/90 z-[9999] ios-spring-pop select-none font-body text-slate-700 text-xs animate-in fade-in zoom-in-95 duration-150"
        >
          {(() => {
            const project = projects.find((p) => p.id === activeMenuProjectId);
            if (!project) return null;

            return (
              <>
                {/* 1. 置顶 */}
                <button
                  onClick={() => {
                    togglePinProject(project.id);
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
                    <div className="absolute left-[calc(100%+6px)] top-0 w-36 bg-white/95 backdrop-blur-2xl rounded-xl p-1.5 shadow-[0_12px_32px_rgba(0,0,0,0.15)] border border-slate-200/90 z-[101] animate-in fade-in zoom-in-95 duration-100 space-y-0.5">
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
                    const toArchive = sessions.filter(
                      (s) => (s.projectId || DEFAULT_PROJECT_ID) === project.id
                    );
                    toArchive.forEach((s) => archiveSession(s.id));
                    createNewChat(project.id);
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

                {/* 6. 移除项目（默认工作区不可移除） */}
                {project.id !== DEFAULT_PROJECT_ID && (
                  <button
                    onClick={() => {
                      sessions
                        .filter((session) => session.projectId === project.id)
                        .forEach((session) =>
                          moveSessionToProject(session.id, DEFAULT_PROJECT_ID)
                        );
                      removeProject(project.id);
                      showToast(`已移除项目「${project.name}」，会话已移至默认工作区`);
                      closeAllMenus();
                    }}
                    className="w-full flex items-center gap-2.5 px-3 py-1.5 rounded-xl hover:bg-rose-50 text-rose-600 transition-colors cursor-pointer ios-spring-press-subtle"
                  >
                    <span className="material-symbols-outlined text-[16px] text-rose-500">
                      close
                    </span>
                    <span>移除项目</span>
                  </button>
                )}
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
          className="fixed w-52 bg-white/95 backdrop-blur-2xl rounded-2xl p-1.5 shadow-[0_16px_40px_rgba(0,0,0,0.18)] border border-slate-200/90 z-[9999] ios-spring-pop select-none font-body text-slate-700 text-xs animate-in fade-in zoom-in-95 duration-150"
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
                    togglePinSession(session.id);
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
                    <div className="absolute left-[calc(100%+6px)] top-0 w-44 bg-white/95 backdrop-blur-2xl rounded-xl p-1.5 shadow-[0_12px_32px_rgba(0,0,0,0.15)] border border-slate-200/90 z-[101] animate-in fade-in zoom-in-95 duration-100 space-y-0.5">
                      <div className="px-2 py-1 text-[10px] font-semibold text-slate-400 uppercase tracking-wider">
                        移动到项目
                      </div>
                      {projects.map((p) => {
                        const isCurrent = (session.projectId || DEFAULT_PROJECT_ID) === p.id;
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
                    <div className="absolute left-[calc(100%+6px)] top-0 w-36 bg-white/95 backdrop-blur-2xl rounded-xl p-1.5 shadow-[0_12px_32px_rgba(0,0,0,0.15)] border border-slate-200/90 z-[101] animate-in fade-in zoom-in-95 duration-100 space-y-0.5">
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
                    <div className="absolute left-[calc(100%+6px)] top-0 w-36 bg-white/95 backdrop-blur-2xl rounded-xl p-1.5 shadow-[0_12px_32px_rgba(0,0,0,0.15)] border border-slate-200/90 z-[101] animate-in fade-in zoom-in-95 duration-100 space-y-0.5">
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
                    </div>
                  )}
                </div>

                <div className="h-[1px] bg-slate-100 my-1 mx-1" />

                {/* 8. 在新窗口中打开 */}
                <button
                  onClick={() => handleOpenInNewWindow(session.id)}
                  className="w-full flex items-center gap-2.5 px-3 py-1.5 rounded-xl hover:bg-slate-100 text-slate-700 transition-colors cursor-pointer ios-spring-press-subtle"
                >
                  <span className="material-symbols-outlined text-[16px] text-slate-600">
                    open_in_new
                  </span>
                  <span>在新窗口中打开</span>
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
                    <div className="absolute left-[calc(100%+6px)] top-0 w-36 bg-white/95 backdrop-blur-2xl rounded-xl p-1.5 shadow-[0_12px_32px_rgba(0,0,0,0.15)] border border-slate-200/90 z-[101] animate-in fade-in zoom-in-95 duration-100 space-y-0.5">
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

      {/* Footer Info */}
      <div className="mt-auto p-3 border-t border-slate-200/50 flex items-center justify-between text-[11px] text-slate-400">
        <span className="font-mono text-[10px]">Cortex v0.1.0</span>
        <button
          onClick={() => {
            setSettingsActiveTab('tab-general');
            setSettingsOpen(true);
          }}
          className="hover:text-slate-700 transition-colors p-1 rounded cursor-pointer ios-spring-press"
          title="设置"
        >
          <span className="material-symbols-outlined text-[16px]">settings</span>
        </button>
      </div>

      {/* Create Project Modal */}
      <CreateProjectModal
        isOpen={showCreateProjectModal}
        onClose={() => setShowCreateProjectModal(false)}
        onCreateProject={handleCreateProject}
      />
    </aside>
  );
};

export default Sidebar;
