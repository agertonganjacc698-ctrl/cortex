import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { ChatSession, Message, AttachmentFile } from '../types';

interface ChatStore {
  sessions: ChatSession[];
  activeSessionId: string | null;
  isStreaming: boolean;
  abortController: AbortController | null;

  // Actions
  setActiveSession: (id: string) => void;
  createNewChat: (projectId?: string) => void;
  deleteSession: (id: string) => void;
  renameSession: (id: string, newTitle: string) => void;
  togglePinSession: (id: string) => void;
  toggleUnreadSession: (id: string) => void;
  moveSessionToProject: (sessionId: string, targetProjectId: string) => void;
  setSessionSection: (sessionId: string, section?: string) => void;
  archiveSession: (sessionId: string) => void;
  unarchiveSession: (sessionId: string) => void;
  clearAllSessions: () => void;

  // Active message handling
  messages: Message[];
  getActiveSession: () => ChatSession | undefined;
  addMessage: (message: Message) => void;
  updateMessage: (id: string, updateFn: (prev: Message) => Message) => void;
  truncateMessagesFrom: (messageId: string) => void;
  setIsStreaming: (val: boolean) => void;
  setAbortController: (ac: AbortController | null) => void;
  stopStreaming: () => void;

  // Attachments & Draft
  draftAttachments: AttachmentFile[];
  draftPrompt: string;
  setDraftPrompt: (text: string) => void;
  addDraftAttachment: (att: AttachmentFile) => void;
  removeDraftAttachment: (id: string) => void;
  clearDraftAttachments: () => void;
}

export const DEFAULT_PROJECT_ID = 'proj-cortex';

const createEmptySession = (): ChatSession => ({
  id: `session-${Date.now()}`,
  projectId: DEFAULT_PROJECT_ID,
  title: '新对话',
  lastUpdated: '刚刚',
  messages: [],
  isPinned: false,
  isUnread: false,
});

const initialSession = createEmptySession();

const ACTIVE_SESSION_KEY = 'cortex-window-session';
const readWindowSession = () => {
  try {
    return window.sessionStorage.getItem(ACTIVE_SESSION_KEY);
  } catch {
    return null;
  }
};
const writeWindowSession = (id: string | null) => {
  try {
    if (id) window.sessionStorage.setItem(ACTIVE_SESSION_KEY, id);
    else window.sessionStorage.removeItem(ACTIVE_SESSION_KEY);
  } catch {}
};
if (typeof window !== 'undefined' && !readWindowSession()) {
  writeWindowSession(initialSession.id);
}

// Purge any stale mock session data
if (typeof window !== 'undefined') {
  try {
    [
      'cortex-chat-storage',
      'cortex-chat-storage-v2',
      'cortex-chat-v3',
      'cortex-workspace-storage',
      'cortex-workspace-storage-v2',
    ].forEach((k) => {
      window.localStorage.removeItem(k);
    });
  } catch {
    // ignore
  }
}

