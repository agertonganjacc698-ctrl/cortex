/**
 * Cortex bot rooms — durable, profile-scoped group-chat log for Bot Mode.
 *
 * Behavior and caps are adapted from Hermes Agent's Bot Mode (MIT):
 * group-chat.ts / group-rounds.ts / canonical-group-send.ts. The implementation
 * is a clean Node/ESM rewrite for Cortex's local file store; no plugin SDK or
 * React code was copied. See docs/HERMES-REUSE-MAP.md section 8.
 *
 * Design:
 * - One JSON file per profile: `<stateDir>/bot-rooms.json`.
 * - The store never talks to models and never spawns anything. `planRound()` is
 *   a pure function over a room snapshot; the core orchestrator executes turns.
 * - Mutations run under a single-writer lock file (`<stateDir>/.bot-rooms.lock`)
 *   and publish with a same-directory temp file + fsync + rename. Readers never
 *   take the lock: atomic rename means they see a complete old or new file.
 * - Message ids are append-only. An optional idempotency key (or caller-supplied
 *   message id) makes retries safe: the same intent returns the existing message
 *   instead of appending a duplicate.
 * - Caps are hard limits, not truncation: an over-cap message/room/round raises
 *   a typed error and writes nothing. This prevents silent history loss.
 * - No cross-profile reads: the caller supplies a profile-scoped stateDir. An
 *   optional profileId is recorded in the file and checked on read, so reusing
 *   one stateDir for two profiles fails closed instead of leaking rooms.
 *
 * Room/round contract:
 * - 2–6 unique members; members must be valid bot/profile ids.
 * - At most 3 serial rounds per user send and 10 posted messages per round
 *   (`planRound` returns both the remaining rounds and the per-round budget).
 * - `@name` resolves only to members; unknown mentions are ignored with a note.
 * - No (resolved) mention => every member may respond. `@everyone`/`@all`
 *   broadcasts. `@user` escalates and stops automatic rounds.
 * - A room keeps one order log; each bot's own `Group: <name>` session is owned
 *   by core, not by this store.
 *
 * Everything here uses Node built-ins only.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

import { PROFILE_ID_RE } from './profiles.mjs';

export const BOT_ROOMS_FILE = 'bot-rooms.json';
export const BOT_ROOMS_LOCK_FILE = '.bot-rooms.lock';
export const BOT_ROOMS_SCHEMA_VERSION = 1;

export const ROOM_MIN_MEMBERS = 2;
export const ROOM_MAX_MEMBERS = 6;
export const DEFAULT_ROUND_LIMIT = 6;
export const MAX_ROUNDS = 20;
export const MAX_MESSAGES_PER_ROUND = 10;
export const MAX_MESSAGES_PER_ROOM = 5000;
export const MAX_MESSAGE_CHARS = 8000;
export const MAX_ROOM_NAME_CHARS = 80;
export const MAX_IDEMPOTENCY_KEY_CHARS = 128;
export const MAX_MESSAGE_ID_CHARS = 128;

export const ROOM_ROLES = Object.freeze(['user', 'bot', 'system']);

export const BOT_ROOM_ERROR_CODES = Object.freeze({
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  INVALID_ROOM_ID: 'INVALID_ROOM_ID',
  ROOM_NOT_FOUND: 'ROOM_NOT_FOUND',
  INVALID_ROOM_NAME: 'INVALID_ROOM_NAME',
  INVALID_MEMBERS: 'INVALID_MEMBERS',
  ROOM_MEMBER_LIMIT: 'ROOM_MEMBER_LIMIT',
  INVALID_MEMBER: 'INVALID_MEMBER',
  DUPLICATE_MEMBER: 'DUPLICATE_MEMBER',
  UNKNOWN_MEMBER: 'UNKNOWN_MEMBER',
  INVALID_ROLE: 'INVALID_ROLE',
  INVALID_AUTHOR: 'INVALID_AUTHOR',
  AUTHOR_NOT_MEMBER: 'AUTHOR_NOT_MEMBER',
  INVALID_MESSAGE: 'INVALID_MESSAGE',
  MESSAGE_TOO_LONG: 'MESSAGE_TOO_LONG',
  MESSAGE_CONTAINS_SECRET: 'MESSAGE_CONTAINS_SECRET',
  ROOM_MESSAGE_LIMIT: 'ROOM_MESSAGE_LIMIT',
  MESSAGE_NOT_FOUND: 'MESSAGE_NOT_FOUND',
  MESSAGE_ID_CONFLICT: 'MESSAGE_ID_CONFLICT',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  INVALID_ROUND: 'INVALID_ROUND',
  ROUND_CONFLICT: 'ROUND_CONFLICT',
  ROOM_DISSOLVED: 'ROOM_DISSOLVED',
  STORE_CORRUPT: 'BOT_ROOM_STORE_CORRUPT',
  STORE_IO: 'BOT_ROOM_STORE_IO',
  STORE_LOCKED: 'BOT_ROOM_STORE_LOCKED',
  STORE_WRITE_FAILED: 'BOT_ROOM_STORE_WRITE_FAILED',
});

const {
  INVALID_ARGUMENT,
  INVALID_ROOM_ID,
  ROOM_NOT_FOUND,
  INVALID_ROOM_NAME,
  INVALID_MEMBERS,
  ROOM_MEMBER_LIMIT,
  INVALID_MEMBER,
  DUPLICATE_MEMBER,
  UNKNOWN_MEMBER,
  INVALID_ROLE,
  INVALID_AUTHOR,
  AUTHOR_NOT_MEMBER,
  INVALID_MESSAGE,
  MESSAGE_TOO_LONG,
  MESSAGE_CONTAINS_SECRET,
  ROOM_MESSAGE_LIMIT,
  MESSAGE_NOT_FOUND,
  MESSAGE_ID_CONFLICT,
  IDEMPOTENCY_CONFLICT,
  INVALID_ROUND,
  ROUND_CONFLICT,
  STORE_CORRUPT,
  STORE_IO,
  STORE_LOCKED,
  STORE_WRITE_FAILED,
} = BOT_ROOM_ERROR_CODES;

/** Typed, diagnosable bot-room error. */
export class BotRoomError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{roomId?:string, messageId?:string, path?:string, cause?:Error}} [details]
   */
  constructor(code, message, details = {}) {
    super(message, details.cause ? { cause: details.cause } : undefined);
    this.name = 'BotRoomError';
    this.code = code;
    if (details.roomId !== undefined) this.roomId = details.roomId;
    if (details.messageId !== undefined) this.messageId = details.messageId;
    if (details.path !== undefined) this.path = details.path;
  }
}

