import { useChatSaveStatus, getChatDeletionIntents, setChatDeletionIntents } from '../lib/chatSaveStatus';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { ChatSession, Message, AttachmentFile } from '../types';
import { WINDOW_ID } from '../lib/windowId';
import { useProfileStore } from './useProfileStore';
import { DEFAULT_PROFILE_ID } from '../lib/profiles';
import { botSessionIdsForProfile, planProjectChatRemoval } from '../lib/bots';
import { migrateMessageActivity } from '../lib/messageActivity';
import { useBotsStore } from './useBotsStore';
import { useWorkspaceStore } from './useWorkspaceStore';
import type { DraftPromptRequest } from '../lib/composerDraft';

interface ChatStore {
  sessions: ChatSession[];
  activeSessionId: string | null;
  isStreaming: boolean;
  abortController: AbortController | null;
  /** Per-session run state: each chat has its own engine socket and controller. */
  streamingSessions: Record<string, boolean>;
  /** In-memory start timestamp (ms) for each currently streaming session so timers survive tab switches. */
  streamingStartedAt: Record<string, number>;
  abortControllers: Record<string, AbortController | null>;

  // Actions
  setActiveSession: (id: string) => void;
  createNewChat: (projectId?: string | null) => string;
  forkSession: (sourceSessionId: string) => string | null;
  setSessionParent: (sessionId: string, parentSessionId: string) => void;
  setSessionGoal: (goal: string) => void;
  togglePlanMode: () => boolean;
  setSessionPlanMode: (sessionId: string, planMode: boolean) => void;
  deleteSession: (id: string) => void;
  renameSession: (id: string, newTitle: string) => void;
  togglePinSession: (id: string) => void;
  toggleUnreadSession: (id: string) => void;
  moveSessionToProject: (sessionId: string, targetProjectId?: string) => void;
  setSessionSection: (sessionId: string, section?: string) => void;
  archiveSession: (sessionId: string) => void;
  unarchiveSession: (sessionId: string) => void;
  /**
   * Delete every active and archived Work conversation whose projectId is
   * exactly `projectId`. Bot transcripts, Work/default chats and orphan
   * sessions are preserved. Returns the deleted session ids.
   */
  deleteProjectSessions: (projectId: string) => string[];
  clearAllSessions: () => void;

  // Active message handling
  messages: Message[];
  getActiveSession: () => ChatSession | undefined;
  addMessage: (message: Message) => void;
  appendMessagesToSession: (sessionId: string, messages: Message[], beforeId?: string) => void;
  updateMessage: (id: string, updateFn: (prev: Message) => Message) => void;
  updateMessageInSession: (
    sessionId: string,
    id: string,
    updateFn: (prev: Message) => Message
  ) => void;
  truncateMessagesFrom: (messageId: string) => void;
  setIsStreaming: (val: boolean) => void;
  setAbortController: (ac: AbortController | null) => void;
  setSessionStreaming: (sessionId: string, val: boolean) => void;
  setSessionAbortController: (sessionId: string, ac: AbortController | null) => void;
  stopStreaming: () => void;

  // Attachments & Draft
  isScrolledUp: boolean;
  setIsScrolledUp: (val: boolean) => void;
  draftAttachments: AttachmentFile[];
  /**
   * One-shot starter/edit request. It carries the Profile + session that were
   * active when it was requested so a delayed consumer cannot write the text
   * into a different chat.
   */
  draftPrompt: DraftPromptRequest | null;
  setDraftPrompt: (text: string) => void;
  addDraftAttachment: (att: AttachmentFile) => void;
  removeDraftAttachment: (id: string) => void;
  clearDraftAttachments: () => void;
}

export const DEFAULT_PROJECT_ID = 'default';

const createEmptySession = (): ChatSession => ({
  id: `session-${Date.now()}`,
  projectId: undefined,
  title: '新对话',
  lastUpdated: '刚刚',
  lastUpdatedAt: Date.now(),
  messages: [],
  isPinned: false,
  isUnread: false,
});

