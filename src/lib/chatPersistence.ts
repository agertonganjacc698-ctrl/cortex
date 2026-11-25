import { coreFetch } from './coreAuth';
import { canonicalBotChatId } from './bots';
import { useChatStore, flushChatStatePersistence } from '../store/useChatStore';
import { useProfileStore } from '../store/useProfileStore';
import { DEFAULT_PROFILE_ID } from '../lib/profiles';

const BRIDGE = 'http://127.0.0.1:8765';
/**
 * Records which profile the WebView-local chat snapshot belongs to. The
 * Zustand chat key itself is global, so this marker is what prevents a startup
 * after a half-finished switch from merging one profile's cached chats into
 * another profile.
 */
const CHAT_PROFILE_KEY = 'cortex-chat-profile';
let started = false;
/**
 * The profile whose conversations are currently in useChatStore. `null` means
 * the store is mid-hydration / mid-profile-switch and must not be written to
 * disk yet.
 */
let hydratedProfileId: string | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let pendingSave: PendingSave | null = null;
let lastPersistedIds = new Set<string>();
let saveSeq = 0;
let loadSeq = 0;

interface PendingSave {
  profileId: string;
  sessions: any[];
  activeSessionId: string | null;
  deletedIds: string[];
}

function currentProfileId(): string {
  return useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID;
}

function conversationsUrl(profileId: string): string {
  return `${BRIDGE}/api/conversations?profile=${encodeURIComponent(profileId)}`;
}

function storedChatProfileId(): string | null {
  try {
    return window.localStorage.getItem(CHAT_PROFILE_KEY);
  } catch {
    return null;
  }
}

function rememberChatProfile(profileId: string) {
  try {
    window.localStorage.setItem(CHAT_PROFILE_KEY, profileId);
  } catch {}
}

/**
 * The current core reads `deletedIds`; `deletedSessions` carries the same
 * tombstones in the map shape returned by GET so both sides of the contract
 * (docs/AGENT-REFORM-WIRING.md 7.1 and the conversation API) stay explicit.
 * The server ignores unknown fields, so sending both is backward compatible.
 */
function putConversations(save: PendingSave, keepalive = false): Promise<Response> {
  const deletedSessions: Record<string, number> = {};
  const now = Date.now();
  for (const id of save.deletedIds) deletedSessions[id] = now;
  return coreFetch(`${BRIDGE}/api/conversations`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      profile: save.profileId,
      sessions: save.sessions,
      activeSessionId: save.activeSessionId,
      deletedIds: save.deletedIds,
      deletedSessions,
    }),
    ...(keepalive ? { keepalive: true } : {}),
  });
}

export async function persistProjectChatRemoval(projectId: string, profileId: string) {
  if (!started || hydratedProfileId !== profileId) {
    throw new Error('聊天记录尚未加载，请稍后重试。');
  }
  const response = await coreFetch(`${BRIDGE}/api/conversations`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ profile: profileId, sessions: [], deleteProjectId: projectId }),
  });
  if (!response.ok) throw new Error('无法保存项目聊天删除，请检查 Cortex Core 后重试。');
  const result = await response.json();
  if (result.deletedProjectId !== projectId) {
    throw new Error('当前 Cortex Core 不支持按项目删除聊天，请更新后重试。');
  }
}

function clearSaveTimer() {
  if (!saveTimer) return;
  clearTimeout(saveTimer);
  saveTimer = null;
}

function flushPendingSave(keepalive = false) {
  clearSaveTimer();
  const save = pendingSave;
  pendingSave = null;
  if (!save) return;
  void putConversations(save, keepalive).catch(() => {});
}