// ---------------------------------------------------------------------------
// Constants / validation
// ---------------------------------------------------------------------------

const INVISIBLE_UNICODE_RE =
  /[­؜᠎​-‏‪-‮⁠-⁤⁦-⁩﻿]|[\u{E0000}-\u{E007F}]/u;

// High-confidence secret shapes. Adapted from Cortex MemoryStore's scanner
// (which in turn follows Hermes memory scanning, MIT). Matching text is never
// echoed in errors or persisted.
const SECRET_TOKEN_PATTERNS = [
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}\b/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9_~+/-]{20,}=*/i,
];

const GENERIC_SECRET_ASSIGNMENT_RE =
  /\b(?:api[\s_-]?key|access[\s_-]?token|auth[\s_-]?token|secret[\s_-]?key|client[\s_-]?secret|private[\s_-]?key|password|passwd)\b\s*[:=]\s*["']?([A-Za-z0-9_\-/+=]{16,})/i;

function isPlaceholderToken(token) {
  return /(?:x{4,}|\*{4,}|0{8,}|<[^>]+>|example|placeholder|redacted|changeme|replace[_-]?me|your[_-])/i.test(
    String(token || '')
  );
}

/**
 * Scan room text for high-confidence credential material. Returns finding
 * categories (currently `secret_token`), never the matched text.
 *
 * @param {string} text
 * @returns {string[]}
 */
export function scanRoomTextForSecrets(text) {
  const value = String(text ?? '');
  const findings = new Set();
  for (const re of SECRET_TOKEN_PATTERNS) {
    const match = value.match(re);
    if (match && !isPlaceholderToken(match[0])) {
      findings.add('secret_token');
      break;
    }
  }
  if (!findings.has('secret_token')) {
    const assignment = value.match(GENERIC_SECRET_ASSIGNMENT_RE);
    if (assignment && !isPlaceholderToken(assignment[1])) {
      findings.add('secret_token');
    }
  }
  return [...findings];
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function invalidArgument(message) {
  return new BotRoomError(INVALID_ARGUMENT, message);
}

function normalizeStateDir(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw invalidArgument('createRoomStore({ stateDir }) requires a non-empty directory path.');
  }
  return path.resolve(value);
}

function normalizeCap(value, fallback, label) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > fallback) {
    throw invalidArgument(`${label} must be an integer between 1 and ${fallback}.`);
  }
  return value;
}

function normalizeTimeout(value, fallback, label) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < 1) {
    throw invalidArgument(`${label} must be a positive integer (milliseconds).`);
  }
  return value;
}

function normalizeRoomId(roomId) {
  if (typeof roomId !== 'string' || !roomId.trim()) {
    throw new BotRoomError(INVALID_ROOM_ID, 'Room id must be a non-empty string.');
  }
  const id = roomId.trim();
  if (id.length > MAX_MESSAGE_ID_CHARS || /[\u0000-\u001F\u007F]/.test(id)) {
    throw new BotRoomError(INVALID_ROOM_ID, `Invalid room id ${JSON.stringify(id)}.`);
  }
  return id;
}

function normalizeRoomName(value) {
  if (typeof value !== 'string') {
    throw new BotRoomError(INVALID_ROOM_NAME, 'Room name must be a string.');
  }
  const name = value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(INVISIBLE_UNICODE_RE, '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!name) {
    throw new BotRoomError(INVALID_ROOM_NAME, 'Room name must not be empty.');
  }
  if (name.length > MAX_ROOM_NAME_CHARS) {
    throw new BotRoomError(
      INVALID_ROOM_NAME,
      `Room name is ${name.length} characters; the limit is ${MAX_ROOM_NAME_CHARS}.`
    );
  }
  return name;
}

function normalizeMembers(members, isKnownBot) {
  if (!Array.isArray(members)) {
    throw new BotRoomError(INVALID_MEMBERS, 'Room members must be an array of bot ids.');
  }
  if (members.length < ROOM_MIN_MEMBERS || members.length > ROOM_MAX_MEMBERS) {
    throw new BotRoomError(
      ROOM_MEMBER_LIMIT,
      `A room requires ${ROOM_MIN_MEMBERS}–${ROOM_MAX_MEMBERS} members; received ${members.length}.`
    );
  }
  const seen = new Set();
  const clean = [];
  for (const member of members) {
    if (typeof member !== 'string' || !PROFILE_ID_RE.test(member)) {
      throw new BotRoomError(
        INVALID_MEMBER,
        `Invalid room member ${JSON.stringify(member)}: expected a lowercase profile/bot id.`
      );
    }
    if (seen.has(member)) {
      throw new BotRoomError(DUPLICATE_MEMBER, `Duplicate room member '${member}'.`);
    }
    seen.add(member);
    clean.push(member);
  }
  if (typeof isKnownBot === 'function') {
    for (const member of clean) {
      let known = false;
      try {
        known = Boolean(isKnownBot(member));
      } catch (error) {
        throw new BotRoomError(
          UNKNOWN_MEMBER,
          `Cannot verify room member '${member}': ${error.message}`,
          { cause: error }
        );
      }
      if (!known) {
        throw new BotRoomError(
          UNKNOWN_MEMBER,
          `Room member '${member}' is not a known bot/profile.`
        );
      }
    }
  }
  return clean;
}