const initialSession = createEmptySession();

/** Any session mutation must bump this so multi-window/disk merges can pick
 *  the newer snapshot instead of silently overwriting it. */
function touchSession<T extends ChatSession>(session: T): T {
  return { ...session, lastUpdatedAt: Date.now() };
}

/** Tell the engine to abort/close a session that is being removed. */
function disposeSessionRuntime(sessionId: string) {
  try {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('cortex-session-dispose', { detail: { sessionId } })
      );
    }
  } catch {}
}

// Throttle persistence: streaming updates the message array many times per
// second. Serializing every session on every token is the main source of UI
// stalls in long chats, so writes are coalesced and flushed on page hide.
let chatPersistTimer: ReturnType<typeof setTimeout> | null = null;
function readStoredChatEnvelope() {
  const raw = window.localStorage.getItem('cortex-chat-clean-v4');
  return raw ? JSON.parse(raw) : null;
}
function legacyOwner(envelope: any): string {
  return typeof envelope?.cortexProfileId === 'string' ? envelope.cortexProfileId
    : window.localStorage.getItem('cortex-chat-profile') || DEFAULT_PROFILE_ID;
}
export function storedChatSnapshot(profile: string): any | null {
  try {
    const envelope = readStoredChatEnvelope();
    if (!envelope) return null;
    if (envelope.cortexProfiles?.[profile]) return envelope.cortexProfiles[profile];
    return legacyOwner(envelope) === profile ? envelope : null;
  } catch { return null; }
}
function initialLocalWriteProfile(): string | null {
  const selected = useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID;
  try {
    const envelope = readStoredChatEnvelope();
    if (!envelope) return selected;
    const snapshot = envelope.cortexProfiles?.[selected] || (legacyOwner(envelope) === selected ? envelope : null);
    if (snapshot && Array.isArray(snapshot.cortexDeletedIds)) setChatDeletionIntents(selected, snapshot.cortexDeletedIds.map(String));
    return snapshot ? selected : null;
  } catch { return null; }
}
let localWriteProfile: string | null = initialLocalWriteProfile();
const pendingChatPersist = new Map<string, { name: string; value: unknown }>();

export function setChatPersistenceProfile(profile: string | null) { localWriteProfile = profile; }
export function storedChatDeletedIds(profile: string): string[] {
  const snapshot = storedChatSnapshot(profile);
  return Array.isArray(snapshot?.cortexDeletedIds) ? snapshot.cortexDeletedIds.map(String) : [];
}
export function hasChatPersistenceProfile(profile: string) { return localWriteProfile === profile; }
export function storedChatProfileId(): string | null {
  try {
    const envelope = readStoredChatEnvelope();
    const selected = useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID;
    if (envelope?.cortexProfiles?.[selected]) return selected;
    return envelope ? legacyOwner(envelope) : null;
  } catch { return null; }
}

function flushChatPersist() {
  if (chatPersistTimer) { clearTimeout(chatPersistTimer); chatPersistTimer = null; }
  const profile = localWriteProfile;
  if (!profile) return;
  const pending = pendingChatPersist.get(profile);
  if (!pending) return;
  try {
    // Zustand's state/version envelope remains readable by existing clients;
    // identity and snapshot are committed by the same setItem operation.
    const previous = readStoredChatEnvelope();
    const profiles = { ...(previous?.cortexProfiles || {}) };
    if (previous?.state) {
      const previousOwner = legacyOwner(previous);
      profiles[previousOwner] = { state: previous.state, version: previous.version, cortexDeletedIds: previous.cortexDeletedIds || [] };
    }
    const value = pending.value as { state: unknown; version?: number };
    profiles[profile] = { state: value.state, version: value.version, cortexDeletedIds: getChatDeletionIntents(profile) };
    const envelope = { ...value, cortexProfileId: profile, cortexDeletedIds: getChatDeletionIntents(profile), cortexProfiles: profiles };
    window.localStorage.setItem(pending.name, JSON.stringify(envelope));
    if (pendingChatPersist.get(profile) === pending) pendingChatPersist.delete(profile);
    useChatSaveStatus.getState().setChannel(profile, 'local', 'saved');
  } catch {
    useChatSaveStatus.getState().setChannel(profile, 'local', 'failed');
  }
}