async function loadFromDisk(options: { replace?: boolean } = {}) {
  const replace = Boolean(options.replace);
  const profileId = currentProfileId();
  const requestSeq = ++loadSeq;

  try {
    const res = await coreFetch(conversationsUrl(profileId), { cache: 'no-store' });
    if (!res.ok) throw new Error(`conversations HTTP ${res.status}`);
    const data = await res.json();

    // A switch may have started another load while this response was in
    // flight. Never apply one profile's history to another.
    if (requestSeq !== loadSeq || currentProfileId() !== profileId) return;

    const deletedSessions =
      data.deletedSessions && typeof data.deletedSessions === 'object'
        ? data.deletedSessions
        : {};
    const deletedProjects = data.deletedProjects || {};
    const isDeleted = (session: any) =>
      Boolean(session?.id && (
        Object.prototype.hasOwnProperty.call(deletedSessions, session.id) ||
        (session.id !== canonicalBotChatId(profileId) &&
          session.projectId && Object.prototype.hasOwnProperty.call(deletedProjects, session.projectId))
      ));
    const diskSessions = (Array.isArray(data.sessions) ? data.sessions : []).filter(
      (session: any) => session?.id && !isDeleted(session)
    );

    const current = useChatStore.getState();
    // Only trust the WebView-local snapshot when it was written for this
    // profile. Legacy snapshots (no marker) belong to the default profile;
    // named profiles always start disk-authoritative.
    const localSnapshotProfile = storedChatProfileId();
    const localBelongsToProfile =
      localSnapshotProfile === profileId ||
      (localSnapshotProfile === null && profileId === DEFAULT_PROFILE_ID);
    const localSessions = localBelongsToProfile
      ? current.sessions.filter((session) => session?.id && !isDeleted(session))
      : [];

    const botSessionId = canonicalBotChatId(profileId);
    const isWorkSession = (session: { id: string }) => session.id !== botSessionId;
    let sessions: any[];
    let activeSessionId: string | null | undefined;

    if (replace) {
      // Profile switch: the in-memory list belongs to the previous profile.
      // Replace it wholesale; merging here is exactly how conversations leak
      // from one profile into another.
      sessions = [...diskSessions];
      if (!sessions.some(isWorkSession)) {
        useChatStore.setState({ sessions, activeSessionId: null });
        useChatStore.getState().createNewChat(null);
        sessions = useChatStore.getState().sessions;
      }
      const workSessions = sessions.filter(isWorkSession);
      const diskActive = workSessions.find((session) => session.id === data.activeSessionId);
      activeSessionId = diskActive?.id ?? workSessions[0]?.id;
    } else {
      // Initial hydration for the already-selected profile: keep the existing
      // local/disk merge so a first upgrade can migrate WebView-local history.
      const hasTombstonedLocals =
        localBelongsToProfile && localSessions.length !== current.sessions.length;
      if (diskSessions.length > 0 || hasTombstonedLocals) {
        const merged = new Map<string, any>();
        for (const session of diskSessions) merged.set(session.id, session);
        for (const session of localSessions) {
          const previous = merged.get(session.id);
          // Zustand hydration can come from an older localStorage snapshot.
          // Never let it overwrite a newer on-disk conversation.
          if (
            !previous ||
            (session.lastUpdatedAt || 0) >= (previous.lastUpdatedAt || 0)
          ) {
            merged.set(session.id, session);
          }
        }
        sessions = [...merged.values()];
      } else {
        // Disk is empty: keep local sessions only when they belong to this
        // profile so the migration PUT can copy them to the selected profile.
        sessions = localSessions;
      }
      if (!sessions.some(isWorkSession)) {
        // Retain legacy Bot history for the initial sync so the Bots pane can
        // read it, while selecting a separate conversation for Work.
        useChatStore.setState({ sessions, activeSessionId: null });
        useChatStore.getState().createNewChat(null);
        sessions = useChatStore.getState().sessions;
      }
      const workSessions = sessions.filter(isWorkSession);
      const currentActive = workSessions.find(
        (session) => session.id === current.activeSessionId
      );
      const diskActive = workSessions.find(
        (session) => session.id === data.activeSessionId
      );
      activeSessionId =
        (currentActive?.messages?.length || 0) > 0
          ? current.activeSessionId
          : (diskActive?.messages?.length || 0) > 0
            ? data.activeSessionId
            : currentActive
              ? current.activeSessionId
              : workSessions[0]?.id;
    }

    // Publish hydration state before the store mutation: the subscription runs
    // synchronously and must see the new profile + id set.
    hydratedProfileId = profileId;
    lastPersistedIds = new Set(sessions.map((session) => session.id));
    useChatStore.setState({ sessions });
    if (activeSessionId) {
      useChatStore.getState().setActiveSession(activeSessionId);
    }
    // Persist the new snapshot synchronously first; only then record that the
    // local snapshot belongs to this profile. If the app dies in between, the
    // old marker makes the next startup treat disk as authoritative instead of
    // merging another profile's cached chats.
    flushChatStatePersistence();
    rememberChatProfile(profileId);
  } catch {
    // Core is not ready yet. Do not mark hydration complete and never PUT an
    // empty/partial state over the last good disk snapshot.
    if (requestSeq === loadSeq) {
      hydratedProfileId = null;
      setTimeout(() => {
        // A profile switch (or a newer load) may have superseded this retry.
        if (requestSeq === loadSeq && currentProfileId() === profileId) {
          void loadFromDisk({ replace });
        }
      }, 1000);
    }
    return;
  }
}

