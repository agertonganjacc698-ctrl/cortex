import { coreFetch } from './coreAuth';
// Cortex Bot Mode API client.
//
// The Bot directory is shared across Profiles. Each room belongs to the
// Profile selected when it was created.

const BRIDGE_BASE = 'http://127.0.0.1:8765';

/** Must match server/bots.mjs BOT_CHAT_TITLE. */
export const BOT_CHAT_TITLE = 'Bot Chat';

/**
 * Deterministic canonical Bot Chat session id. Must match the `sessionId`
 * produced by server/bots.mjs `canonicalChat(botId)`: `bot-<botId>`.
 */
export function canonicalBotChatId(botId: string): string {
  return `bot-${botId}`;
}

/**
 * True only when `sessionId` is exactly the canonical Bot Chat of `profileId`.
 * Mutable presentation state (title, project, pin, archive) is never consulted,
 * so an ordinary user chat titled "Bot Chat" is not misidentified.
 */
export function isCanonicalBotChatSession(
  sessionId: string | null | undefined,
  profileId: string | null | undefined
): boolean {
  if (typeof sessionId !== 'string' || typeof profileId !== 'string') return false;
  if (!sessionId || !profileId) return false;
  return sessionId === canonicalBotChatId(profileId);
}

/**
 * Every session id the Core treats as a private Bot transcript for `profileId`.
 * Mirrors server/cortex-core.mjs `botSessionIds()`: the canonical Bot Chat of
 * the Profile itself (legacy mirror) plus the canonical chat of every Bot whose
 * storage Profile is this one. Mutable presentation fields never participate.
 */
export function botSessionIdsForProfile(
  profileId: string | null | undefined,
  bots: Array<Pick<Bot, 'id' | 'storageProfileId'>> | null | undefined
): Set<string> {
  const ids = new Set<string>();
  if (typeof profileId !== 'string' || !profileId) return ids;
  ids.add(canonicalBotChatId(profileId));
  for (const bot of bots || []) {
    if (!bot || typeof bot.id !== 'string' || !bot.id) continue;
    if (bot.storageProfileId !== profileId) continue;
    ids.add(canonicalBotChatId(bot.id));
  }
  return ids;
}

export interface ProjectChatRemovalPlan {
  /** Project-linked Work chats to delete, including archived ones. */
  deleteIds: string[];
  /** Bot-owned transcript ids that matched the project but must be preserved. */
  preservedBotIds: string[];
}

/**
 * Decide which conversations a project removal may delete.
 *
 * Contract:
 * - only an exact `session.projectId === projectId` match counts; a missing or
 *   unknown projectId is Work/orphan data and is never touched;
 * - active and archived Work chats both count;
 * - Bot-owned session ids are always preserved, even if a stale projectId was
 *   written onto them; the reserved `bot-*` namespace is preserved even when
 *   the Bots store has not loaded yet;
 * - the default/Work project is not removable, so it always plans no deletes.
 *
 * This is pure: the caller disposes runtime, tombstones ids through chat
 * persistence, and then removes only the local Cortex project registration.
 */
export function planProjectChatRemoval(input: {
  projectId: string | null | undefined;
  sessions: Array<{ id?: string; projectId?: string; isArchived?: boolean }>;
  botSessionIds?: Iterable<string> | null;
}): ProjectChatRemovalPlan {
  const projectId = typeof input?.projectId === 'string' ? input.projectId : '';
  if (!projectId || projectId === 'default') {
    return { deleteIds: [], preservedBotIds: [] };
  }
  const botSessionIds = new Set<string>();
  for (const id of input.botSessionIds || []) {
    if (typeof id === 'string' && id) botSessionIds.add(id);
  }
  const deleteIds: string[] = [];
  const preservedBotIds: string[] = [];
  for (const session of input.sessions || []) {
    if (!session || typeof session.id !== 'string' || !session.id) continue;
    if (session.projectId !== projectId) continue;
    // `bot-*` is the Core-reserved Bot transcript namespace. Even when the Bots
    // store has not loaded in this window, never delete a possible Bot chat
    // through a project removal.
    if (botSessionIds.has(session.id) || session.id.startsWith('bot-')) {
      preservedBotIds.push(session.id);
    } else {
      deleteIds.push(session.id);
    }
  }
  return { deleteIds, preservedBotIds };
}