function normalizeMessageRole(value) {
  if (value === undefined || value === null) return 'user';
  if (typeof value !== 'string' || !ROOM_ROLES.includes(value)) {
    throw new BotRoomError(
      INVALID_ROLE,
      `Message role must be one of: ${ROOM_ROLES.join(', ')}.`
    );
  }
  return value;
}

function normalizeAuthor(value, role, members) {
  if (role === 'bot') {
    if (typeof value !== 'string' || !PROFILE_ID_RE.test(value)) {
      throw new BotRoomError(
        INVALID_AUTHOR,
        'A bot message requires `author` to be a valid room member id.'
      );
    }
    if (!members.includes(value)) {
      throw new BotRoomError(
        AUTHOR_NOT_MEMBER,
        `Bot '${value}' is not a member of this room; refusing to attribute a message to it.`
      );
    }
    return value;
  }
  if (value === undefined || value === null) {
    return role === 'user' ? 'user' : 'system';
  }
  if (typeof value !== 'string') {
    throw new BotRoomError(INVALID_AUTHOR, 'Message author must be a string.');
  }
  const author = value
    .replace(INVISIBLE_UNICODE_RE, '')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim();
  if (!author || author.length > 64) {
    throw new BotRoomError(INVALID_AUTHOR, 'Message author must be 1–64 visible characters.');
  }
  return author;
}

/**
 * Normalize room message text. Newlines/tabs are kept; other control and
 * invisible characters are removed; leading/trailing whitespace is trimmed.
 */
function normalizeMessageText(value) {
  if (typeof value !== 'string') {
    throw new BotRoomError(INVALID_MESSAGE, 'Message text must be a string.');
  }
  const text = value
    .replace(/\r\n?/g, '\n')
    .replace(INVISIBLE_UNICODE_RE, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim();
  if (!text) {
    throw new BotRoomError(INVALID_MESSAGE, 'Message text must not be empty.');
  }
  if (text.length > MAX_MESSAGE_CHARS) {
    throw new BotRoomError(
      MESSAGE_TOO_LONG,
      `Message is ${text.length} characters; the limit is ${MAX_MESSAGE_CHARS}.`
    );
  }
  if (scanRoomTextForSecrets(text).length > 0) {
    throw new BotRoomError(
      MESSAGE_CONTAINS_SECRET,
      'Message rejected: it appears to contain credential material, so it was not stored.'
    );
  }
  return text;
}

function normalizeIdempotencyKey(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new BotRoomError(INVALID_ARGUMENT, 'Idempotency key must be a string.');
  }
  const key = value.trim();
  if (!key || key.length > MAX_IDEMPOTENCY_KEY_CHARS) {
    throw new BotRoomError(
      INVALID_ARGUMENT,
      `Idempotency key must be 1–${MAX_IDEMPOTENCY_KEY_CHARS} characters.`
    );
  }
  if (/[\u0000-\u001F\u007F]/.test(key)) {
    throw new BotRoomError(INVALID_ARGUMENT, 'Idempotency key must not contain control characters.');
  }
  return key;
}

function normalizeMessageId(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new BotRoomError(INVALID_ARGUMENT, 'Message id must be a string.');
  }
  const id = value.trim();
  if (!id || id.length > MAX_MESSAGE_ID_CHARS || /[\u0000-\u001F\u007F]/.test(id)) {
    throw new BotRoomError(
      INVALID_ARGUMENT,
      `Message id must be 1–${MAX_MESSAGE_ID_CHARS} visible characters.`
    );
  }
  return id;
}

function normalizeTimestamp(value, label = 'createdAt') {
  if (typeof value !== 'string' || !value.trim()) {
    throw new BotRoomError(INVALID_ARGUMENT, `Message ${label} must be an ISO timestamp string.`);
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    throw new BotRoomError(INVALID_ARGUMENT, `Message ${label} is not a valid timestamp.`);
  }
  return new Date(ms).toISOString();
}

function makeRoomId() {
  return `room_${randomBytes(8).toString('hex')}`;
}

function makeMessageId() {
  return `msg_${randomBytes(12).toString('hex')}`;
}

// ---------------------------------------------------------------------------
// Mention parsing / round planning (pure)
// ---------------------------------------------------------------------------

// A mention starts at the beginning of the message or after a non-word,
// non-`@` character, so `name@example.com` is not treated as a mention.
const MENTION_RE = /(^|[^\p{L}\p{N}_@])@([a-z0-9][a-z0-9._-]{0,63})/giu;

/**
 * Parse `@mentions` against a room's member list.
 *
 * Special aliases (case-insensitive):
 * - `@user`   => escalateToUser (stops automatic rounds)
 * - `@all`, `@everyone` => broadcast to every member
 *
 * Unknown/non-member mentions are ignored and reported in `notes`; they do not
 * make the message look "addressed" (so an all-member fallback still applies).
 *
 * @param {string} text
 * @param {string[]} members
 * @returns {{mentions:string[], broadcast:boolean, escalateToUser:boolean, notes:string[]}}
 */
