import { create } from 'zustand';
import { useProfileStore, DEFAULT_PROFILE_ID } from './useProfileStore';
import {
  BotApiError,
  MAX_MESSAGE_CHARS,
  MAX_MESSAGES_PER_ROOM,
  MAX_ROOM_NAME_CHARS,
  OPTIMISTIC_MESSAGE_PREFIX,
  ROOM_MAX_MEMBERS,
  ROOM_MIN_MEMBERS,
  createBot as createBotRequest,
  createRoom as createRoomRequest,
  dissolveRoom as dissolveRoomRequest,
  updateRoom as updateRoomRequest,
  getRoom as getRoomRequest,
  lastMessageId,
  listBots as listBotsRequest,
  listMessages as listMessagesRequest,
  listRooms as listRoomsRequest,
  removeBot as removeBotRequest,
  updateBot as updateBotRequest,
  sendMessage as sendMessageRequest,
  stopRoomDiscussion as stopRoomDiscussionRequest,
} from '../lib/bots';
import type {
  Bot,
  BotRoom,
  BotRoomMessage,
  CreateBotInput,
  RoomSettings,
  SendRoomResult,
} from '../lib/bots';
import { PROFILE_ID_PATTERN } from '../lib/profiles';

const POLL_INTERVAL_MS = 2000;

interface PendingSend {
  eventId: string;
  text: string;
  optimisticId: string;
  createdAt: string;
  /** Stable owner identity; a send belongs to exactly one Profile + room. */
  profileId: string;
  roomId: string;
}

interface SendFailure {
  eventId: string;
  text: string;
  message: string;
  createdAt: string;
}

/**
 * Stable client identity for room-scoped UI state. Profiles own rooms, so the
 * room id alone is not enough: the same id must never leak across a Profile
 * switch, and late responses must be checked against this exact scope.
 */
export function roomScopeKey(profileId: string, roomId: string): string {
  return `${profileId}\u0000${roomId}`;
}

/**
 * Latest accepted send metadata for one Profile + room. The room transcript is
 * deliberately excluded: `rooms` already owns the canonical snapshot, and a
 * hidden-room receipt must not retain a second copy of every room's messages.
 */
type SendReceipt = Omit<SendRoomResult, 'room'>;

/** Upper bound on retained receipts; the oldest scopes are evicted first. */
const MAX_SEND_RECEIPTS = 32;

function rememberSendReceipt(
  receipts: Record<string, SendReceipt>,
  scope: string,
  result: SendRoomResult
): Record<string, SendReceipt> {
  const next: Record<string, SendReceipt> = {};
  for (const [key, receipt] of Object.entries(receipts)) {
    if (key !== scope) next[key] = receipt;
  }
  next[scope] = {
    profile: result.profile,
    userMessage: result.userMessage,
    plan: result.plan,
    replies: result.replies,
    escalated: result.escalated,
    errors: result.errors,
  };
  const keys = Object.keys(next);
  const overflow = keys.length - MAX_SEND_RECEIPTS;
  for (let index = 0; index < overflow; index += 1) {
    delete next[keys[index]];
  }
  return next;
}

/** Rebuild the public `lastSend` shape from a receipt and the cached room. */
function projectSendReceipt(
  receipts: Record<string, SendReceipt>,
  profileId: string,
  roomId: string | null,
  room: BotRoom | null
): SendRoomResult | null {
  if (!room) return null;
  const receipt = roomId ? receipts[roomScopeKey(profileId, roomId)] : undefined;
  return receipt ? { ...receipt, room } : null;
}

interface BotsStore {
  /** Mirrors useUIStore.isBotsOpen so polling can be tied to the modal. */
  modalOpen: boolean;
  profileId: string;

  bots: Bot[];
  selectedBotId: string | null;
  selectedBot: Bot | null;
  botsLoading: boolean;

  rooms: BotRoom[];
  selectedRoomId: string | null;
  selectedRoom: BotRoom | null;
  roomsLoading: boolean;

  messages: BotRoomMessage[];
  /** Last server message id; optimistic `local-*` ids are never cursors. */
  messageCursor: string | null;
  lastSend: SendRoomResult | null;
  /** Compatibility projection of the selected room's active send. */
  pendingSend: PendingSend | null;
  /** Active send per Profile + room scope; rooms send independently. */
  pendingSends: Record<string, PendingSend>;
  /** Failed sends per scope, with the eventId needed for a safe retry. */
  sendFailures: Record<string, SendFailure>;
  /** Latest accepted send metadata per Profile + room, without a transcript. */
  sendReceipts: Record<string, SendReceipt>;
  /** Composer drafts per scope, preserved across room selection. */
  drafts: Record<string, string>;

  groupChatOpen: boolean;
  roomCreateOpen: boolean;
  loading: boolean;
  sending: boolean;
  actionKey: string | null;
  error: string | null;
  syncError: string | null;

  setModalOpen: (open: boolean) => void;
  clearError: () => void;
  handleProfileChange: (profileId: string) => void;

  load: () => Promise<void>;
  refresh: () => Promise<void>;
  selectBot: (botId: string | null) => void;
  selectRoom: (roomId: string | null) => void;
  openCreateRoom: () => void;
  cancelCreateRoom: () => void;
  setGroupChatOpen: (open: boolean) => void;
  setRoomDraft: (text: string) => void;