// Caps mirrored from server/bot-rooms.mjs so the UI can explain limits without
// a second source of truth. The server is still the enforcement point.
export const ROOM_MIN_MEMBERS = 2;
export const ROOM_MAX_MEMBERS = 6;
export const DEFAULT_ROUND_LIMIT = 6;
export const MAX_ROUNDS = 20;
export const MAX_MESSAGES_PER_ROUND = 10;
export const MAX_MESSAGES_PER_ROOM = 5000;
export const MAX_MESSAGE_CHARS = 8000;
export const MAX_ROOM_NAME_CHARS = 80;

/** Client-side optimistic messages use this prefix; never a server id. */
export const OPTIMISTIC_MESSAGE_PREFIX = 'local-';

export type BotRoomRole = 'user' | 'bot' | 'system';
export type BotSource = { kind: 'profile'; profileId: string } | { kind: 'external'; agentId: string };

export interface Bot {
  id: string;
  title: string;
  description: string;
  model: string | null;
  isDefault: boolean;
  avatar?: string;
  source: BotSource;
  storageProfileId: string;
  rolePrompt: string;
  archived: boolean;
  ready: boolean;
  workspacePath?: string;
  taskOnly?: boolean;
}

export interface BotChatRef {
  sessionId: string;
  title: string;
  botId: string;
}

export interface CreateBotInput {
  id?: string;
  /** Roster title. Mapped to the server's `title` presentation field. */
  name?: string;
  title?: string;
  description?: string;
  model?: string;
  source: BotSource;
  rolePrompt?: string;
}

export interface UpdateBotInput {
  title?: string;
  description?: string;
  avatar?: string;
  rolePrompt?: string;
  archived?: boolean;
  workspacePath?: string | null;
}

export interface BotRoomMessage {
  id: string;
  author: string;
  role: BotRoomRole;
  text: string;
  createdAt: string;
}

export interface BotRoom {
  id: string;
  name: string;
  members: string[];
  messages: BotRoomMessage[];
  round: number;
  leaderId: string | null;
  workspacePath: string | null;
  roundLimit: number;
  discussion?: { speakerId: string | null; round: number };
  dissolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type RoomSettings = Pick<BotRoom, 'name' | 'members' | 'leaderId' | 'workspacePath' | 'roundLimit'>;

export function roomMemberNames(room: Pick<BotRoom, 'members'>, bots: Bot[]): Map<string, string> {
  const used = new Set(['user', 'all', 'everyone']);
  return new Map(room.members.map((id) => {
    const title = bots.find((bot) => bot.id === id)?.title.replace(/[「」]/g, '').trim() || 'Bot';
    let label = title;
    for (let number = 2; used.has(label.toLowerCase()); number += 1) label = `${title} (${number})`;
    used.add(label.toLowerCase());
    return [id, label];
  }));
}

export function displayRoomText(text: string, names: Map<string, string>): string {
  for (const [id, name] of names) {
    if (/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id)) text = text.split(id).join(name);
  }
  return text;
}

export interface BotRoundPlan {
  responders: string[];
  rounds: number;
  mentions: string[];
  escalateToUser: boolean;
  notes: string[];
  maxMessagesPerRound: number;
}

export interface SendRoomResult {
  profile: string;
  room: BotRoom;
  userMessage: BotRoomMessage | null;
  plan: BotRoundPlan | null;
  replies: BotRoomMessage[];
  /** True when a bot replied with `@user` (or the user sent `@user`). */
  escalated: boolean;
  errors: Array<{ bot: string; error: string }>;
}

export class BotApiError extends Error {
  code: string;
  status: number;

  constructor(message: string, options: { code?: string; status?: number } = {}) {
    super(message);
    this.name = 'BotApiError';
    this.code = options.code || 'BOT_ERROR';
    this.status = options.status || 0;
  }
}

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function normalizeModel(value: unknown): string | null {
  if (typeof value === 'string') {
    const text = value.trim();
    return text || null;
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    for (const key of ['modelId', 'id', 'name']) {
      const candidate = record[key];
      if (typeof candidate === 'string' && candidate.trim()) {
        return candidate.trim();
      }
    }
  }
  return null;
}