export function parseMentions(text, members) {
  if (typeof text !== 'string') {
    throw invalidArgument('parseMentions(text, members) requires a text string.');
  }
  if (!Array.isArray(members) || members.some((member) => typeof member !== 'string')) {
    throw invalidArgument('parseMentions(text, members) requires a member id array.');
  }

  const byLower = new Map();
  for (const member of members) byLower.set(member.toLowerCase(), member);

  const mentions = [];
  const notes = [];
  const unknown = new Set();
  let broadcast = false;
  let escalateToUser = false;

  for (const match of text.matchAll(MENTION_RE)) {
    const token = match[2].toLowerCase();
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
 * Pure round plan for one user message. Never mutates `room`, never calls a
 * model, and never writes to disk.
 *
 * `room.round` is the number of rounds already consumed for the current user
 * turn (reset to 0 by the orchestrator for a new user message). The returned
 * `rounds` is the number of rounds still allowed for that room.
 *
 * @param {{room:object, userMessage:string|{text:string}}} input
 * @returns {{responders:string[], rounds:number, mentions:string[],
 *            escalateToUser:boolean, notes:string[], maxMessagesPerRound:number}}
 */
export function planRound(input = {}) {
  if (!isPlainObject(input)) {
    throw invalidArgument('planRound({ room, userMessage }) requires an object.');
  }
  const { room, userMessage } = input;
  if (!isPlainObject(room)) {
    throw invalidArgument('planRound requires a room object.');
  }
  if (!Array.isArray(room.members) || room.members.some((m) => typeof m !== 'string')) {
    throw invalidArgument('planRound requires room.members to be a string array.');
  }
  let text;
  if (typeof userMessage === 'string') {
    text = userMessage;
  } else if (isPlainObject(userMessage) && typeof userMessage.text === 'string') {
    text = userMessage.text;
  } else {
    throw invalidArgument('planRound requires userMessage to be a string (or { text }).');
  }

  const parsed = parseMentions(text, room.members);
  const notes = [...parsed.notes];
  const usedRounds = Number.isInteger(room.round) ? room.round : 0;
  const limit = room.roundLimit ?? DEFAULT_ROUND_LIMIT;
  const remaining = room.dissolvedAt ? 0 : Math.max(0, limit - Math.max(usedRounds, 0));

  if (parsed.escalateToUser) {
    notes.push('Escalated to @user; automatic rounds stopped.');
    return {
      responders: [],
      rounds: 0,
      mentions: parsed.broadcast ? [...room.members] : [...parsed.mentions],
      escalateToUser: true,
      notes,
      maxMessagesPerRound: MAX_MESSAGES_PER_ROUND,
    };
  }

  const responders =
    parsed.broadcast ? [...room.members]
      : parsed.mentions.length ? [...parsed.mentions]
      : room.leaderId ? [room.leaderId] : [...room.members];

  return {
    responders,
    rounds: responders.length > 0 ? remaining : 0,
    mentions: parsed.broadcast ? [...room.members] : [...parsed.mentions],
    escalateToUser: false,
    notes,
    maxMessagesPerRound: MAX_MESSAGES_PER_ROUND,
  };
}

// ---------------------------------------------------------------------------
// On-disk helpers
// ---------------------------------------------------------------------------

let uniqueCounter = 0;

function uniqueSuffix() {
  uniqueCounter = (uniqueCounter + 1) % 1_000_000_000;
  return `${process.pid}-${Date.now()}-${uniqueCounter}-${Math.random()
    .toString(16)
    .slice(2, 10)}`;
}

function cloneMessage(message) {
  return {
    id: message.id,
    author: message.author,
    role: message.role,
    text: message.text,
    createdAt: message.createdAt,
  };
}

function cloneRoom(room) {
  return {
    id: room.id,
    name: room.name,
    members: [...room.members],
    leaderId: room.leaderId ?? null,
    workspacePath: room.workspacePath ?? null,
    roundLimit: room.roundLimit ?? DEFAULT_ROUND_LIMIT,
    dissolvedAt: room.dissolvedAt ?? null,
    messages: room.messages.map(cloneMessage),
    round: room.round,
    createdAt: room.createdAt,
    updatedAt: room.updatedAt,
  };
}

function emptyState() {
  return {
    schemaVersion: BOT_ROOMS_SCHEMA_VERSION,
    updatedAt: null,
    rooms: [],
    idempotency: Object.create(null),
  };
}

function corrupt(filePath, detail, cause) {
  return new BotRoomError(
    STORE_CORRUPT,
    `Bot room store at ${filePath} is corrupt or unsupported: ${detail}`,
    { path: filePath, ...(cause ? { cause } : {}) }
  );
}

function validateLoadedRoom(raw, index, filePath, maxMessagesPerRoom) {
  if (!isPlainObject(raw)) {
    throw corrupt(filePath, `room at index ${index} is not an object`);
  }
  if (typeof raw.id !== 'string' || !raw.id.trim() || raw.id.length > MAX_MESSAGE_ID_CHARS) {
    throw corrupt(filePath, `room at index ${index} has an invalid id`);
  }
  if (
    typeof raw.name !== 'string' ||
    !raw.name.trim() ||
    raw.name.length > MAX_ROOM_NAME_CHARS
  ) {
    throw corrupt(filePath, `room '${raw.id}' has an invalid name`);
  }
  if (
    !Array.isArray(raw.members) ||
    raw.members.length < ROOM_MIN_MEMBERS ||
    raw.members.length > ROOM_MAX_MEMBERS
  ) {
    throw corrupt(filePath, `room '${raw.id}' has an invalid member count`);
  }
  const members = [];
  const memberSet = new Set();
  for (const member of raw.members) {
    if (typeof member !== 'string' || !PROFILE_ID_RE.test(member)) {
      throw corrupt(filePath, `room '${raw.id}' has an invalid member id`);
    }
    if (memberSet.has(member)) {
      throw corrupt(filePath, `room '${raw.id}' has duplicate member '${member}'`);
    }
    memberSet.add(member);
    members.push(member);
  }
  if (!Number.isInteger(raw.round) || raw.round < 0 || raw.round > MAX_ROUNDS) {
    throw corrupt(filePath, `room '${raw.id}' has an invalid round`);
  }
  if (raw.leaderId != null && !members.includes(raw.leaderId)) {
    throw corrupt(filePath, `room '${raw.id}' has an invalid leader`);
  }
  if (raw.roundLimit != null && (!Number.isInteger(raw.roundLimit) || raw.roundLimit < 1 || raw.roundLimit > MAX_ROUNDS)) {
    throw corrupt(filePath, `room '${raw.id}' has an invalid round limit`);
  }
  if (raw.workspacePath != null && (typeof raw.workspacePath !== 'string' || !path.isAbsolute(raw.workspacePath))) {
    throw corrupt(filePath, `room '${raw.id}' has an invalid project directory`);
  }
  if (!Array.isArray(raw.messages)) {
    throw corrupt(filePath, `room '${raw.id}' has an invalid message log`);
  }
  if (raw.messages.length > maxMessagesPerRoom) {
    throw corrupt(
      filePath,
      `room '${raw.id}' has ${raw.messages.length} messages; limit is ${maxMessagesPerRoom}`
    );
  }
  const messageIds = new Set();
  const messages = [];
  for (const message of raw.messages) {
    if (!isPlainObject(message)) {
      throw corrupt(filePath, `room '${raw.id}' contains a non-object message`);
    }
    if (
      typeof message.id !== 'string' ||
      !message.id ||
      message.id.length > MAX_MESSAGE_ID_CHARS ||
      messageIds.has(message.id)
    ) {
      throw corrupt(filePath, `room '${raw.id}' contains an invalid/duplicate message id`);
    }
    if (!ROOM_ROLES.includes(message.role)) {
      throw corrupt(filePath, `room '${raw.id}' contains an invalid message role`);
    }
    if (typeof message.author !== 'string' || !message.author || message.author.length > 64) {
      throw corrupt(filePath, `room '${raw.id}' contains an invalid message author`);
    }
    if (typeof message.text !== 'string' || !message.text || message.text.length > MAX_MESSAGE_CHARS) {
      throw corrupt(filePath, `room '${raw.id}' contains an invalid message text`);
    }
    const createdAt = normalizeLoadedTimestamp(message.createdAt, filePath, raw.id);
    messageIds.add(message.id);
    messages.push({
      id: message.id,
      author: message.author,
      role: message.role,
      text: message.text,
      createdAt,
    });
  }
  return {
    id: raw.id,
    name: raw.name,
    members,
    leaderId: raw.leaderId ?? null,
    workspacePath: raw.workspacePath ?? null,
    roundLimit: raw.roundLimit ?? DEFAULT_ROUND_LIMIT,
    dissolvedAt: raw.dissolvedAt == null ? null : normalizeLoadedTimestamp(raw.dissolvedAt, filePath, raw.id),
    messages,
    round: raw.round,
    createdAt: normalizeLoadedTimestamp(raw.createdAt, filePath, raw.id),
    updatedAt: normalizeLoadedTimestamp(raw.updatedAt, filePath, raw.id),
  };
}

function normalizeLoadedTimestamp(value, filePath, roomId) {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    throw corrupt(filePath, `room '${roomId}' has an invalid timestamp`);
  }
  return new Date(Date.parse(value)).toISOString();
}

function readLockInfo(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    const stat = fs.statSync(lockPath);
    let info = null;
    try {
      const parsed = JSON.parse(raw);
      if (isPlainObject(parsed)) info = parsed;
    } catch {
      // malformed; age policy decides
    }
    return { raw, info, mtimeMs: stat.mtimeMs };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user.
    return error && error.code === 'EPERM';
  }
}