/**
 * Flush the previous profile's pending save, drop write suppression, and
 * replace the visible conversations with the newly selected profile's history.
 */
export function reloadChatsForProfile() {
  if (!started) return;
  flushPendingSave();
  hydratedProfileId = null;
  lastPersistedIds = new Set();
  // Hide the previous profile's conversations immediately. The list is already
  // flushed to its own profile on disk; leaving it visible would leak one
  // profile into another while the new GET is in flight.
  useChatStore.setState({
    sessions: [],
    activeSessionId: null,
    draftAttachments: [],
    // Keep a pending draftPrompt request: it carries its own Profile + session
    // target and must not be redirected into the newly selected Profile.
  });
  useChatStore.getState().createNewChat(null);
  void loadFromDisk({ replace: true }).catch(() => {});
}

export function initChatPersistence() {
  if (started) return;
  started = true;
  void loadFromDisk();

  if (typeof window !== 'undefined') {
    // The 400ms debounce can be pending when the window closes; flush a
    // best-effort save so a last-second deletion is not lost.
    window.addEventListener('pagehide', () => {
      flushPendingSave(true);
      const profileId = currentProfileId();
      if (hydratedProfileId !== profileId) return;
      try {
        const state = useChatStore.getState();
        const nextIds = new Set(state.sessions.map((session) => session.id));
        const deletedIds = [...lastPersistedIds].filter((id) => !nextIds.has(id));
        void putConversations(
          {
            profileId,
            sessions: state.sessions,
            activeSessionId: state.activeSessionId,
            deletedIds,
          },
          true
        ).catch(() => {});
      } catch {}
    });

    window.addEventListener('cortex-profile-changed', () => {
      reloadChatsForProfile();
    });
  }

  useChatStore.subscribe((state) => {
    const profileId = currentProfileId();
    // Ignore mutations made while another profile's history is loading; they
    // would otherwise be written into the newly selected profile.
    if (hydratedProfileId !== profileId) return;

    const nextIds = new Set(state.sessions.map((session) => session.id));
    const deletedIds = [...lastPersistedIds].filter((id) => !nextIds.has(id));
    pendingSave = {
      profileId,
      sessions: state.sessions,
      activeSessionId: state.activeSessionId,
      deletedIds,
    };
    clearSaveTimer();
    saveTimer = setTimeout(() => {
      saveTimer = null;
      const save = pendingSave;
      pendingSave = null;
      if (!save) return;
      const seq = ++saveSeq;
      void putConversations(save)
        .then((response) => {
          // Only forget deletions after the disk actually accepted them;
          // otherwise a transient failure resurrects the session on reload.
          // Ignore responses from superseded saves or another profile.
          if (
            response.ok &&
            seq === saveSeq &&
            hydratedProfileId === save.profileId
          ) {
            lastPersistedIds = new Set(
              save.sessions.map((session) => session.id)
            );
          }
        })
        .catch(() => {});
    }, 400);
  });
}