export function normalizeBot(raw: any): Bot | null {
  const id = asString(raw?.id).trim();
  if (!id) return null;
  const bot: Bot = {
    id,
    title: asString(raw?.title).trim() || id,
    description: asString(raw?.description),
    model: normalizeModel(raw?.model),
    isDefault: Boolean(raw?.isDefault),
    source: raw?.source?.kind === 'external'
      ? { kind: 'external', agentId: asString(raw.source.agentId) }
      : { kind: 'profile', profileId: asString(raw?.source?.profileId) || id },
    storageProfileId: asString(raw?.storageProfileId) || id,
    rolePrompt: asString(raw?.rolePrompt),
    archived: Boolean(raw?.archived),
    ready: raw?.ready !== false,
    workspacePath: asString(raw?.workspacePath) || undefined,
    taskOnly: raw?.taskOnly === true,
  };
  if (typeof raw?.avatar === 'string' && raw.avatar) bot.avatar = raw.avatar;
  return bot;
}

function normalizeRole(value: unknown): BotRoomRole | null {
  return value === 'user' || value === 'bot' || value === 'system' ? value : null;
}

export function normalizeRoomMessage(raw: any): BotRoomMessage | null {
  const id = asString(raw?.id).trim();
  const role = normalizeRole(raw?.role);
  const text = asString(raw?.text);
  if (!id || !role || !text) return null;
  return {
    id,
    author: asString(raw?.author).trim() || (role === 'user' ? 'user' : role),
    role,
    text,
    createdAt: asString(raw?.createdAt),
  };
}

export function normalizeBotRoom(raw: any): BotRoom | null {
  const id = asString(raw?.id).trim();
  const name = asString(raw?.name).trim();
  if (!id || !name) return null;
  const members = asStringArray(raw?.members);
  const messages = Array.isArray(raw?.messages)
    ? raw.messages
        .map(normalizeRoomMessage)
        .filter((message: BotRoomMessage | null): message is BotRoomMessage => Boolean(message))
    : [];
  const rawRound = Number(raw?.round);
  const round = Number.isFinite(rawRound)
    ? Math.min(MAX_ROUNDS, Math.max(0, Math.trunc(rawRound)))
    : 0;
  return {
    id,
    name,
    members,
    messages,
    round,
    leaderId: asString(raw?.leaderId) || null,
    workspacePath: asString(raw?.workspacePath) || null,
    roundLimit: Number.isInteger(raw?.roundLimit) ? raw.roundLimit : DEFAULT_ROUND_LIMIT,
    ...(raw?.discussion && Number.isInteger(raw.discussion.round) ? {
      discussion: { speakerId: asString(raw.discussion.speakerId) || null, round: raw.discussion.round },
    } : {}),
    dissolvedAt: asString(raw?.dissolvedAt) || null,
    createdAt: asString(raw?.createdAt),
    updatedAt: asString(raw?.updatedAt),
  };
}

export function normalizeRoundPlan(raw: any): BotRoundPlan {
  const rounds = Number(raw?.rounds);
  const perRound = Number(raw?.maxMessagesPerRound);
  return {
    responders: asStringArray(raw?.responders),
    rounds: Number.isFinite(rounds)
      ? Math.min(MAX_ROUNDS, Math.max(0, Math.trunc(rounds)))
      : 0,
    mentions: asStringArray(raw?.mentions),
    escalateToUser: Boolean(raw?.escalateToUser),
    notes: asStringArray(raw?.notes),
    maxMessagesPerRound: Number.isFinite(perRound)
      ? Math.max(0, Math.trunc(perRound))
      : MAX_MESSAGES_PER_ROUND,
  };
}

function normalizeSendResult(raw: any): SendRoomResult {
  const room = normalizeBotRoom(raw?.room);
  if (!room) {
    throw new BotApiError('服务器未返回群聊房间状态');
  }
  const userMessage = raw?.userMessage ? normalizeRoomMessage(raw.userMessage) : null;
  const replies = Array.isArray(raw?.replies)
    ? raw.replies
        .map(normalizeRoomMessage)
        .filter((message: BotRoomMessage | null): message is BotRoomMessage => Boolean(message))
    : [];
  const errors = Array.isArray(raw?.errors)
    ? raw.errors
        .filter((item: any) => item && typeof item === 'object')
        .map((item: any) => ({
          bot: asString(item.bot),
          error: asString(item.error) || '未知错误',
        }))
        .filter((item: { bot: string; error: string }) => Boolean(item.bot))
    : [];
  return {
    profile: asString(raw?.profile),
    room,
    userMessage,
    plan: raw?.plan && typeof raw.plan === 'object' ? normalizeRoundPlan(raw.plan) : null,
    replies,
    escalated: Boolean(raw?.escalated),
    errors,
  };
}

// ---------------------------------------------------------------------------
// Mention parsing (mirrors server/bot-rooms.mjs parseMentions)
// ---------------------------------------------------------------------------