export function flushChatStatePersistence() { flushChatPersist(); }
export function getPendingLocalSnapshot(profile: string) { return pendingChatPersist.get(profile)?.value; }
export function retryLocalChatPersistence(profile: string) {
  if (profile === localWriteProfile) flushChatPersist();
}

const throttledChatStorage = {
  getItem: (name: string) => {
    try {
      const raw = window.localStorage.getItem(name);
      if (!raw) return null;
      const envelope = JSON.parse(raw);
      const profile = useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID;
      const snapshot = envelope.cortexProfiles?.[profile] || (legacyOwner(envelope) === profile ? envelope : null);
      return snapshot || null;
    } catch { return null; }
  },
  setItem: (name: string, value: unknown) => {
    const profile = localWriteProfile;
    if (!profile) return;
    pendingChatPersist.set(profile, { name, value });
    useChatSaveStatus.getState().setChannel(profile, 'local', 'pending');
    if (chatPersistTimer) return;
    chatPersistTimer = setTimeout(flushChatPersist, 400);
  },
  removeItem: (name: string) => {
    try { window.localStorage.removeItem(name); } catch {}
  },
};

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', flushChatPersist);
  window.addEventListener('beforeunload', flushChatPersist);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushChatPersist();
  });
}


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
      isScrolledUp: false,
      setIsScrolledUp: (val) => set({ isScrolledUp: val }),
      abortController: null,
      streamingSessions: {},
      streamingStartedAt: {},
      abortControllers: {},
      draftAttachments: [],
      draftPrompt: null,
      setDraftPrompt: (text) =>
        set(
          text
            ? {
                draftPrompt: {
                  text,
                  profileId:
                    useProfileStore.getState().currentProfileId ||
                    DEFAULT_PROFILE_ID,
                  sessionId: get().activeSessionId,
                },
              }
            : { draftPrompt: null }
        ),

      get messages() {
        const state = get();
        if (!state) return [];
        const sessions = state.sessions || [];
        const active = sessions.find((s) => s.id === state.activeSessionId);
        return active ? active.messages : [];
      },

      getActiveSession: () => {
        const sessions = get().sessions || [];
        return sessions.find((s) => s.id === get().activeSessionId);
      },

      setActiveSession: (id) => {
        writeWindowSession(id);
        // Composer drafts live in FloatingInput, scoped by Profile + session.
        // Keep a pending draftPrompt request alive: it targets the scope that
        // existed when it was requested, not whichever chat is active now.
        set({ activeSessionId: id, draftAttachments: [] });
      },

      createNewChat: (projectId?: string | null) => {
        const newId = `session-${Date.now()}`;
        const activeProjId = get().getActiveSession()?.projectId;
        const registeredIds = new Set(
          useWorkspaceStore.getState().projects.map((p) => p.id)
        );
        const targetProjId =
          projectId === null
            ? undefined
            : projectId
              ? projectId
              : activeProjId && registeredIds.has(activeProjId)
                ? activeProjId
                : undefined;
        const newSession: ChatSession = {
          id: newId,
          projectId: targetProjId,
          title: '新对话',
          lastUpdated: '刚刚',
          lastUpdatedAt: Date.now(),
          messages: [],
          isPinned: false,
          isUnread: false,
        };
        writeWindowSession(newId);
        set((state) => ({
          sessions: [newSession, ...state.sessions],
          activeSessionId: newId,
        }));
        return newId;
      },

      forkSession: (sourceSessionId) => {
        const source = get().sessions.find((session) => session.id === sourceSessionId);
        if (!source) return null;
        const newId = `session-${Date.now()}-fork`;
        const fork: ChatSession = {
          ...source,
          id: newId,
          title: `${source.title || '未命名'} · 分支`,
          parentSessionId: source.id,
          lastUpdated: '刚刚',
          lastUpdatedAt: Date.now(),
          isPinned: false,
          isUnread: false,
          messages: source.messages.map((message) => ({ ...message })),
        };
        writeWindowSession(newId);
        set((state) => ({
          sessions: [fork, ...state.sessions],
          activeSessionId: newId,
        }));
        return newId;
      },

      setSessionGoal: (goal) => {
        const id = get().activeSessionId;
        if (!id) return;
        set((state) => ({
          sessions: state.sessions.map((session) =>
            session.id === id
              ? touchSession({ ...session, goal: goal.trim() || undefined })
              : session
          ),
        }));
      },

      togglePlanMode: () => {
        const id = get().activeSessionId;
        if (!id) return false;
        let next = false;
        set((state) => ({
          sessions: state.sessions.map((session) => {
            if (session.id !== id) return session;
            next = !session.planMode;
            return touchSession({ ...session, planMode: next });
          }),
        }));
        return next;
      },

      setSessionPlanMode: (sessionId, planMode) =>
        set((state) => ({
          sessions: state.sessions.map((session) =>
            session.id === sessionId
              ? touchSession({ ...session, planMode: Boolean(planMode) })
              : session
          ),
        })),

      setSessionParent: (sessionId, parentSessionId) =>
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.id === sessionId ? touchSession({ ...s, parentSessionId }) : s
          ),
        })),

      deleteSession: (id) => {
        disposeSessionRuntime(id);
        const { sessions, activeSessionId } = get();
        const filtered = sessions.filter((s) => s.id !== id);
        if (filtered.length === 0) {
          writeWindowSession(null);
          set({
            sessions: [],
            activeSessionId: null,
          });
        } else {
          const nextActive =
            activeSessionId === id
              ? (filtered.find((s) => !s.isArchived)?.id ?? null)
              : activeSessionId;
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
            s.id === id ? touchSession({ ...s, title: newTitle }) : s
          ),
        }));
      },

      togglePinSession: (id) => {
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.id === id ? touchSession({ ...s, isPinned: !s.isPinned }) : s
          ),
        }));
      },

      toggleUnreadSession: (id) => {
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.id === id ? touchSession({ ...s, isUnread: !s.isUnread }) : s
          ),
        }));
      },

      moveSessionToProject: (sessionId, targetProjectId) => {
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.id === sessionId
              ? touchSession({ ...s, projectId: targetProjectId })
              : s
          ),
        }));
      },

      deleteProjectSessions: (projectId) => {
        const profileId =
          useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID;
        const botSessionIds = botSessionIdsForProfile(
          profileId,
          useBotsStore.getState().bots
        );
        const plan = planProjectChatRemoval({
          projectId,
          sessions: get().sessions,
          botSessionIds,
        });
        if (plan.deleteIds.length === 0) return [];

        const removed = new Set(plan.deleteIds);
        // Tear down the per-session engine sockets before their records vanish.
        plan.deleteIds.forEach(disposeSessionRuntime);
        set((state) => {
          const sessions = state.sessions.filter(
            (session) => !removed.has(session.id)
          );
          if (!removed.has(state.activeSessionId || '')) {
            return { sessions };
          }
          // Pick a stable, non-Bot, non-archived fallback. If only Bot or
          // archived rows remain, create a fresh Work conversation so prompt
          // submission never targets a removed/deleted session.
          const visible = sessions.filter(
            (session) =>
              !session.isArchived &&
              !botSessionIds.has(session.id) &&
              !session.id.startsWith('bot-')
          );
          const nextActiveId = visible[0]?.id ?? null;
          writeWindowSession(nextActiveId);
          return {
            sessions,
            activeSessionId: nextActiveId,
            draftAttachments: [],
          };
        });
        return plan.deleteIds;
      },

      setSessionSection: (sessionId, section) => {
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.id === sessionId ? touchSession({ ...s, section }) : s
          ),
        }));
      },

      archiveSession: (sessionId) => {
        disposeSessionRuntime(sessionId);
        set((state) => {
          const updated = state.sessions.map((s) =>
            s.id === sessionId ? touchSession({ ...s, isArchived: true }) : s
          );
          const visible = updated.filter((s) => !s.isArchived);
          if (visible.length === 0) {
            // Archiving the last visible chat must not leave activeSessionId
            // null; sendPrompt would then write to a non-existent session.
            const fallback = createEmptySession();
            writeWindowSession(fallback.id);
            return {
              sessions: [...updated, fallback],
              activeSessionId: fallback.id,
            };
          }
          const nextActive =
            state.activeSessionId === sessionId
              ? visible[0].id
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
            session.id === sessionId
              ? touchSession({ ...session, isArchived: false })
              : session
          ),
        }));
      },

      clearAllSessions: () => {
        get().sessions.forEach((session) => disposeSessionRuntime(session.id));
        writeWindowSession(null);
        set({
          sessions: [],
          activeSessionId: null,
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
                  lastUpdatedAt: Date.now(),
                }
              : s
          ),
        });
      },

      appendMessagesToSession: (sessionId, messages, beforeId) => set((state) => ({
        sessions: state.sessions.map((session) => {
          if (session.id !== sessionId) return session;
          const index = beforeId ? session.messages.findIndex((message) => message.id === beforeId) : -1;
          const next = [...session.messages];
          next.splice(index < 0 ? next.length : index, 0, ...messages);
          return touchSession({ ...session, messages: next });
        }),
      })),

      updateMessage: (id, updateFn) => {
        const { activeSessionId, sessions } = get();
        if (!activeSessionId) return;

        set({
          sessions: sessions.map((s) => {
            if (s.id !== activeSessionId) return s;
            return {
              ...s,
              messages: s.messages.map((m) => (m.id === id ? updateFn(m) : m)),
              lastUpdatedAt: Date.now(),
            };
          }),
        });
      },

      updateMessageInSession: (sessionId, id, updateFn) => {
        set((state) => ({
          sessions: state.sessions.map((session) => {
            if (session.id !== sessionId) return session;
            return touchSession({
              ...session,
              messages: session.messages.map((message) =>
                message.id === id ? updateFn(message) : message
              ),
            });
          }),
        }));
      },

      truncateMessagesFrom: (messageId) => {
        const { activeSessionId, sessions } = get();
        if (!activeSessionId) return;
        set({
          sessions: sessions.map((session) => {
            if (session.id !== activeSessionId) return session;
            const index = session.messages.findIndex((message) => message.id === messageId);
            if (index < 0) return session;
            return { ...session, messages: session.messages.slice(0, index), lastUpdatedAt: Date.now() };
          }),
        });
      },

      setIsStreaming: (val) => {
        const activeSessionId = get().activeSessionId;
        if (!activeSessionId) {
          set({ isStreaming: val });
          return;
        }
        set((state) => {
          const nextStarted = { ...state.streamingStartedAt };
          if (val) {
            if (!nextStarted[activeSessionId]) nextStarted[activeSessionId] = Date.now();
          } else {
            delete nextStarted[activeSessionId];
          }
          return {
            isStreaming: val,
            streamingSessions: { ...state.streamingSessions, [activeSessionId]: val },
            streamingStartedAt: nextStarted,
          };
        });
      },
      setAbortController: (ac) => {
        const activeSessionId = get().activeSessionId;
        if (!activeSessionId) {
          set({ abortController: ac });
          return;
        }
        set((state) => ({
          abortController: ac,
          abortControllers: { ...state.abortControllers, [activeSessionId]: ac },
        }));
      },
      setSessionStreaming: (sessionId, val) =>
        set((state) => {
          const nextStarted = { ...state.streamingStartedAt };
          if (val) {
            if (!nextStarted[sessionId]) nextStarted[sessionId] = Date.now();
          } else {
            delete nextStarted[sessionId];
          }
          return {
            // isStreaming is a compatibility mirror for the active session only.
            isStreaming:
              state.activeSessionId === sessionId ? val : state.isStreaming,
            streamingSessions: { ...state.streamingSessions, [sessionId]: val },
            streamingStartedAt: nextStarted,
          };
        }),
      setSessionAbortController: (sessionId, ac) =>
        set((state) => ({
          abortController:
            state.activeSessionId === sessionId ? ac : state.abortController,
          abortControllers: { ...state.abortControllers, [sessionId]: ac },
        })),
      stopStreaming: () => {
        const state = get();
        const activeSessionId = state.activeSessionId;
        const ac = activeSessionId
          ? state.abortControllers[activeSessionId] || state.abortController
          : state.abortController;
        if (ac) ac.abort();
        set((next) => {
          const nextStarted = { ...next.streamingStartedAt };
          if (activeSessionId) delete nextStarted[activeSessionId];
          return {
            isStreaming: false,
            abortController: null,
            streamingSessions: activeSessionId
              ? { ...next.streamingSessions, [activeSessionId]: false }
              : next.streamingSessions,
            streamingStartedAt: nextStarted,
            abortControllers: activeSessionId
              ? { ...next.abortControllers, [activeSessionId]: null }
              : next.abortControllers,
          };
        });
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
      storage: throttledChatStorage as any,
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
        sessions.forEach((s) => {
          if (s.projectId === 'proj-cortex') s.projectId = 'default';
        });
        const cleaned = sessions;
        // Clean legacy assistant text that mentioned the internal runtime.
        const sanitize = (text: string) =>
          String(text || '')
            .replace(/p\u0069\s+(coding\s+)?agent\s+harness/gi, 'Cortex')
            .replace(/coding\s+agent\s+harness/gi, 'Cortex')
            .replace(/\bp\u0069\s+harness\b/gi, 'Cortex')
            .replace(/running inside (the\s+)?p\u0069/gi, 'running inside Cortex')
            .replace(/\bP\u0049_[A-Z0-9_]+/g, '[内部信息]')
            .replace(/\bp\u0069\b/gi, 'Cortex');
        cleaned.forEach((session) => {
          session.messages?.forEach((message) => {
            if (message.role !== 'assistant') return;
            // Capture source lengths before sanitization. If a replacement
            // changes a string's length, persisted activity offsets no longer
            // address the same UTF-16 units; the sidecar is dropped so the
            // legacy fallback renders every surviving character.
            const previousLengths = {
              content:
                typeof message.content === 'string' ? message.content.length : 0,
              thinking: message.thinking?.content?.length ?? 0,
            };
            message.content = sanitize(message.content);
            if (message.thinking?.content) {
              message.thinking.content = sanitize(message.thinking.content);
            }
            message.toolCalls?.forEach((tool) => {
              if (tool.command) tool.command = sanitize(tool.command);
              if (tool.output) tool.output = sanitize(tool.output);
            });
            if (message.activity) {
              message.activity = migrateMessageActivity(
                message,
                previousLengths
              );
            }
          });
        });
        const windowActive = readWindowSession();
        const activeId =
          windowActive && cleaned.some((session) => session.id === windowActive)
            ? windowActive
            : cleaned.some((session) => session.id === p.activeSessionId)
              ? p.activeSessionId!
              : cleaned[0]?.id ?? null;
        writeWindowSession(activeId);
        return {
          ...current,
          ...p,
          sessions: cleaned,
          activeSessionId: activeId,
          // Drafts are live window state; never hydrate them from disk.
          draftAttachments: [],
          draftPrompt: null,
        };
      },
    }
  )
);