  createBot: (input: CreateBotInput) => Promise<Bot | null>;
  removeBot: (id: string) => Promise<void>;
  setBotWorkspace: (id: string, path: string | null) => Promise<void>;

  createRoom: (input: RoomSettings) => Promise<BotRoom | null>;
  updateRoom: (roomId: string, input: RoomSettings) => Promise<boolean>;
  dissolveRoom: (roomId: string) => Promise<boolean>;
  loadRoom: (roomId: string) => Promise<void>;
  pollRoom: () => Promise<void>;
  sendRoomMessage: (text: string) => Promise<boolean>;
  stopRoomDiscussion: () => Promise<void>;
}

function currentProfile(): string {
  return useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return typeof error === 'string' ? error : '未知错误';
}

function isRoomMissing(error: unknown): boolean {
  return (
    error instanceof BotApiError &&
    (error.code === 'ROOM_NOT_FOUND' ||
      (error.status === 404 && error.code !== 'MESSAGE_NOT_FOUND'))
  );
}

function sortBots(bots: Bot[]): Bot[] {
  return [...bots].sort((a, b) => {
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    return (a.title || a.id).localeCompare(b.title || b.id);
  });
}

function sortRooms(rooms: BotRoom[]): BotRoom[] {
  return [...rooms].sort((a, b) => {
    const at = Date.parse(a.updatedAt || '') || 0;
    const bt = Date.parse(b.updatedAt || '') || 0;
    if (at !== bt) return bt - at;
    return a.name.localeCompare(b.name);
  });
}

function upsertRoom(rooms: BotRoom[], room: BotRoom): BotRoom[] {
  return sortRooms([room, ...rooms.filter((item) => item.id !== room.id)]);
}

function isOptimistic(message: BotRoomMessage): boolean {
  return message.id.startsWith(OPTIMISTIC_MESSAGE_PREFIX);
}

function mergeMessages(
  existing: BotRoomMessage[],
  incoming: BotRoomMessage[]
): BotRoomMessage[] {
  const seen = new Set(existing.map((message) => message.id));
  const merged = [...existing];
  for (const message of incoming) {
    if (seen.has(message.id)) continue;
    seen.add(message.id);
    merged.push(message);
  }
  return merged;
}

function pendingOptimisticMessage(pending: PendingSend): BotRoomMessage {
  return {
    id: pending.optimisticId,
    author: 'user',
    role: 'user',
    text: pending.text,
    createdAt: pending.createdAt,
  };
}

function containsPendingUser(
  messages: BotRoomMessage[],
  pending: PendingSend
): boolean {
  const pendingAt = Date.parse(pending.createdAt);
  return messages.some((message) => {
    if (
      isOptimistic(message) ||
      message.role !== 'user' ||
      message.author !== 'user' ||
      message.text !== pending.text
    ) {
      return false;
    }
    // Repeated identical user messages are possible. Only a transcript entry
    // written around this send may acknowledge the optimistic copy.
    const messageAt = Date.parse(message.createdAt);
    if (!Number.isFinite(pendingAt) || !Number.isFinite(messageAt)) return true;
    return messageAt >= pendingAt - 2000;
  });
}

/** Apply a canonical room snapshot, keeping an unacknowledged optimistic send. */
function messagesFromRoom(
  room: BotRoom,
  pending: PendingSend | null,
  profileId: string
): BotRoomMessage[] {
  if (
    pending &&
    pending.roomId === room.id &&
    pending.profileId === profileId &&
    !containsPendingUser(room.messages, pending) &&
    !room.messages.some((message) => message.id === pending.optimisticId)
  ) {
    return [...room.messages, pendingOptimisticMessage(pending)];
  }
  return room.messages;
}

function appendPending(
  messages: BotRoomMessage[],
  pending: PendingSend | null
): BotRoomMessage[] {
  if (pending && !containsPendingUser(messages, pending)) {
    return [...messages, pendingOptimisticMessage(pending)];
  }
  return messages;
}

/**
 * Merge an append-only server transcript into the visible one. Current
 * messages always win, so a slow response can never rewind the transcript.
 * The optimistic copy is re-appended last until the server echoes it.
 */
function mergeRoomMessages(
  existing: BotRoomMessage[],
  incoming: BotRoomMessage[],
  pending: PendingSend | null
): BotRoomMessage[] {
  const canonical = existing.filter((message) => !isOptimistic(message));
  return appendPending(mergeMessages(canonical, incoming), pending);
}

function pendingSendFor(
  state: Pick<BotsStore, 'profileId' | 'selectedRoomId' | 'pendingSends'>,
  profileId: string,
  roomId: string | null
): PendingSend | null {
  if (!roomId) return null;
  return state.pendingSends[roomScopeKey(profileId, roomId)] || null;
}

function sendingFor(pendingSends: Record<string, PendingSend>, profileId: string, roomId: string | null): boolean {
  return Boolean(roomId && pendingSends[roomScopeKey(profileId, roomId)]);
}

function sendFailureMessage(error: unknown): string {
  // An HTTP error proves the request was rejected before delivery. Network
  // failures are ambiguous: the message may already be committed server-side,
  // so the retry must reuse the eventId rather than mint a new message.
  if (error instanceof BotApiError && error.status > 0) {
    return `发送消息失败：${errorMessage(error)}`;
  }
  return '发送状态未知：消息可能已送达。草稿已保留，原样重发会沿用同一消息标识，不会重复。';
}