const MENTION_RE = /(^|[^\p{L}\p{N}_@])@([a-z0-9][a-z0-9._-]{0,63})/giu;

export interface ParsedMentions {
  mentions: string[];
  broadcast: boolean;
  escalateToUser: boolean;
  notes: string[];
}

/**
 * Parse `@mentions` against a room's member list exactly like the server:
 * `@user` escalates, `@all`/`@everyone` broadcast, unknown ids are ignored.
 */
export function parseMentions(text: string, members: string[]): ParsedMentions {
  const value = typeof text === 'string' ? text : '';
  const byLower = new Map<string, string>();
  for (const member of members) byLower.set(member.toLowerCase(), member);

  const mentions: string[] = [];
  const notes: string[] = [];
  const unknown = new Set<string>();
  let broadcast = false;
  let escalateToUser = false;

  for (const match of value.matchAll(MENTION_RE)) {
    const token = (match[2] || '').toLowerCase();
    if (token === 'user') {
      escalateToUser = true;
      continue;
    }
    if (token === 'all' || token === 'everyone') {
      broadcast = true;
      continue;
    }
    const member = byLower.get(token);
    if (member) {
      if (!mentions.includes(member)) mentions.push(member);
      continue;
    }
    if (!unknown.has(token)) {
      unknown.add(token);
      notes.push(`Unknown mention @${token} ignored (not a room member).`);
    }
  }

  return { mentions, broadcast, escalateToUser, notes };
}

/**
 * A room "needs you" when the latest user message or a bot reply after it
 * contains `@user`. Derived from the persisted transcript (not invented): after
 * reload, the same badge the server's round loop produced is still visible.
 */
export function roomNeedsUser(room: Pick<BotRoom, 'members' | 'messages'>): boolean {
  const messages = Array.isArray(room?.messages) ? room.messages : [];
  let lastUserIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'user') {
      lastUserIndex = index;
      break;
    }
  }
  if (lastUserIndex < 0) return false;
  const userMessage = messages[lastUserIndex];
  if (parseMentions(userMessage.text, room.members).escalateToUser) return true;
  for (let index = lastUserIndex + 1; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role !== 'bot') continue;
    if (parseMentions(message.text, room.members).escalateToUser) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

async function readJson(response: Response): Promise<any> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await coreFetch(`${BRIDGE_BASE}${path.replace(/^\/api\//, '/api/bot-manager/')}`, {
      cache: 'no-store',
      ...(init || {}),
    });
  } catch (error: any) {
    throw new BotApiError(
      `无法连接 Cortex Core：${error?.message || '网络错误'}`,
      { code: 'BRIDGE_UNAVAILABLE' }
    );
  }

  const data = await readJson(response);
  if (!response.ok || (data && typeof data === 'object' && data.error)) {
    throw new BotApiError(
      data?.error && data.error !== 'not found' ? String(data.error)
        : response.status === 404 ? '当前 Cortex Core 不支持此操作，或该记录已不存在。'
        : `请求失败 (${response.status})`,
      {
        code: data?.code ? String(data.code) : 'BOT_ERROR',
        status: response.status,
      }
    );
  }
  return data as T;
}

function withQuery(
  path: string,
  params: Record<string, string | number | undefined | null>
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    search.set(key, String(value));
  }
  const query = search.toString();
  return query ? `${path}?${query}` : path;
}

function postJson<T>(
  path: string,
  profile: string | undefined,
  body: Record<string, unknown>
): Promise<T> {
  return request<T>(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(profile ? { ...body, profile } : body),
  });
}

function botPath(id: string): string {
  return `/api/bots/${encodeURIComponent(id)}`;
}

function roomPath(id: string, action = ''): string {
  const base = `/api/bot-rooms/${encodeURIComponent(id)}`;
  return action ? `${base}/${action}` : base;
}

// ---------------------------------------------------------------------------
// Bot directory
// ---------------------------------------------------------------------------

export async function listBots(profile?: string): Promise<Bot[]> {
  const data = await request<{ bots?: any[] }>(
    withQuery('/api/bots', { profile })
  );
  return Array.isArray(data?.bots)
    ? data.bots
        .map(normalizeBot)
        .filter((bot): bot is Bot => Boolean(bot))
    : [];
}

