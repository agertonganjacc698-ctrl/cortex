import { coreFetch } from './coreAuth';
import { canonicalBotChatId, botSessionIdsForProfile } from './bots';
import { useBotsStore } from '../store/useBotsStore';
import { useChatStore, flushChatStatePersistence, setChatPersistenceProfile, storedChatProfileId, storedChatDeletedIds, storedChatSnapshot, hasChatPersistenceProfile, getPendingLocalSnapshot, retryLocalChatPersistence } from '../store/useChatStore';
import { createChatSaveQueue } from './chatSaveQueue';
import { useChatSaveStatus } from './chatSaveStatus';
import { useProfileStore } from '../store/useProfileStore';
import { DEFAULT_PROFILE_ID } from '../lib/profiles';

const BRIDGE = 'http://127.0.0.1:8765';
let started = false;
let hydratedProfileId: string | null = null;
let loadSeq = 0;
let lastLoadReplace = false;
let loadingProfileId: string | null = null;
let suppressLoadingCapture = false;
const loadingDrafts = new Map<string, { sessions: any[]; activeSessionId: string | null }>();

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

/**
 * The current core reads `deletedIds`; `deletedSessions` carries the same
 * tombstones in the map shape returned by GET so both sides of the contract
 * (docs/AGENT-REFORM-WIRING.md 7.1 and the conversation API) stay explicit.
 * The server ignores unknown fields, so sending both is backward compatible.
 */
function putConversations(save: PendingSave, keepalive = false, signal?: AbortSignal): Promise<Response> {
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
    signal,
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
    signal: AbortSignal.timeout(8000),
    body: JSON.stringify({ profile: profileId, sessions: [], deleteProjectId: projectId }),
  });
  if (!response.ok) throw new Error('无法保存项目聊天删除，请检查 Cortex Core 后重试。');
  const result = await response.json();
  if (result.success !== true || result.deletedProjectId !== projectId) {
    throw new Error('当前 Cortex Core 不支持按项目删除聊天，请更新后重试。');
  }
}

const saveQueue = createChatSaveQueue(putConversations, (profile, state) => {
  useChatSaveStatus.getState().setChannel(profile, 'core', state);
}, (profile, id) => id.startsWith('bot-') || botSessionIdsForProfile(profile, useBotsStore.getState().bots).has(id));

export function retryChatSave(profile: string) {
  retryLocalChatPersistence(profile);
  saveQueue.retry(profile);
  if (started && profile === currentProfileId() && hydratedProfileId === null) void loadFromDisk({ replace: lastLoadReplace });
}

export function chatSaveRecoveryData(profile: string): string | null {
  const pending = saveQueue.pending(profile);
  const loading = loadingDrafts.get(profile);
  if (loading) {
    const sessions = new Map((pending?.sessions || []).map((session) => [String(session.id), session]));
    for (const session of loading.sessions) sessions.set(String(session.id), session);
    return JSON.stringify({ profileId: profile, sessions: [...sessions.values()], activeSessionId: loading.activeSessionId, deletedIds: pending?.deletedIds || [] }, null, 2);
  }
  if (pending) return JSON.stringify(pending, null, 2);
  const local = getPendingLocalSnapshot(profile);
  if (local) return JSON.stringify({ profileId: profile, localSnapshot: local }, null, 2);
  if (hydratedProfileId !== profile && !(profile === currentProfileId() && hasChatPersistenceProfile(profile))) return null;
  const state = useChatStore.getState();
  return JSON.stringify({ profileId: profile, sessions: state.sessions, activeSessionId: state.activeSessionId }, null, 2);
}