function sleepSync(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, milliseconds));
}

// ---------------------------------------------------------------------------
// Store factory
// ---------------------------------------------------------------------------

/**
 * Create a per-profile room store.
 *
 * @param {{
 *   stateDir: string,
 *   profileId?: string,
 *   isKnownBot?: (botId: string) => boolean,
 *   knownBots?: Iterable<string>,
 *   profileRegistry?: {exists: (botId: string) => boolean},
 *   botStore?: {existsBot: (botId: string) => boolean},
 *   now?: () => number|Date,
 *   maxMessagesPerRoom?: number,   // test/embedding override; never above the hard cap
 *   lockTimeoutMs?: number,
 *   lockRetryMs?: number,
 *   lockStaleMs?: number,
 * }} options
 */
export function createRoomStore(options = {}) {
  if (!isPlainObject(options)) {
    throw invalidArgument('createRoomStore(options) requires an object.');
  }
  const stateDir = normalizeStateDir(options.stateDir);
  const storePath = path.join(stateDir, BOT_ROOMS_FILE);
  const lockPath = path.join(stateDir, BOT_ROOMS_LOCK_FILE);
  const maxMessagesPerRoom = normalizeCap(
    options.maxMessagesPerRoom,
    MAX_MESSAGES_PER_ROOM,
    'maxMessagesPerRoom'
  );
  const lockTimeoutMs = normalizeTimeout(options.lockTimeoutMs, 2000, 'lockTimeoutMs');
  const lockRetryMs = normalizeTimeout(options.lockRetryMs, 15, 'lockRetryMs');
  const lockStaleMs = normalizeTimeout(options.lockStaleMs, 10000, 'lockStaleMs');

  let profileId = null;
  if (options.profileId !== undefined && options.profileId !== null) {
    if (typeof options.profileId !== 'string' || !PROFILE_ID_RE.test(options.profileId)) {
      throw invalidArgument('profileId must be a valid profile id.');
    }
    profileId = options.profileId;
  }

  let isKnownBot = null;
  if (typeof options.isKnownBot === 'function') {
    isKnownBot = options.isKnownBot;
  } else if (
    options.profileRegistry &&
    typeof options.profileRegistry.exists === 'function'
  ) {
    isKnownBot = (id) => options.profileRegistry.exists(id);
  } else if (options.botStore && typeof options.botStore.existsBot === 'function') {
    isKnownBot = (id) => options.botStore.existsBot(id);
  } else if (options.knownBots !== undefined && options.knownBots !== null) {
    if (typeof options.knownBots[Symbol.iterator] !== 'function') {
      throw invalidArgument('knownBots must be an iterable of bot ids.');
    }
    const known = new Set(options.knownBots);
    isKnownBot = (id) => known.has(id);
  }

  const rawNow = typeof options.now === 'function' ? options.now : Date.now;
  function clockNow() {
    const value = rawNow();
    const ms = value instanceof Date ? value.getTime() : Number(value);
    if (!Number.isFinite(ms)) {
      throw invalidArgument('now() must return a Date or epoch milliseconds.');
    }
    return ms;
  }
  function nowIso() {
    return new Date(clockNow()).toISOString();
  }

  function ensureStateDir() {
    try {
      fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const stat = fs.statSync(stateDir);
      if (!stat.isDirectory()) {
        throw new Error('path is not a directory');
      }
    } catch (error) {
      throw new BotRoomError(
        STORE_IO,
        `Cannot prepare bot room state directory ${stateDir}: ${error.message}`,
        { path: stateDir, cause: error }
      );
    }
  }

  function readState() {
    let raw;
    try {
      raw = fs.readFileSync(storePath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return emptyState();
      throw new BotRoomError(
        STORE_IO,
        `Cannot read bot room store ${storePath}: ${error.message}`,
        { path: storePath, cause: error }
      );
    }
    if (!raw.trim()) throw corrupt(storePath, 'file is empty');

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw corrupt(storePath, `invalid JSON (${error.message})`, error);
    }
    if (!isPlainObject(parsed)) throw corrupt(storePath, 'top level is not an object');
    if (parsed.schemaVersion !== BOT_ROOMS_SCHEMA_VERSION) {
      throw corrupt(storePath, `schemaVersion ${JSON.stringify(parsed.schemaVersion)} is unsupported`);
    }
    if (profileId && typeof parsed.profile === 'string' && parsed.profile !== profileId) {
      throw corrupt(
        storePath,
        `file belongs to profile '${parsed.profile}', not '${profileId}'`
      );
    }
    if (!Array.isArray(parsed.rooms)) throw corrupt(storePath, '`rooms` is not an array');

    const rooms = [];
    const roomIds = new Set();
    for (let index = 0; index < parsed.rooms.length; index += 1) {
      const room = validateLoadedRoom(
        parsed.rooms[index],
        index,
        storePath,
        maxMessagesPerRoom
      );
      if (roomIds.has(room.id)) throw corrupt(storePath, `duplicate room id '${room.id}'`);
      roomIds.add(room.id);
      rooms.push(room);
    }

    const idempotency = Object.create(null);
    if (parsed.idempotency !== undefined && parsed.idempotency !== null) {
      if (!isPlainObject(parsed.idempotency)) {
        throw corrupt(storePath, '`idempotency` is not an object');
      }
      for (const [key, value] of Object.entries(parsed.idempotency)) {
        if (!isPlainObject(value) || typeof value.messageId !== 'string') continue;
        const separator = key.indexOf('\u0000');
        if (separator <= 0) continue;
        const roomId = key.slice(0, separator);
        const room = rooms.find((candidate) => candidate.id === roomId);
        if (!room || !room.messages.some((message) => message.id === value.messageId)) {
          // Stale journal entry (e.g. an interrupted delete); safe to drop.
          continue;
        }
        idempotency[key] = { messageId: value.messageId };
      }
    }

    return {
      schemaVersion: BOT_ROOMS_SCHEMA_VERSION,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
      rooms,
      idempotency,
    };
  }

  function writeState(state) {
    const payload = {
      schemaVersion: BOT_ROOMS_SCHEMA_VERSION,
      ...(profileId ? { profile: profileId } : {}),
      updatedAt: state.updatedAt || nowIso(),
      rooms: state.rooms.map(cloneRoom),
      idempotency: Object.fromEntries(Object.entries(state.idempotency)),
    };
    const text = `${JSON.stringify(payload, null, 2)}\n`;
    const tmp = path.join(
      stateDir,
      `.${BOT_ROOMS_FILE}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
    );
    let fd;
    try {
      ensureStateDir();
      fd = fs.openSync(tmp, 'wx', 0o600);
      fs.writeFileSync(fd, text, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(tmp, storePath);
    } catch (error) {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // best effort
        }
      }
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // temp file may not exist
      }
      if (error instanceof BotRoomError) throw error;
      throw new BotRoomError(
        STORE_WRITE_FAILED,
        `Cannot write bot room store ${storePath}: ${error.message}`,
        { path: storePath, cause: error }
      );
    }
  }

  function lockIsStale(lock) {
    if (!lock) return false;
    const info = lock.info;
    const createdAt = Number(info && info.createdAt) || lock.mtimeMs;
    if (Date.now() - createdAt > lockStaleMs) return true;
    if (info && info.hostname === os.hostname()) {
      const pid = Number(info.pid);
      if (Number.isInteger(pid) && pid > 0 && !isProcessAlive(pid)) return true;
    }
    return false;
  }

  function acquireLock() {
    ensureStateDir();
    const token = randomBytes(12).toString('hex');
    const deadline = Date.now() + lockTimeoutMs;
    for (;;) {
      let fd;
      try {
        fd = fs.openSync(lockPath, 'wx', 0o600);
        fs.writeFileSync(
          fd,
          JSON.stringify({
            pid: process.pid,
            hostname: os.hostname(),
            createdAt: Date.now(),
            token,
          }),
          'utf8'
        );
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = undefined;
        return () => {
          try {
            const current = readLockInfo(lockPath);
            if (!current || !current.info || current.info.token === token) {
              fs.rmSync(lockPath, { force: true });
            }
          } catch {
            // Best effort: a stale lock will be reclaimed by the next writer.
          }
        };
      } catch (error) {
        if (fd !== undefined) {
          try {
            fs.closeSync(fd);
          } catch {
            // best effort
          }
          try {
            fs.rmSync(lockPath, { force: true });
          } catch {
            // best effort
          }
        }
        if (error.code !== 'EEXIST') {
          throw new BotRoomError(
            STORE_IO,
            `Cannot lock bot room store ${storePath}: ${error.message}`,
            { path: storePath, cause: error }
          );
        }
        const existing = readLockInfo(lockPath);
        if (existing && lockIsStale(existing)) {
          // Re-read before deletion so a freshly recreated lock is not removed
          // based on a stale observation.
          const again = readLockInfo(lockPath);
          if (again && existing.raw === again.raw) {
            try {
              fs.rmSync(lockPath, { force: true });
            } catch {
              // another writer may have won the race
            }
          }
          continue;
        }
        if (Date.now() >= deadline) {
          const holder =
            existing && existing.info && Number.isInteger(existing.info.pid)
              ? ` (held by pid ${existing.info.pid})`
              : '';
          throw new BotRoomError(
            STORE_LOCKED,
            `Bot room store ${storePath} is locked by another writer${holder}; ` +
              `timed out after ${lockTimeoutMs}ms. Nothing was written.`,
            { path: storePath }
          );
        }
        sleepSync(lockRetryMs);
      }
    }
  }

  /** Read-modify-write under the single-writer lock. */
  function mutate(fn) {
    const release = acquireLock();
    try {
      const state = readState();
      const result = fn(state);
      state.updatedAt = nowIso();
      writeState(state);
      return result;
    } finally {
      release();
    }
  }

  function findRoom(state, roomId) {
    const id = normalizeRoomId(roomId);
    const room = state.rooms.find((candidate) => candidate.id === id);
    if (!room) {
      throw new BotRoomError(ROOM_NOT_FOUND, `Room '${id}' does not exist.`, { roomId: id });
    }
    return room;
  }

  function ensureOpenRoom(room) {
    if (room.dissolvedAt) throw new BotRoomError('ROOM_DISSOLVED', '此群已解散，仅可查看历史。', { roomId: room.id });
  }

  function roomSettings(input, current) {
    const changedMembers = Object.hasOwn(input, 'members');
    const members = changedMembers ? normalizeMembers(input.members, isKnownBot) : current.members;
    const name = Object.hasOwn(input, 'name') ? normalizeRoomName(input.name) : current.name;
    const leaderId = Object.hasOwn(input, 'leaderId') ? input.leaderId : current.leaderId;
    if (leaderId != null && !members.includes(leaderId)) throw invalidArgument('主 Agent 必须是当前群成员。');
    const roundLimit = Object.hasOwn(input, 'roundLimit') ? input.roundLimit : current.roundLimit;
    if (!Number.isInteger(roundLimit) || roundLimit < 1 || roundLimit > MAX_ROUNDS) {
      throw invalidArgument(`讨论轮数必须在 1–${MAX_ROUNDS} 之间。`);
    }
    let workspacePath = current.workspacePath;
    if (Object.hasOwn(input, 'workspacePath')) {
      workspacePath = input.workspacePath;
      if (workspacePath !== null) {
        try {
          if (typeof workspacePath !== 'string' || !path.isAbsolute(workspacePath)) throw new Error();
          workspacePath = fs.realpathSync(workspacePath);
          if (!fs.statSync(workspacePath).isDirectory()) throw new Error();
        } catch {
          throw invalidArgument('请选择有效的项目文件夹。');
        }
      }
    }
    return { members, name, leaderId: leaderId ?? null, roundLimit, workspacePath };
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  function createRoom(input, maybeMembers) {
    if (typeof input === 'string') {
      input = { name: input, members: maybeMembers };
    } else if (!isPlainObject(input)) {
      throw invalidArgument('createRoom({ name, members }) requires an object (or name, members).');
    }
    const settings = roomSettings({ ...input, name: input.name, members: input.members }, {
      leaderId: null, workspacePath: null, roundLimit: DEFAULT_ROUND_LIMIT,
    });

    return mutate((state) => {
      let id = makeRoomId();
      while (state.rooms.some((room) => room.id === id)) id = makeRoomId();
      const timestamp = nowIso();
      const room = {
        id,
        ...settings,
        messages: [],
        round: 0,
        dissolvedAt: null,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      state.rooms.push(room);
      return cloneRoom(room);
    });
  }

  function listRooms() {
    return readState().rooms.map(cloneRoom);
  }

  function getRoom(roomId) {
    return cloneRoom(findRoom(readState(), roomId));
  }

  function updateRoom(roomId, input) {
    if (!isPlainObject(input)) throw invalidArgument('群设置格式无效。');
    return mutate((state) => {
      const room = findRoom(state, roomId);
      ensureOpenRoom(room);
      Object.assign(room, roomSettings(input, room), { updatedAt: nowIso() });
      return cloneRoom(room);
    });
  }

  function dissolveRoom(roomId) {
    return mutate((state) => {
      const room = findRoom(state, roomId);
      if (!room.dissolvedAt) room.dissolvedAt = room.updatedAt = nowIso();
      return cloneRoom(room);
    });
  }

  function deleteRoom(roomId) {
    const id = normalizeRoomId(roomId);
    return mutate((state) => {
      const index = state.rooms.findIndex((room) => room.id === id);
      if (index === -1) {
        throw new BotRoomError(ROOM_NOT_FOUND, `Room '${id}' does not exist.`, { roomId: id });
      }
      const [removed] = state.rooms.splice(index, 1);
      const prefix = `${id}\u0000`;
      for (const key of Object.keys(state.idempotency)) {
        if (key.startsWith(prefix)) delete state.idempotency[key];
      }
      return cloneRoom(removed);
    });
  }

  function appendMessage(roomId, input) {
    const id = normalizeRoomId(roomId);
    let entry;
    if (typeof input === 'string') {
      entry = { text: input };
    } else if (isPlainObject(input)) {
      entry = input;
    } else {
      throw invalidArgument('appendMessage(roomId, { author, role, text, ... }) requires an object.');
    }

    const role = normalizeMessageRole(entry.role);
    const text = normalizeMessageText(entry.text);
    const requestedId = normalizeMessageId(entry.id ?? entry.messageId);
    const rawKey =
      entry.idempotencyKey ?? entry.idempotency_key ?? entry.eventId ?? entry.event_id;
    const idempotencyKey =
      rawKey !== undefined && rawKey !== null ? normalizeIdempotencyKey(rawKey) : null;
    const createdAt =
      entry.createdAt !== undefined && entry.createdAt !== null
        ? normalizeTimestamp(entry.createdAt)
        : null;

    return mutate((state) => {
      const room = findRoom(state, id);
      ensureOpenRoom(room);
      const author = normalizeAuthor(entry.author, role, room.members);

      if (idempotencyKey) {
        const journalKey = `${room.id}\u0000${idempotencyKey}`;
        const existingEntry = state.idempotency[journalKey];
        if (existingEntry) {
          const existing = room.messages.find(
            (message) => message.id === existingEntry.messageId
          );
          if (existing) {
            if (
              existing.author !== author ||
              existing.role !== role ||
              existing.text !== text
            ) {
              throw new BotRoomError(
                IDEMPOTENCY_CONFLICT,
                `Idempotency key '${idempotencyKey}' was already used with different content.`,
                { roomId: room.id, messageId: existing.id }
              );
            }
            return cloneMessage(existing);
          }
          // A stale journal entry (message no longer present) is dropped.
          delete state.idempotency[journalKey];
        }
      }

      if (requestedId) {
        const existing = room.messages.find((message) => message.id === requestedId);
        if (existing) {
          if (
            existing.author !== author ||
            existing.role !== role ||
            existing.text !== text
          ) {
            throw new BotRoomError(
              MESSAGE_ID_CONFLICT,
              `Message id '${requestedId}' already exists with different content.`,
              { roomId: room.id, messageId: requestedId }
            );
          }
          if (idempotencyKey) {
            state.idempotency[`${room.id}\u0000${idempotencyKey}`] = {
              messageId: existing.id,
            };
          }
          return cloneMessage(existing);
        }
      }

      if (room.messages.length >= maxMessagesPerRoom) {
        throw new BotRoomError(
          ROOM_MESSAGE_LIMIT,
          `Room '${room.id}' has reached its message limit of ${maxMessagesPerRoom}.`,
          { roomId: room.id }
        );
      }

      let messageId = requestedId;
      if (!messageId) {
        messageId = makeMessageId();
        while (room.messages.some((message) => message.id === messageId)) {
          messageId = makeMessageId();
        }
      }

      const timestamp = createdAt || nowIso();
      const message = {
        id: messageId,
        author,
        role,
        text,
        createdAt: timestamp,
      };
      room.messages.push(message);
      room.updatedAt = nowIso();
      if (idempotencyKey) {
        state.idempotency[`${room.id}\u0000${idempotencyKey}`] = {
          messageId: message.id,
        };
      }
      return cloneMessage(message);
    });
  }

  function listMessages(roomId, afterIdOrOptions, maybeOptions) {
    const id = normalizeRoomId(roomId);
    let afterId = null;
    let limit = null;
    if (typeof afterIdOrOptions === 'string') {
      afterId = afterIdOrOptions;
    } else if (afterIdOrOptions !== undefined && afterIdOrOptions !== null) {
      if (!isPlainObject(afterIdOrOptions)) {
        throw invalidArgument('listMessages(roomId, afterId) requires a message id or options object.');
      }
      ({ afterId = null, limit = null } = afterIdOrOptions);
    }
    if (maybeOptions !== undefined && maybeOptions !== null) {
      if (!isPlainObject(maybeOptions)) {
        throw invalidArgument('listMessages options must be an object.');
      }
      if (maybeOptions.afterId !== undefined) afterId = maybeOptions.afterId;
      if (maybeOptions.limit !== undefined) limit = maybeOptions.limit;
    }
    if (afterId !== null) {
      if (typeof afterId !== 'string' || !afterId.trim()) {
        throw invalidArgument('afterId must be a non-empty message id.');
      }
      afterId = afterId.trim();
    }
    if (limit !== null) {
      if (!Number.isInteger(limit) || limit < 1) {
        throw invalidArgument('limit must be a positive integer.');
      }
      limit = Math.min(limit, maxMessagesPerRoom);
    }

    const room = findRoom(readState(), id);
    let start = 0;
    if (afterId !== null) {
      const index = room.messages.findIndex((message) => message.id === afterId);
      if (index === -1) {
        throw new BotRoomError(
          MESSAGE_NOT_FOUND,
          `Message '${afterId}' was not found in room '${room.id}'.`,
          { roomId: room.id, messageId: afterId }
        );
      }
      start = index + 1;
    }
    const end = limit === null ? room.messages.length : start + limit;
    return room.messages.slice(start, end).map(cloneMessage);
  }

  function recordRound(roomId, roundOrOptions) {
    const id = normalizeRoomId(roomId);
    let requested;
    let expected;
    if (roundOrOptions === undefined || roundOrOptions === null) {
      requested = undefined;
    } else if (typeof roundOrOptions === 'number') {
      requested = roundOrOptions;
    } else if (isPlainObject(roundOrOptions)) {
      if (roundOrOptions.reset === true) {
        requested = 0;
      } else if (roundOrOptions.round !== undefined) {
        requested = roundOrOptions.round;
      }
      if (roundOrOptions.expectedRound !== undefined) {
        expected = roundOrOptions.expectedRound;
      }
    } else {
      throw invalidArgument('recordRound(roomId, round) requires a number or options object.');
    }
    if (expected !== undefined && (!Number.isInteger(expected) || expected < 0)) {
      throw new BotRoomError(INVALID_ROUND, 'expectedRound must be a non-negative integer.');
    }

    return mutate((state) => {
      const room = findRoom(state, id);
      ensureOpenRoom(room);
      if (expected !== undefined && room.round !== expected) {
        throw new BotRoomError(
          ROUND_CONFLICT,
          `Room '${room.id}' is at round ${room.round}, not the expected ${expected}.`,
          { roomId: room.id }
        );
      }
      const next = requested === undefined ? room.round + 1 : requested;
      if (!Number.isInteger(next) || next < 0 || next > MAX_ROUNDS) {
        throw new BotRoomError(
          INVALID_ROUND,
          `Round must be an integer between 0 and ${MAX_ROUNDS}; received ${JSON.stringify(next)}.`,
          { roomId: room.id }
        );
      }
      room.round = next;
      room.updatedAt = nowIso();
      return cloneRoom(room);
    });
  }

  return Object.freeze({
    stateDir,
    filePath: storePath,
    createRoom,
    listRooms,
    getRoom,
    deleteRoom,
    updateRoom,
    dissolveRoom,
    appendMessage,
    listMessages,
    recordRound,
    planRound,
  });
}