export async function createBot(
  input: CreateBotInput,
  profile?: string
): Promise<Bot> {
  const body: Record<string, unknown> = { id: input.id, source: input.source, rolePrompt: input.rolePrompt };
  const title = (input.title || input.name)?.trim();
  if (title) body.title = title;
  if (input.description && input.description.trim()) {
    body.description = input.description.trim();
  }
  if (input.model && input.model.trim()) body.model = input.model.trim();
  const data = await postJson<{ bot?: any }>('/api/bots', profile, body);
  const bot = normalizeBot(data?.bot);
  if (!bot) {
    throw new BotApiError('创建 Bot 失败：服务器未返回 Bot');
  }
  return bot;
}

export async function getBot(id: string, profile?: string): Promise<Bot> {
  const data = await request<{ bot?: any }>(
    withQuery(botPath(id), { profile })
  );
  const bot = normalizeBot(data?.bot);
  if (!bot) {
    throw new BotApiError(`Bot '${id}' 不存在`, { code: 'BOT_NOT_FOUND', status: 404 });
  }
  return bot;
}

export async function updateBot(
  id: string,
  input: UpdateBotInput,
  profile?: string
): Promise<Bot> {
  const body = { ...input };
  const data = await request<{ bot?: any }>(withQuery(botPath(id), { profile }), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(profile ? { ...body, profile } : body),
  });
  const patched = normalizeBot(data?.bot);
  if (patched) return patched;
  return getBot(id, profile);
}

export async function removeBot(
  id: string,
  confirm: string,
  profile?: string
): Promise<void> {
  await request(withQuery(botPath(id), { profile }), {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(profile ? { confirm, profile } : { confirm }),
  });
}

/** Deterministic canonical chat identity: `bot-<id>` / title `Bot Chat`. */
export async function canonicalChat(
  id: string,
  profile?: string
): Promise<BotChatRef> {
  const data = await request<{ chat?: any }>(
    withQuery(`${botPath(id)}/chat`, { profile })
  );
  const chat = data?.chat;
  const sessionId = asString(chat?.sessionId).trim();
  const botId = asString(chat?.botId).trim();
  if (!sessionId || !botId) {
    throw new BotApiError('服务器未返回 Bot Chat 会话标识');
  }
  return {
    sessionId,
    title: asString(chat?.title).trim() || BOT_CHAT_TITLE,
    botId,
  };
}

// ---------------------------------------------------------------------------
// Rooms
// ---------------------------------------------------------------------------

export async function listRooms(profile: string): Promise<BotRoom[]> {
  const data = await request<{ rooms?: any[] }>(
    withQuery('/api/bot-rooms', { profile })
  );
  return Array.isArray(data?.rooms)
    ? data.rooms
        .map(normalizeBotRoom)
        .filter((room: BotRoom | null): room is BotRoom => Boolean(room))
    : [];
}

export async function createRoom(
  profile: string,
  input: RoomSettings
): Promise<BotRoom> {
  const data = await postJson<{ room?: any }>('/api/bot-rooms', profile, input);
  const room = normalizeBotRoom(data?.room);
  if (!room) {
    throw new BotApiError('创建群聊失败：服务器未返回房间');
  }
  return room;
}