async function loadFromDisk(options: { replace?: boolean } = {}) {
  const replace = Boolean(options.replace);
  lastLoadReplace = replace;
  const profileId = currentProfileId();
  loadingProfileId = profileId;
  const requestSeq = ++loadSeq;

  try {
    const res = await coreFetch(conversationsUrl(profileId), { cache: 'no-store', signal: AbortSignal.timeout(5000) });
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
    const pending = saveQueue.pending(profileId);
    const loading = loadingDrafts.get(profileId);
    const localDeleted = storedChatDeletedIds(profileId);
    saveQueue.restoreDeletions(profileId, localDeleted);
    const privateIds = botSessionIdsForProfile(profileId, useBotsStore.getState().bots);
    const pendingDeleted = new Set([...(pending?.deletedIds || []), ...localDeleted].filter((id) => !id.startsWith('bot-') && !privateIds.has(id)));
    const isDeleted = (session: any) =>
      Boolean(session?.id && (
        pendingDeleted.has(String(session.id)) ||
        Object.prototype.hasOwnProperty.call(deletedSessions, session.id) ||
        (!String(session.id).startsWith('bot-') && !privateIds.has(String(session.id)) &&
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
      const merged = new Map<string, any>();
      for (const session of diskSessions) merged.set(session.id, session);
      const savedLocal = storedChatSnapshot(profileId)?.state?.sessions;
      for (const session of Array.isArray(savedLocal) ? savedLocal : []) {
        if (!session?.id || isDeleted(session)) continue;
        const previous = merged.get(session.id);
        if (!previous || (session.lastUpdatedAt || 0) >= (previous.lastUpdatedAt || 0)) merged.set(session.id, session);
      }
      for (const session of [...(pending?.sessions || []), ...(loading?.sessions || [])]) {
        if (session?.id && !isDeleted(session)) merged.set(session.id, session);
      }
      sessions = [...merged.values()];
      if (!sessions.some(isWorkSession)) {
        suppressLoadingCapture = true;
        try {
          useChatStore.setState({ sessions, activeSessionId: null });
          useChatStore.getState().createNewChat(null);
          sessions = useChatStore.getState().sessions;
        } finally { suppressLoadingCapture = false; }
      }
      const workSessions = sessions.filter(isWorkSession);
      const diskActive = workSessions.find((session) => session.id === data.activeSessionId);
      activeSessionId = workSessions.find((session) => session.id === (loading?.activeSessionId || pending?.activeSessionId))?.id ?? diskActive?.id ?? workSessions[0]?.id;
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
        suppressLoadingCapture = true;
        try {
          useChatStore.setState({ sessions, activeSessionId: null });
          useChatStore.getState().createNewChat(null);
          sessions = useChatStore.getState().sessions;
        } finally { suppressLoadingCapture = false; }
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
    saveQueue.seed(profileId, diskSessions.map((session: any) => String(session.id)));
    hydratedProfileId = profileId;
    loadingProfileId = null;
    loadingDrafts.delete(profileId);
    useChatSaveStatus.getState().setVolatile(profileId, false);
    setChatPersistenceProfile(profileId);
    useChatStore.setState({ sessions });
    if (activeSessionId) {
      useChatStore.getState().setActiveSession(activeSessionId);
    }
    flushChatStatePersistence();
  } catch {
    // Core is not ready yet. Do not mark hydration complete and never PUT an
    // empty/partial state over the last good disk snapshot.
    if (requestSeq === loadSeq) {
      useChatSaveStatus.getState().setChannel(profileId, 'core', 'failed');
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
  flushChatStatePersistence();
  if (hydratedProfileId) void saveQueue.flush(hydratedProfileId);
  hydratedProfileId = null;
  setChatPersistenceProfile(null);
  // Hide the previous profile's conversations immediately. The list is already
  // flushed to its own profile on disk; leaving it visible would leak one
  // profile into another while the new GET is in flight.
  suppressLoadingCapture = true;
  try {
    useChatStore.setState({
      sessions: [], activeSessionId: null, draftAttachments: [],
      // draftPrompt carries its own original profile and session.
    });
    useChatStore.getState().createNewChat(null);
  } finally { suppressLoadingCapture = false; }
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
      flushChatStatePersistence();
      if (hydratedProfileId) void saveQueue.flush(hydratedProfileId, true);
    });

    window.addEventListener('cortex-profile-changed', () => {
      reloadChatsForProfile();
    });
  }

  useChatStore.subscribe((state) => {
    const profileId = currentProfileId();
    // Ignore mutations made while another profile's history is loading; they
    // would otherwise be written into the newly selected profile.
    if (hydratedProfileId !== profileId) {
      if (!suppressLoadingCapture && loadingProfileId === profileId) {
        loadingDrafts.set(profileId, { sessions: state.sessions, activeSessionId: state.activeSessionId });
        useChatSaveStatus.getState().setVolatile(profileId, true);
        useChatSaveStatus.getState().setChannel(profileId, 'local', 'pending');
      }
      return;
    }

    saveQueue.enqueue(profileId, state.sessions, state.activeSessionId);

  });
}