export let broadcastProjectRemoval: (profileId: string, projectId: string) => void = () => {};

// Multi-window chat-list sync. Each window keeps its own activeSessionId, but
// session records are merged by id + lastUpdatedAt instead of replacing the
// whole array (the old persist behavior was last-write-wins).
if (typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined') {
  const channel = new BroadcastChannel('cortex-chat-sync');
  const currentChatProfileId = () =>
    useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID;
  const removedProjects = new Map<string, Set<string>>();
  function rememberProjectRemoval(profileId: string, projectId: string) {
    const projects = removedProjects.get(profileId) || new Set<string>();
    projects.add(projectId);
    removedProjects.set(profileId, projects);
  }
  broadcastProjectRemoval = (profileId, projectId) => {
    rememberProjectRemoval(profileId, projectId);
    channel.postMessage({ source: WINDOW_ID, profileId, removedProjectId: projectId });
  };
  let syncTimer: ReturnType<typeof setTimeout> | null = null;
  let applyingRemote = false;
  let lastSerialized = '';
  let lastBroadcastIds = new Set(
    useChatStore.getState().sessions.map((session) => session.id)
  );

  const mergeSessions = (local: ChatSession[], remote: ChatSession[]) => {
    const byId = new Map(local.map((session) => [session.id, session]));
    for (const incoming of remote || []) {
      if (!incoming?.id) continue;
      const current = byId.get(incoming.id);
      if (!current || (incoming.lastUpdatedAt || 0) >= (current.lastUpdatedAt || 0)) {
        byId.set(incoming.id, incoming);
      }
    }
    return Array.from(byId.values()).sort(
      (a, b) => (b.lastUpdatedAt || 0) - (a.lastUpdatedAt || 0)
    );
  };

  useChatStore.subscribe((state) => {
    if (applyingRemote) return;
    const serialized = JSON.stringify(state.sessions);
    if (serialized === lastSerialized) return;
    lastSerialized = serialized;
    if (syncTimer) clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      const nextIds = new Set(state.sessions.map((session) => session.id));
      const deletedIds = [...lastBroadcastIds].filter((id) => !nextIds.has(id));
      lastBroadcastIds = nextIds;
      channel.postMessage({
        source: WINDOW_ID,
        profileId: currentChatProfileId(),
        sessions: state.sessions,
        deletedIds,
      });
    }, 250);
  });

  channel.onmessage = (event) => {
    const data = event.data;
    if (!data || data.source === WINDOW_ID) return;
    const profileId = data.profileId || DEFAULT_PROFILE_ID;
    if (typeof data.removedProjectId === 'string' && data.removedProjectId !== DEFAULT_PROJECT_ID) {
      rememberProjectRemoval(profileId, data.removedProjectId);
      if (profileId === currentChatProfileId()) {
        useChatStore.getState().deleteProjectSessions(data.removedProjectId);
        useWorkspaceStore.getState().removeProject(data.removedProjectId);
      }
      return;
    }
    // A window on another profile must never merge its conversations into this one.
    if (!Array.isArray(data.sessions) || profileId !== currentChatProfileId()) return;
    const marked = removedProjects.get(profileId);
    const privateIds = marked ? botSessionIdsForProfile(profileId, useBotsStore.getState().bots) : null;
    const incoming = data.sessions.filter((session: ChatSession) =>
      !session?.projectId || !marked?.has(session.projectId) || privateIds?.has(session.id)
    );
    const deletedIds = new Set(
      Array.isArray(data.deletedIds) ? data.deletedIds.map(String) : []
    );
    applyingRemote = true;
    try {
      const local = useChatStore
        .getState()
        .sessions.filter((session) => !deletedIds.has(session.id));
      const merged = mergeSessions(local, incoming);
      const active = useChatStore.getState().activeSessionId;
      const activeSessionId = merged.some((session) => session.id === active)
        ? active
        : merged[0]?.id || null;
      if (activeSessionId !== active) writeWindowSession(activeSessionId);
      useChatStore.setState({ sessions: merged, activeSessionId });
      lastBroadcastIds = new Set(merged.map((session) => session.id));
      lastSerialized = JSON.stringify(merged);
    } finally {
      applyingRemote = false;
    }
  };
}