export async function updateRoom(profile: string, roomId: string, input: RoomSettings): Promise<BotRoom> {
  const data = await request<{ room?: any }>(withQuery(roomPath(roomId), { profile }), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  const room = normalizeBotRoom(data?.room);
  if (!room) throw new BotApiError('服务器未返回群设置。');
  return room;
}

export async function getRoom(profile: string, roomId: string): Promise<BotRoom> {
  const data = await request<{ room?: any }>(
    withQuery(roomPath(roomId), { profile })
  );
  const room = normalizeBotRoom(data?.room);
  if (!room) {
    throw new BotApiError(`群聊 '${roomId}' 不存在`, {
      code: 'ROOM_NOT_FOUND',
      status: 404,
    });
  }
  return room;
}

export async function dissolveRoom(profile: string, roomId: string): Promise<BotRoom> {
  const data = await postJson<{ room?: any }>(withQuery(roomPath(roomId, 'dissolve'), { profile }), profile, {});
  const room = normalizeBotRoom(data?.room);
  if (!room) throw new BotApiError('服务器未返回群状态。');
  return room;
}

export async function stopRoomDiscussion(profile: string, roomId: string): Promise<void> {
  await postJson(withQuery(roomPath(roomId, 'stop'), { profile }), profile, {});
}

/**
 * List messages after a cursor. The core route requires a non-empty `afterId`;
 * when no cursor exists yet it is more reliable to read the room snapshot
 * (`GET /api/bot-rooms/:id`), which already includes the transcript.
 */
export async function listMessages(
  profile: string,
  roomId: string,
  afterId?: string
): Promise<BotRoomMessage[]> {
  if (!afterId) {
    const room = await getRoom(profile, roomId);
    return room.messages;
  }
  const data = await request<{ messages?: any[] }>(
    withQuery(roomPath(roomId, 'messages'), { profile, afterId })
  );
  return Array.isArray(data?.messages)
    ? data.messages
        .map(normalizeRoomMessage)
        .filter((message: BotRoomMessage | null): message is BotRoomMessage => Boolean(message))
    : [];
}

export async function appendMessage(
  profile: string,
  roomId: string,
  input: {
    text: string;
    author?: string;
    role?: BotRoomRole;
    idempotencyKey?: string;
    eventId?: string;
  }
): Promise<BotRoomMessage> {
  const body: Record<string, unknown> = { text: input.text };
  if (input.author) body.author = input.author;
  if (input.role) body.role = input.role;
  if (input.idempotencyKey) body.idempotencyKey = input.idempotencyKey;
  if (input.eventId) body.eventId = input.eventId;
  const data = await postJson<{ message?: any }>(
    roomPath(roomId, 'messages'),
    profile,
    body
  );
  const message = normalizeRoomMessage(data?.message);
  if (!message) {
    throw new BotApiError('追加群聊消息失败：服务器未返回消息');
  }
  return message;
}

export async function recordRound(
  profile: string,
  roomId: string,
  input: { round?: number; expectedRound?: number; reset?: boolean }
): Promise<BotRoom> {
  const body: Record<string, unknown> = { ...input };
  const data = await postJson<{ room?: any }>(
    roomPath(roomId, 'rounds'),
    profile,
    body
  );
  const room = normalizeBotRoom(data?.room);
  if (!room) {
    throw new BotApiError('记录群聊轮次失败：服务器未返回房间');
  }
  return room;
}

export async function plan(
  profile: string,
  roomId: string,
  userMessage: string
): Promise<BotRoundPlan> {
  const data = await postJson<{ plan?: any }>(
    roomPath(roomId, 'plan'),
    profile,
    { userMessage }
  );
  if (!data?.plan || typeof data.plan !== 'object') {
    throw new BotApiError('获取群聊计划失败：服务器未返回 plan');
  }
  return normalizeRoundPlan(data.plan);
}

/**
 * Send a user message and let core execute bounded rounds synchronously.
 * This call can be long-running (up to 3 rounds x members x 60s). The UI polls
 * room messages concurrently so partial replies are visible.
 */
export async function sendMessage(
  profile: string,
  roomId: string,
  input: { text: string; eventId: string }
): Promise<SendRoomResult> {
  const data = await postJson<any>(roomPath(roomId, 'send'), profile, {
    text: input.text,
    eventId: input.eventId,
  });
  return normalizeSendResult(data);
}

// ---------------------------------------------------------------------------
// Display helpers
// ---------------------------------------------------------------------------

export function lastMessageId(messages: BotRoomMessage[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const id = messages[index]?.id;
    if (id && !id.startsWith(OPTIMISTIC_MESSAGE_PREFIX)) return id;
  }
  return null;
}

/** Roster avatar: initials only (v1 intentionally has no image avatars). */
export function botInitials(value: string): string {
  const text = String(value || '').trim();
  if (!text) return '?';
  const words = text.split(/[\s._-]+/).filter(Boolean);
  if (words.length >= 2) {
    return `${Array.from(words[0])[0] || ''}${Array.from(words[1])[0] || ''}`.toUpperCase();
  }
  return Array.from(text).slice(0, 2).join('').toUpperCase();
}

const AVATAR_TONES = [
  'from-blue-500 to-indigo-500',
  'from-emerald-500 to-teal-500',
  'from-amber-500 to-orange-500',
  'from-rose-500 to-pink-500',
  'from-violet-500 to-purple-500',
  'from-cyan-500 to-sky-500',
];

/** Stable color for a bot id so the roster does not shimmer between renders. */
export function botAvatarTone(id: string): string {
  let hash = 0;
  for (let index = 0; index < id.length; index += 1) {
    hash = (hash * 31 + id.charCodeAt(index)) >>> 0;
  }
  return AVATAR_TONES[hash % AVATAR_TONES.length];
}

export function formatBotTime(value: string | null | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
  });
}