function makeEventId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    // fall through
  }
  return `evt-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

let pollTimer: ReturnType<typeof setInterval> | null = null;
/**
 * Scope epoch that owns the in-flight poll lease, or null when no poll is
 * running. A poll only blocks requests of its own Profile + room generation;
 * a different scope may poll while an older request is still waiting, and a
 * request may only release the lease it took.
 */
let pollLeaseEpoch: number | null = null;
let pollTicks = 0;
let loadSeq = 0;
let roomSeq = 0;
/** Increments whenever the visible Profile/room selection changes. */
let scopeEpoch = 0;
/** Increments on every Profile reset so old sends cannot apply after a return. */
let profileEpoch = 0;

function stopPolling() {
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function startPolling() {
  stopPolling();
  pollTimer = setInterval(() => {
    void useBotsStore.getState().pollRoom();
  }, POLL_INTERVAL_MS);
}

export const useBotsStore = create<BotsStore>((set, get) => {
  const resetForProfile = (profileId: string) => {
    loadSeq += 1;
    roomSeq += 1;
    scopeEpoch += 1;
    profileEpoch += 1;
    pollLeaseEpoch = null;
    pollTicks = 0;
    stopPolling();
    set({
      profileId,
      bots: [],
      selectedBotId: null,
      selectedBot: null,
      botsLoading: false,
      rooms: [],
      selectedRoomId: null,
      selectedRoom: null,
      roomsLoading: false,
      messages: [],
      messageCursor: null,
      lastSend: null,
      pendingSend: null,
      pendingSends: {},
      sendFailures: {},
      sendReceipts: {},
      drafts: {},
      groupChatOpen: false,
      roomCreateOpen: false,
      loading: false,
      sending: false,
      actionKey: null,
      error: null,
      syncError: null,
    });
  };

  return {
    modalOpen: false,
    profileId: currentProfile(),

    bots: [],
    selectedBotId: null,
    selectedBot: null,
    botsLoading: false,

    rooms: [],
    selectedRoomId: null,
    selectedRoom: null,
    roomsLoading: false,

    messages: [],
    messageCursor: null,
    lastSend: null,
    pendingSend: null,
    pendingSends: {},
    sendFailures: {},
    sendReceipts: {},
    drafts: {},

    groupChatOpen: false,
    roomCreateOpen: false,
    loading: false,
    sending: false,
    actionKey: null,
    error: null,
    syncError: null,

    setModalOpen: (open) => {
      if (open === get().modalOpen) {
        if (open) void get().load();
        return;
      }
      if (open) {
        const profile = currentProfile();
        if (get().profileId !== profile) resetForProfile(profile);
        set({ modalOpen: true, error: null, syncError: null });
        if (get().groupChatOpen && get().selectedRoomId && !get().roomCreateOpen) {
          startPolling();
        }
        void get().load();
        return;
      }
      loadSeq += 1;
      roomSeq += 1;
      scopeEpoch += 1;
      pollLeaseEpoch = null;
      pollTicks = 0;
      stopPolling();
      set({
        modalOpen: false,
        roomCreateOpen: false,
        selectedRoomId: null,
        selectedRoom: null,
        messages: [],
        messageCursor: null,
        lastSend: null,
        pendingSend: null,
        pendingSends: {},
        sendFailures: {},
        sendReceipts: {},
        drafts: {},
        groupChatOpen: false,
        sending: false,
        syncError: null,
        loading: false,
        botsLoading: false,
        roomsLoading: false,
      });
    },

    clearError: () => set({ error: null, syncError: null }),

    handleProfileChange: (profileId) => {
      const next = profileId || DEFAULT_PROFILE_ID;
      resetForProfile(next);
      if (get().modalOpen) void get().load();
    },

    load: async () => {
      const profile = currentProfile();
      if (get().profileId !== profile) resetForProfile(profile);
      const seq = ++loadSeq;
      set({ loading: true, botsLoading: true, roomsLoading: true });
      const [botsResult, roomsResult] = await Promise.allSettled([
        listBotsRequest(profile),
        listRoomsRequest(profile),
      ]);
      if (seq !== loadSeq || currentProfile() !== profile) return;

      const errors: string[] = [];
      let bots = get().bots;
      if (botsResult.status === 'fulfilled') {
        bots = sortBots(botsResult.value);
      } else {
        errors.push(`加载 Bot 列表失败：${errorMessage(botsResult.reason)}`);
      }

      let rooms = get().rooms;
      if (roomsResult.status === 'fulfilled') {
        rooms = sortRooms(roomsResult.value);
      } else {
        errors.push(`加载群聊列表失败：${errorMessage(roomsResult.reason)}`);
      }

      const selectedRoomId = get().selectedRoomId;
      const selectedRoom = selectedRoomId
        ? rooms.find((room) => room.id === selectedRoomId) || null
        : null;
      const pending = pendingSendFor(get(), profile, selectedRoomId);
      const canonicalMessages = selectedRoom
        ? mergeRoomMessages(get().messages, selectedRoom.messages, null)
        : [];
      const mergedMessages = appendPending(canonicalMessages, pending);
      // Keep the selected room's cached transcript at least as new as what is
      // visible, so leaving and re-entering the room cannot rewind it.
      const roomsWithSelection = selectedRoom
        ? rooms.map((room) =>
            room.id === selectedRoom.id
              ? { ...selectedRoom, messages: canonicalMessages }
              : room
          )
        : rooms;

      let selectedBotId = get().selectedBotId;
      const selectionMode = Boolean(selectedRoomId || get().roomCreateOpen);
      if (!selectionMode) {
        if (!selectedBotId || !bots.some((bot) => bot.id === selectedBotId && !bot.archived)) {
          selectedBotId = bots.find((bot) => !bot.archived)?.id || null;
        }
      }

      set({
        profileId: profile,
        bots,
        rooms: roomsWithSelection,
        selectedBotId,
        selectedBot: selectedBotId
          ? bots.find((bot) => bot.id === selectedBotId) || null
          : null,
        loading: false,
        botsLoading: false,
        roomsLoading: false,
        error: errors.length ? errors.join('；') : null,
        ...(selectedRoomId
          ? selectedRoom
            ? {
                selectedRoom: { ...selectedRoom, messages: canonicalMessages },
                messages: mergedMessages,
                messageCursor: lastMessageId(mergedMessages),
              }
            : {
                selectedRoomId: null,
                selectedRoom: null,
                messages: [],
                messageCursor: null,
                lastSend: null,
                pendingSend: null,
                sending: false,
                groupChatOpen: false,
                sendReceipts: Object.fromEntries(
                  Object.entries(get().sendReceipts).filter(
                    ([key]) => key !== roomScopeKey(profile, selectedRoomId)
                  )
                ),
              }
          : {}),
      });
    },

    refresh: async () => {
      const roomId = get().selectedRoomId;
      await get().load();
      if (roomId && get().selectedRoomId === roomId) {
        await get().loadRoom(roomId);
      }
    },

    selectBot: (botId) => {
      loadSeq += 1;
      roomSeq += 1;
      scopeEpoch += 1;
      stopPolling();
      pollTicks = 0;
      set({
        selectedBotId: botId,
        selectedBot: get().bots.find((bot) => bot.id === botId) || null,
        selectedRoomId: null,
        selectedRoom: null,
        messages: [],
        messageCursor: null,
        lastSend: null,
        pendingSend: null,
        sending: false,
        groupChatOpen: false,
        roomCreateOpen: false,
        error: null,
        syncError: null,
      });
    },

    selectRoom: (roomId) => {
      loadSeq += 1;
      roomSeq += 1;
      scopeEpoch += 1;
      pollTicks = 0;
      if (!roomId) {
        stopPolling();
        set({
          selectedRoomId: null,
          selectedRoom: null,
          messages: [],
          messageCursor: null,
          lastSend: null,
          pendingSend: null,
          sending: false,
          groupChatOpen: false,
          error: null,
          syncError: null,
        });
        return;
      }
      const room = get().rooms.find((item) => item.id === roomId) || null;
      const profile = get().profileId;
      const pending = pendingSendFor(get(), profile, roomId);
      const messages = room ? messagesFromRoom(room, pending, profile) : [];
      set({
        selectedRoomId: roomId,
        selectedRoom: room,
        messages,
        messageCursor: room ? lastMessageId(room.messages) : null,
        selectedBotId: null,
        selectedBot: null,
        roomCreateOpen: false,
        groupChatOpen: true,
        // Restore the originating room's accepted turn metadata, so notices
        // from a send that completed while another room was visible survive.
        lastSend: projectSendReceipt(get().sendReceipts, profile, roomId, room),
        pendingSend: pending,
        sending: Boolean(pending),
        error: null,
        syncError: null,
      });
      if (get().modalOpen) startPolling();
      if (!room) void get().loadRoom(roomId);
    },

    openCreateRoom: () => {
      loadSeq += 1;
      roomSeq += 1;
      scopeEpoch += 1;
      stopPolling();
      pollTicks = 0;
      set({
        roomCreateOpen: true,
        selectedRoomId: null,
        selectedRoom: null,
        messages: [],
        messageCursor: null,
        selectedBotId: null,
        selectedBot: null,
        lastSend: null,
        pendingSend: null,
        sending: false,
        groupChatOpen: false,
        error: null,
        syncError: null,
      });
    },

    cancelCreateRoom: () => set({ roomCreateOpen: false }),

    setRoomDraft: (text) => {
      const { profileId, selectedRoomId } = get();
      if (!selectedRoomId) return;
      set((state) => ({
        drafts: {
          ...state.drafts,
          [roomScopeKey(profileId, selectedRoomId)]: text,
        },
      }));
    },

    setGroupChatOpen: (open) => {
      if (open === get().groupChatOpen) {
        if (open && pollTimer === null && get().selectedRoomId && get().modalOpen) {
          startPolling();
        }
        return;
      }
      if (open) {
        set({ groupChatOpen: true });
        if (get().selectedRoomId && get().modalOpen) startPolling();
      } else {
        stopPolling();
        set({ groupChatOpen: false });
      }
    },

    setBotWorkspace: async (id, path) => {
      const updated = await updateBotRequest(id, { workspacePath: path });
      set((state) => ({
        bots: state.bots.map((bot) => bot.id === id ? updated : bot),
        ...(state.selectedBotId === id ? { selectedBot: updated } : {}),
      }));
      void get().load();
    },

    removeBot: async (id) => {
      if (id === DEFAULT_PROFILE_ID) throw new Error('内置 default Bot 无法删除。');
      await removeBotRequest(id, id);
      set((state) => {
        const bots = state.bots.map((bot) => bot.id === id
          ? { ...bot, archived: true, ready: false }
          : bot);
        if (state.selectedBotId !== id) return { bots };
        const selectedBot = bots.find((bot) => !bot.archived) ?? null;
        return { bots, selectedBot, selectedBotId: selectedBot?.id ?? null };
      });
      await get().load();
    },

    createBot: async (input) => {
      const profile = currentProfile();
      const id = input.id?.trim();
      if (id && !PROFILE_ID_PATTERN.test(id)) {
        set({
          error:
            'Bot ID 只能包含小写字母、数字、点、下划线或连字符，需以字母或数字开头，最长 64 位。',
        });
        return null;
      }
      if (id === DEFAULT_PROFILE_ID) {
        set({ error: '不能创建名为 default 的 Bot（内置 Profile）' });
        return null;
      }
      if (id && get().bots.some((bot) => bot.id === id)) {
        set({ error: `Bot '${id}' 已存在` });
        return null;
      }

      set({ actionKey: 'createBot', error: null });
      try {
        const bot = await createBotRequest({ ...input, id }, profile);
        if (currentProfile() !== profile) return bot;
        stopPolling();
        scopeEpoch += 1;
        pollTicks = 0;
        set((state) => ({
          bots: sortBots([...state.bots.filter((item) => item.id !== bot.id), bot]),
          selectedBotId: bot.id,
          selectedBot: bot,
          selectedRoomId: null,
          selectedRoom: null,
          messages: [],
          messageCursor: null,
          lastSend: null,
          pendingSend: null,
          sending: false,
          roomCreateOpen: false,
          groupChatOpen: false,
          actionKey: null,
          error: null,
        }));
        return bot;
      } catch (error) {
        if (currentProfile() === profile) {
          set({
            actionKey: null,
            error: `创建 Bot 失败：${errorMessage(error)}`,
          });
        } else {
          set({ actionKey: null });
        }
        return null;
      }
    },

    createRoom: async (input) => {
      const profile = currentProfile();
      const name = input.name.trim();
      const members = [...new Set(input.members.filter(Boolean))];
      if (!name) {
        set({ error: '群聊名称不能为空' });
        return null;
      }
      if (name.length > MAX_ROOM_NAME_CHARS) {
        set({ error: `群聊名称最多 ${MAX_ROOM_NAME_CHARS} 个字符` });
        return null;
      }
      if (members.length < ROOM_MIN_MEMBERS || members.length > ROOM_MAX_MEMBERS) {
        set({
          error: `群聊需要 ${ROOM_MIN_MEMBERS}–${ROOM_MAX_MEMBERS} 名 Bot 成员`,
        });
        return null;
      }

      set({ actionKey: 'createRoom', error: null });
      try {
        const room = await createRoomRequest(profile, { ...input, name, members });
        if (currentProfile() !== profile) return room;
        stopPolling();
        loadSeq += 1;
        scopeEpoch += 1;
        pollTicks = 0;
        set((state) => ({
          rooms: upsertRoom(state.rooms, room),
          selectedRoomId: room.id,
          selectedRoom: room,
          messages: room.messages,
          messageCursor: lastMessageId(room.messages),
          selectedBotId: null,
          selectedBot: null,
          roomCreateOpen: false,
          groupChatOpen: true,
          lastSend: null,
          pendingSend: null,
          sending: false,
          actionKey: null,
          error: null,
          syncError: null,
        }));
        if (get().modalOpen) startPolling();
        return room;
      } catch (error) {
        if (currentProfile() === profile) {
          set({
            actionKey: null,
            error: `创建群聊失败：${errorMessage(error)}`,
          });
        } else {
          set({ actionKey: null });
        }
        return null;
      }
    },

    updateRoom: async (roomId, input) => {
      const profile = currentProfile();
      set({ actionKey: `updateRoom:${roomId}`, error: null });
      try {
        const room = await updateRoomRequest(profile, roomId, input);
        if (currentProfile() === profile) {
          set((state) => ({
            rooms: upsertRoom(state.rooms, room),
            ...(state.selectedRoomId === room.id ? { selectedRoom: room } : {}),
            actionKey: null,
          }));
        }
        return true;
      } catch (error) {
        if (currentProfile() === profile) set({ actionKey: null, error: errorMessage(error) });
        return false;
      }
    },

    dissolveRoom: async (roomId) => {
      const profile = currentProfile();
      set({ actionKey: `dissolveRoom:${roomId}`, error: null });
      try {
        const room = await dissolveRoomRequest(profile, roomId);
        if (currentProfile() === profile) {
          const scope = roomScopeKey(profile, roomId);
          set((state) => ({
            rooms: upsertRoom(state.rooms, room),
            ...(state.selectedRoomId === room.id
              ? {
                  selectedRoom: room,
                  messages: room.messages,
                  messageCursor: lastMessageId(room.messages),
                  pendingSend: null,
                  sending: false,
                }
              : {}),
            pendingSends: Object.fromEntries(
              Object.entries(state.pendingSends).filter(([key]) => key !== scope)
            ),
            sendFailures: Object.fromEntries(
              Object.entries(state.sendFailures).filter(([key]) => key !== scope)
            ),
            sendReceipts: Object.fromEntries(
              Object.entries(state.sendReceipts).filter(([key]) => key !== scope)
            ),
            actionKey: null,
          }));
        }
        return true;
      } catch (error) {
        if (currentProfile() === profile) set({ actionKey: null, error: errorMessage(error) });
        return false;
      }
    },

    loadRoom: async (roomId) => {
      const profile = currentProfile();
      const seq = ++roomSeq;
      const epoch = scopeEpoch;
      try {
        const room = await getRoomRequest(profile, roomId);
        if (
          seq !== roomSeq ||
          epoch !== scopeEpoch ||
          currentProfile() !== profile ||
          get().selectedRoomId !== roomId
        ) {
          return;
        }
        set((state) => {
          const pending = pendingSendFor(state, profile, roomId);
          // A load can be slower than a send or poll. Merge instead of
          // replacing so an older snapshot never rewinds the transcript.
          const canonicalMessages = mergeRoomMessages(state.messages, room.messages, null);
          const messages = appendPending(canonicalMessages, pending);
          const canonicalRoom = { ...room, messages: canonicalMessages };
          return {
            selectedRoom: canonicalRoom,
            messages,
            messageCursor: lastMessageId(messages),
            rooms: upsertRoom(state.rooms, canonicalRoom),
            // A room selected before its snapshot was cached cannot be
            // projected in selectRoom; do it once the room is known. Never
            // clobber a result a send already surfaced for this selection.
            ...(state.lastSend === null
              ? {
                  lastSend: projectSendReceipt(
                    state.sendReceipts,
                    profile,
                    roomId,
                    canonicalRoom
                  ),
                }
              : {}),
            syncError: null,
          };
        });
      } catch (error) {
        if (
          seq !== roomSeq ||
          epoch !== scopeEpoch ||
          currentProfile() !== profile ||
          get().selectedRoomId !== roomId
        ) {
          return;
        }
        if (isRoomMissing(error)) {
          const scope = roomScopeKey(profile, roomId);
          set((state) => ({
            rooms: state.rooms.filter((room) => room.id !== roomId),
            selectedRoomId: null,
            selectedRoom: null,
            messages: [],
            messageCursor: null,
            lastSend: null,
            pendingSend: null,
            sending: false,
            groupChatOpen: false,
            pendingSends: Object.fromEntries(
              Object.entries(state.pendingSends).filter(([key]) => key !== scope)
            ),
            sendFailures: Object.fromEntries(
              Object.entries(state.sendFailures).filter(([key]) => key !== scope)
            ),
            sendReceipts: Object.fromEntries(
              Object.entries(state.sendReceipts).filter(([key]) => key !== scope)
            ),
            error: `群聊 '${roomId}' 不存在或已被删除`,
          }));
          return;
        }
        set({ syncError: `加载群聊失败：${errorMessage(error)}` });
      }
    },

    pollRoom: async () => {
      const state = get();
      const epoch = scopeEpoch;
      if (
        !state.modalOpen ||
        !state.groupChatOpen ||
        !state.selectedRoomId ||
        state.roomCreateOpen ||
        pollLeaseEpoch === epoch
      ) {
        return;
      }
      if (typeof document !== 'undefined' && document.hidden) return;
      const profile = currentProfile();
      if (state.profileId !== profile) {
        get().handleProfileChange(profile);
        return;
      }
      const roomId = state.selectedRoomId;
      const cursor = state.messageCursor;
      const pendingAtStart = pendingSendFor(state, profile, roomId);
      // A response is valid only for the exact Profile + room + selection
      // generation that launched it. Late responses are dropped, not applied
      // to whatever is visible now.
      const stillCurrent = () => {
        if (epoch !== scopeEpoch) return false;
        const latest = useBotsStore.getState();
        return (
          currentProfile() === profile &&
          latest.groupChatOpen &&
          latest.selectedRoomId === roomId
        );
      };
      pollLeaseEpoch = epoch;
      pollTicks += 1;
      try {
        if (
          !cursor ||
          pendingAtStart ||
          state.selectedRoom?.discussion ||
          pollTicks % 5 === 0
        ) {
          // No cursor or periodic metadata sync: read the room snapshot so the
          // round counter and member list stay authoritative.
          const room = await getRoomRequest(profile, roomId);
          if (!stillCurrent()) return;
          set((current) => {
            if (current.selectedRoomId !== roomId || current.profileId !== profile) {
              return {};
            }
            const pending = pendingSendFor(current, profile, roomId);
            // Merge, never replace: an older snapshot must not rewind a
            // transcript that a send or poll already advanced.
            const canonicalMessages = mergeRoomMessages(current.messages, room.messages, null);
            const messages = appendPending(canonicalMessages, pending);
            const canonicalRoom = { ...room, messages: canonicalMessages };
            return {
              selectedRoom: canonicalRoom,
              messages,
              messageCursor: lastMessageId(messages),
              rooms: upsertRoom(current.rooms, canonicalRoom),
              syncError: null,
            };
          });
          return;
        }

        const incoming = await listMessagesRequest(profile, roomId, cursor);
        if (!stillCurrent()) return;
        if (incoming.length === 0) {
          set({ syncError: null });
          return;
        }
        set((current) => {
          if (current.selectedRoomId !== roomId || current.profileId !== profile) {
            return {};
          }
          const pending = pendingSendFor(current, profile, roomId);
          const canonicalMessages = mergeRoomMessages(current.messages, incoming, null);
          const merged = appendPending(canonicalMessages, pending);
          const incomingLast = incoming[incoming.length - 1];
          const selectedRoom = current.selectedRoom
            ? {
                ...current.selectedRoom,
                messages: canonicalMessages,
                updatedAt: incomingLast?.createdAt || current.selectedRoom.updatedAt,
              }
            : current.selectedRoom;
          const rooms = current.rooms.map((room) =>
            room.id === roomId
              ? {
                  ...room,
                  messages: canonicalMessages,
                  updatedAt: incomingLast?.createdAt || room.updatedAt,
                }
              : room
          );
          return {
            messages: merged,
            messageCursor: lastMessageId(merged) || current.messageCursor,
            selectedRoom,
            rooms: sortRooms(rooms),
            syncError: null,
          };
        });
      } catch (error) {
        if (!stillCurrent()) return;
        if (
          error instanceof BotApiError &&
          error.code === 'MESSAGE_NOT_FOUND'
        ) {
          // The cursor is stale (e.g. another window reset the room). Reload
          // the snapshot instead of discarding the room.
          void get().loadRoom(roomId);
          return;
        }
        if (isRoomMissing(error)) {
          const scope = roomScopeKey(profile, roomId);
          stopPolling();
          set((current) => ({
            rooms: current.rooms.filter((room) => room.id !== roomId),
            selectedRoomId: null,
            selectedRoom: null,
            messages: [],
            messageCursor: null,
            lastSend: null,
            pendingSend: null,
            sending: false,
            groupChatOpen: false,
            pendingSends: Object.fromEntries(
              Object.entries(current.pendingSends).filter(([key]) => key !== scope)
            ),
            sendFailures: Object.fromEntries(
              Object.entries(current.sendFailures).filter(([key]) => key !== scope)
            ),
            sendReceipts: Object.fromEntries(
              Object.entries(current.sendReceipts).filter(([key]) => key !== scope)
            ),
            error: `群聊 '${roomId}' 不存在或已被删除`,
          }));
          return;
        }
        set({ syncError: `同步群聊消息失败：${errorMessage(error)}` });
      } finally {
        // Never release a lease a newer scope has already taken.
        if (pollLeaseEpoch === epoch) pollLeaseEpoch = null;
      }
    },

    stopRoomDiscussion: async () => {
      const roomId = get().selectedRoomId;
      if (!roomId) return;
      const profile = currentProfile();
      const epoch = scopeEpoch;
      try {
        await stopRoomDiscussionRequest(profile, roomId);
        // Reflect the stopped turn only in the room that owns it; a late
        // response for a hidden room must not touch the visible room.
        if (epoch === scopeEpoch && currentProfile() === profile && get().selectedRoomId === roomId) {
          void get().loadRoom(roomId);
        }
      } catch (error) {
        if (epoch === scopeEpoch && currentProfile() === profile && get().selectedRoomId === roomId) {
          set({ syncError: `无法停止讨论：${errorMessage(error)}` });
        }
      }
    },

    sendRoomMessage: async (text) => {
      const state = get();
      const roomId = state.selectedRoomId;
      const profile = currentProfile();
      const trimmed = text.trim();
      if (!roomId) return false;
      if (state.profileId !== profile) {
        set({ error: 'Profile 已切换，请重新选择群聊' });
        return false;
      }
      if (!trimmed) return false;

      const scope = roomScopeKey(profile, roomId);
      const sendProfileEpoch = profileEpoch;
      // A rejected or not-yet-sent message can safely restore the scoped draft.
      // It never leaves a "delivered" event id behind, so retrying may reuse it.
      const rejectBeforeSend = (message: string): false => {
        const eventId = makeEventId();
        set((current) => ({
          sendFailures: {
            ...current.sendFailures,
            [scope]: {
              eventId,
              text: trimmed,
              message: `发送消息失败：${message}`,
              createdAt: new Date().toISOString(),
            },
          },
          drafts: current.drafts[scope]
            ? current.drafts
            : { ...current.drafts, [scope]: trimmed },
        }));
        return false;
      };

      if (state.pendingSends[scope]) return false;
      if (trimmed.length > MAX_MESSAGE_CHARS) {
        return rejectBeforeSend(`消息超过 ${MAX_MESSAGE_CHARS} 字符上限`);
      }
      if (state.messages.length >= MAX_MESSAGES_PER_ROOM) {
        return rejectBeforeSend(`该群聊已达到 ${MAX_MESSAGES_PER_ROOM} 条消息上限`);
      }

      // If this text failed with unknown delivery, retry must reuse the same
      // eventId. The server dedupes it, so a message that did arrive is never
      // duplicated. A different text is a genuinely new message.
      const previousFailure = state.sendFailures[scope];
      const retrying = Boolean(previousFailure && previousFailure.text === trimmed);
      const eventId = retrying ? previousFailure!.eventId : makeEventId();
      const optimisticId = `${OPTIMISTIC_MESSAGE_PREFIX}${eventId}`;
      const createdAt = new Date().toISOString();
      const pending: PendingSend = {
        eventId,
        text: trimmed,
        optimisticId,
        createdAt,
        profileId: profile,
        roomId,
      };
      const optimistic: BotRoomMessage = {
        id: optimisticId,
        author: 'user',
        role: 'user',
        text: trimmed,
        createdAt,
      };

      // A completion belongs to the exact attempt that started this request.
      // Profile/epoch checks alone are not enough: a selection reset or a
      // returned-to Profile can install a newer attempt under the same scope,
      // and retries deliberately reuse eventIds. Only the PendingSend object
      // identity distinguishes the attempt the server is answering.
      const isCurrentAttempt = () =>
        get().pendingSends[scope] === pending &&
        currentProfile() === profile &&
        profileEpoch === sendProfileEpoch;

      set((current) => {
        const sendFailures = { ...current.sendFailures };
        const sendReceipts = { ...current.sendReceipts };
        // A new attempt supersedes the previous scoped notice; the eventId was
        // already captured above when this is a retry.
        delete sendFailures[scope];
        delete sendReceipts[scope];
        return {
          pendingSends: { ...current.pendingSends, [scope]: pending },
          pendingSend: pending,
          sending: true,
          lastSend: null,
          error: null,
          syncError: null,
          sendFailures,
          sendReceipts,
          messages: [...current.messages.filter((message) => message.id !== optimisticId), optimistic],
        };
      });

      try {
        const result = await sendMessageRequest(profile, roomId, {
          text: trimmed,
          eventId,
        });
        if (!isCurrentAttempt()) return true;
        set((current) => {
          const pendingSends = { ...current.pendingSends };
          delete pendingSends[scope];
          const selected = current.profileId === profile && current.selectedRoomId === roomId;
          // Retain the accepted turn's notices for this Profile + room even
          // when another room is visible; the visible transcript itself is not
          // copied, only projected when the room is selected again.
          const sendReceipts = rememberSendReceipt(current.sendReceipts, scope, result);
          if (!selected) {
            return {
              pendingSends,
              sendReceipts,
              sending: sendingFor(pendingSends, current.profileId, current.selectedRoomId),
              rooms: upsertRoom(current.rooms, result.room),
            };
          }
          // Keep anything a faster poll already merged; the send result fills
          // the canonical gap without rewinding the visible transcript.
          const messages = mergeRoomMessages(current.messages, result.room.messages, null);
          const mergedRoom = { ...result.room, messages };
          return {
            pendingSends,
            pendingSend: null,
            sending: false,
            rooms: upsertRoom(current.rooms, mergedRoom),
            selectedRoom: mergedRoom,
            messages,
            messageCursor: lastMessageId(messages),
            lastSend: result,
            sendReceipts,
            groupChatOpen: true,
            error: null,
            sendFailures: Object.fromEntries(
              Object.entries(current.sendFailures).filter(([key]) => key !== scope)
            ),
          };
        });
        return true;
      } catch (error) {
        if (!isCurrentAttempt()) return false;
        const message = sendFailureMessage(error);
        set((current) => {
          const pendingSends = { ...current.pendingSends };
          delete pendingSends[scope];
          const selected = current.profileId === profile && current.selectedRoomId === roomId;
          const failure: SendFailure = {
            eventId,
            text: trimmed,
            message,
            createdAt: new Date().toISOString(),
          };
          // Never overwrite a newer draft, in this room or another one.
          const drafts = current.drafts[scope]
            ? current.drafts
            : { ...current.drafts, [scope]: trimmed };
          // A poll may have cached the optimistic copy into the room snapshot
          // while the send was in flight. Drop it from the canonical owner in
          // both the selected and hidden-scope branches.
          const cleanMessages = (messages: BotRoomMessage[]) =>
            messages.filter((item) => item.id !== optimisticId);
          const rooms = current.rooms.map((room) =>
            room.id === roomId
              ? { ...room, messages: cleanMessages(room.messages) }
              : room
          );
          if (!selected) {
            return {
              pendingSends,
              rooms,
              sendFailures: { ...current.sendFailures, [scope]: failure },
              drafts,
            };
          }
          return {
            pendingSends,
            pendingSend: null,
            sending: false,
            rooms,
            selectedRoom: current.selectedRoom
              ? { ...current.selectedRoom, messages: cleanMessages(current.selectedRoom.messages) }
              : current.selectedRoom,
            messages: cleanMessages(current.messages),
            sendFailures: { ...current.sendFailures, [scope]: failure },
            drafts,
          };
        });
        return false;
      }
    },
  };
});

// Profile identity is room ownership. Clear the previous bot/room view
// synchronously so old rooms can never flash on the new profile.
if (typeof window !== 'undefined') {
  useProfileStore.subscribe((state, previous) => {
    if (state.currentProfileId === previous.currentProfileId) return;
    useBotsStore
      .getState()
      .handleProfileChange(state.currentProfileId || DEFAULT_PROFILE_ID);
  });
}