export const useChatStore = create<ChatStore>()(
  persist(
    (set, get) => ({
      sessions: [initialSession],
      activeSessionId: initialSession.id,
      isStreaming: false,
      abortController: null,
      draftAttachments: [],
      draftPrompt: '',
      setDraftPrompt: (text) => set({ draftPrompt: text }),

      get messages() {
        const sessions = get().sessions || [];
        const active = sessions.find((s) => s.id === get().activeSessionId);
        return active ? active.messages : [];
      },

      getActiveSession: () => {
        const sessions = get().sessions || [];
        return sessions.find((s) => s.id === get().activeSessionId);
      },

      setActiveSession: (id) => {
        writeWindowSession(id);
        set({ activeSessionId: id });
      },

      createNewChat: (projectId?: string) => {
        const newId = `session-${Date.now()}`;
        const targetProjId = projectId || get().getActiveSession()?.projectId || DEFAULT_PROJECT_ID;
        const newSession: ChatSession = {
          id: newId,
          projectId: targetProjId,
          title: '新对话',
          lastUpdated: '刚刚',
          messages: [],
          isPinned: false,
          isUnread: false,
        };
        writeWindowSession(newId);
        set((state) => ({
          sessions: [newSession, ...state.sessions],
          activeSessionId: newId,
        }));
      },

      deleteSession: (id) => {
        const { sessions, activeSessionId } = get();
        const filtered = sessions.filter((s) => s.id !== id);
        if (filtered.length === 0) {
          const fallback = createEmptySession();
          writeWindowSession(fallback.id);
          set({
            sessions: [fallback],
            activeSessionId: fallback.id,
          });
        } else {
          const nextActive =
            activeSessionId === id ? filtered[0].id : activeSessionId;
          writeWindowSession(nextActive);
          set({
            sessions: filtered,
            activeSessionId: nextActive,
          });
        }
      },

      renameSession: (id, newTitle) => {
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.id === id ? { ...s, title: newTitle } : s
          ),
        }));
      },

      togglePinSession: (id) => {
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.id === id ? { ...s, isPinned: !s.isPinned } : s
          ),
        }));
      },

      toggleUnreadSession: (id) => {
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.id === id ? { ...s, isUnread: !s.isUnread } : s
          ),
        }));
      },

      moveSessionToProject: (sessionId, targetProjectId) => {
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.id === sessionId ? { ...s, projectId: targetProjectId } : s
          ),
        }));
      },

      setSessionSection: (sessionId, section) => {
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.id === sessionId ? { ...s, section } : s
          ),
        }));
      },

      archiveSession: (sessionId) => {
        set((state) => {
          const updated = state.sessions.map((s) =>
            s.id === sessionId ? { ...s, isArchived: true } : s
          );
          const visible = updated.filter((s) => !s.isArchived);
          const nextActive =
            state.activeSessionId === sessionId
              ? visible[0]?.id || null
              : state.activeSessionId;
          writeWindowSession(nextActive);
          return {
            sessions: updated,
            activeSessionId: nextActive,
          };
        });
      },

      unarchiveSession: (sessionId) => {
        set((state) => ({
          sessions: state.sessions.map((session) =>
            session.id === sessionId ? { ...session, isArchived: false } : session
          ),
        }));
      },

      clearAllSessions: () => {
        const fallback = createEmptySession();
        writeWindowSession(fallback.id);
        set({
          sessions: [fallback],
          activeSessionId: fallback.id,
        });
      },

      addMessage: (message) => {
        const { activeSessionId, sessions } = get();
        if (!activeSessionId) return;

        set({
          sessions: sessions.map((s) =>
            s.id === activeSessionId
              ? {
                  ...s,
                  messages: [...s.messages, message],
                  lastUpdated: '刚刚',
                }
              : s
          ),
        });
      },

      updateMessage: (id, updateFn) => {
        const { activeSessionId, sessions } = get();
        if (!activeSessionId) return;

        set({
          sessions: sessions.map((s) => {
            if (s.id !== activeSessionId) return s;
            return {
              ...s,
              messages: s.messages.map((m) => (m.id === id ? updateFn(m) : m)),
            };
          }),
        });
      },

      truncateMessagesFrom: (messageId) => {
        const { activeSessionId, sessions } = get();
        if (!activeSessionId) return;
        set({
          sessions: sessions.map((session) => {
            if (session.id !== activeSessionId) return session;
            const index = session.messages.findIndex((message) => message.id === messageId);
            if (index < 0) return session;
            return { ...session, messages: session.messages.slice(0, index) };
          }),
        });
      },

      setIsStreaming: (val) => set({ isStreaming: val }),
      setAbortController: (ac) => set({ abortController: ac }),
      stopStreaming: () => {
        const { abortController } = get();
        if (abortController) abortController.abort();
        set({ isStreaming: false, abortController: null });
      },

      addDraftAttachment: (att) =>
        set((state) => ({
          draftAttachments: [...state.draftAttachments, att],
        })),
      removeDraftAttachment: (id) =>
        set((state) => ({
          draftAttachments: state.draftAttachments.filter((a) => a.id !== id),
        })),
      clearDraftAttachments: () => set({ draftAttachments: [] }),
    }),
    {
      name: 'cortex-chat-clean-v4',
      partialize: (state) => ({
        sessions: state.sessions,
        activeSessionId: state.activeSessionId,
      }),
      merge: (persisted, current) => {
        const p = (persisted || {}) as Partial<ChatStore>;
        const demoIds = new Set([
          'session-hero',
          'session-skills',
          'session-visual',
          'session-site',
          'session-feishu',
          'session-center',
          'session-gate-a',
          'session-boss',
          'session-security',
        ]);
        const sessions = (p.sessions || []).filter((s) => s && !demoIds.has(s.id));
        const cleaned = sessions.length > 0 ? sessions : [createEmptySession()];
        // Clean legacy assistant text that mentioned the internal runtime.
        const sanitize = (text: string) =>
          String(text || '')
            .replace(/pi\s+(coding\s+)?agent\s+harness/gi, 'Cortex')
            .replace(/coding\s+agent\s+harness/gi, 'Cortex')
            .replace(/\bpi\s+harness\b/gi, 'Cortex')
            .replace(/running inside (the\s+)?pi/gi, 'running inside Cortex')
            .replace(/\bPI_[A-Z0-9_]+/g, '[内部信息]')
            .replace(/\bpi\b/gi, 'Cortex');
        cleaned.forEach((session) => {
          session.messages?.forEach((message) => {
            if (message.role !== 'assistant') return;
            message.content = sanitize(message.content);
            if (message.thinking?.content) {
              message.thinking.content = sanitize(message.thinking.content);
            }
            message.toolCalls?.forEach((tool) => {
              if (tool.command) tool.command = sanitize(tool.command);
              if (tool.output) tool.output = sanitize(tool.output);
            });
          });
        });
        const windowActive = readWindowSession();
        const activeId =
          windowActive && cleaned.some((session) => session.id === windowActive)
            ? windowActive
            : cleaned.some((session) => session.id === p.activeSessionId)
              ? p.activeSessionId!
              : cleaned[0].id;
        writeWindowSession(activeId);
        return {
          ...current,
          ...p,
          sessions: cleaned,
          activeSessionId: activeId,
        };
      },
    }
  )
);
