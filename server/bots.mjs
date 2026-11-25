/**
 * Cortex bot registry — independent identities over Profiles and connections.
 *
 * A Bot is no longer a Profile. It is a registry entry that points at a source
 * (`profile` or `external` connection), owns a storage Profile for transcripts
 * and has its own presentation metadata. `bots.json` is the source of truth;
 * Profiles are only referenced, never created or deleted by this module.
 *
 * Legacy migration is intentionally one-time and conservative:
 * - the built-in default bot always stays;
 * - a Profile becomes a bot only when it has explicit `bot.json` metadata, a
 *   used private `bot-<id>` conversation, or appears in the room-member
 *   snapshot supplied by the caller;
 * - Profiles created after the registry file exists never become bots.
 *
 * Invariants:
 * - `canonicalChat()` is pure and deterministic; it never writes a conversation.
 * - `removeBot()` archives an identity. It never deletes a Profile or chat.
 * - `purgeArchivedBotsForProfile()` is the only hard delete. It removes only
 *   already-archived identities whose storage Profile is being deleted, and is
 *   called by the Profile deletion route after live dependencies are resolved.
 * - Source and storage profile ids are immutable after creation.
 * - Registry reads are strict: a malformed `bots.json` raises and is never
 *   overwritten by a later mutation.
 * - Registry writes are atomic (same-directory temp file, fsync, rename).
 * - `bot.json` read/write helpers remain available for legacy compatibility,
 *   but the registry is authoritative for roster reads.
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  DEFAULT_PROFILE_ID,
  PROFILE_ERROR_CODES,
  PROFILE_ID_RE,
  ProfileError,
} from './profiles.mjs';

export const BOT_METADATA_FILE = 'bot.json';
export const BOT_METADATA_SCHEMA_VERSION = 1;
export const BOT_REGISTRY_FILE = 'bots.json';
export const BOT_REGISTRY_SCHEMA_VERSION = 1;

/** Canonical session title for the permanent per-bot conversation. */
export const BOT_CHAT_TITLE = 'Bot Chat';

/** Presentation caps. Text is truncated (sanitized), not rejected. */
export const MAX_BOT_TITLE_CHARS = 80;
export const MAX_BOT_DESCRIPTION_CHARS = 2000;
export const MAX_BOT_AVATAR_CHARS = 256 * 1024;
export const MAX_BOT_ROLE_PROMPT_CHARS = 20_000;
const MAX_EXTERNAL_AGENT_ID_CHARS = 256;

export const BOT_ERROR_CODES = Object.freeze({
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  BOT_NOT_FOUND: 'BOT_NOT_FOUND',
  BOT_EXISTS: 'BOT_EXISTS',
  BOT_METADATA_INVALID: 'BOT_METADATA_INVALID',
  BOT_METADATA_WRITE_FAILED: 'BOT_METADATA_WRITE_FAILED',
  BOT_REGISTRY_INVALID: 'BOT_REGISTRY_INVALID',
  BOT_REGISTRY_CORRUPT: 'BOT_REGISTRY_INVALID',
  BOT_REGISTRY_WRITE_FAILED: 'BOT_REGISTRY_WRITE_FAILED',
  SOURCE_REQUIRED: 'INVALID_ARGUMENT',
  SOURCE_INVALID: 'INVALID_ARGUMENT',
  SOURCE_NOT_FOUND: 'SOURCE_NOT_FOUND',
  CONNECTION_UNAVAILABLE: 'SOURCE_NOT_FOUND',
  STORAGE_PROFILE_NOT_FOUND: 'SOURCE_NOT_FOUND',
  IMMUTABLE_FIELD: 'IMMUTABLE_FIELD',
  SOURCE_IMMUTABLE: 'IMMUTABLE_FIELD',
  STORAGE_IMMUTABLE: 'IMMUTABLE_FIELD',
  CONFIRMATION_REQUIRED: 'CONFIRMATION_REQUIRED',
});

const {
  INVALID_ARGUMENT,
  BOT_NOT_FOUND,
  BOT_EXISTS,
  BOT_METADATA_INVALID,
  BOT_METADATA_WRITE_FAILED,
  BOT_REGISTRY_INVALID,
  BOT_REGISTRY_WRITE_FAILED,
  SOURCE_NOT_FOUND,
  IMMUTABLE_FIELD,
  CONFIRMATION_REQUIRED,
} = BOT_ERROR_CODES;

/** Typed bot error. Profile-level failures keep their ProfileError codes. */
export class BotError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{profileId?: string, botId?: string, agentId?: string,
   *          path?: string, cause?: Error}} [details]
   */
  constructor(code, message, details = {}) {
    super(message, details.cause ? { cause: details.cause } : undefined);
    this.name = 'BotError';
    this.code = code;
    if (details.profileId !== undefined) this.profileId = details.profileId;
    if (details.botId !== undefined) this.botId = details.botId;
    if (details.agentId !== undefined) this.agentId = details.agentId;
    if (details.path !== undefined) this.path = details.path;
  }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

let uniqueCounter = 0;

function uniqueSuffix() {
  uniqueCounter = (uniqueCounter + 1) % 1_000_000_000;
  return `${process.pid}-${Date.now()}-${uniqueCounter}-${Math.random()
    .toString(16)
    .slice(2, 10)}`;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

// Zero-width / bidi / tag characters have no legitimate place in roster text.
const INVISIBLE_UNICODE_RE =
  /[­؜᠎​-‏‪-‮⁠-⁤⁦-⁩﻿]|[\u{E0000}-\u{E007F}]/u;

/**
 * Normalize a single-line presentation field: newlines/tabs become spaces,
 * control and invisible characters are removed, whitespace is collapsed, and
 * the result is capped by UTF-16 code units.
 */
function sanitizeSingleLine(value, cap) {
  return String(value)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(INVISIBLE_UNICODE_RE, '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, cap);
}

/** Normalize multi-line presentation text while keeping paragraph breaks. */
function sanitizeMultiLine(value, cap) {
  const text = String(value)
    .replace(/\r\n?/g, '\n')
    .replace(INVISIBLE_UNICODE_RE, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  return text.trim().slice(0, cap);
}

function normalizeTimestamp(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function resolveNow(now) {
  const value = typeof now === 'function' ? now() : Date.now();
  const ms = value instanceof Date ? value.getTime() : Number(value);
  if (!Number.isFinite(ms)) {
    throw new BotError(INVALID_ARGUMENT, 'now() must return a Date or epoch milliseconds.');
  }
  return ms;
}

/** Atomic write: temp file in the target directory, fsync, rename. */
function writeFileAtomic(target, text, mode = 0o600) {
  const dir = path.dirname(target);
  const tmp = path.join(dir, `.${path.basename(target)}.tmp-${uniqueSuffix()}`);
  let fd;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fd = fs.openSync(tmp, 'wx', mode);
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, target);
  } catch (error) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // best effort
      }
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      // temp file may not exist
    }
    throw error;
  }
}

function assertHome(profile) {
  if (!isPlainObject(profile) || typeof profile.home !== 'string' || !profile.home.trim()) {
    throw new BotError(
      INVALID_ARGUMENT,
      'A ProfileContext (or ProfileInfo) with a non-empty `home` path is required.'
    );
  }
  return profile;
}

function metadataPath(profile) {
  return path.join(assertHome(profile).home, BOT_METADATA_FILE);
}

/**
 * Normalize a model value for persistence. Strings are trimmed, plain objects
 * are JSON-cloned, and empty values are rejected.
 */
function normalizeModelInput(value) {
  if (value === null) return null;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) {
      throw new BotError(INVALID_ARGUMENT, 'Bot model must not be empty.');
    }
    return text;
  }
  if (isPlainObject(value) && Object.keys(value).length > 0) {
    try {
      return JSON.parse(JSON.stringify(value));
    } catch (error) {
      throw new BotError(INVALID_ARGUMENT, `Bot model must be JSON-serializable: ${error.message}`);
    }
  }
  throw new BotError(
    INVALID_ARGUMENT,
    'Bot model must be a non-empty string, a non-empty plain object, or null.'
  );
}

function normalizeStoredModel(value) {
  if (value === null) return null;
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (isPlainObject(value) && Object.keys(value).length > 0) return value;
  throw new Error('model must be a non-empty string, a non-empty object, or null');
}

// ---------------------------------------------------------------------------
// Bot ids
// ---------------------------------------------------------------------------

/**
 * Validate a bot id. Uses the same rules as ProfileRegistry so canonical chat
 * ids stay path-safe; 'default' is legal (it is the built-in bot).
 */
function assertBotId(id) {
  if (typeof id !== 'string') {
    throw new ProfileError(
      PROFILE_ERROR_CODES.INVALID_PROFILE_ID,
      `Bot id must be a string; received ${id === null ? 'null' : typeof id}.`
    );
  }
  if (id.includes('/') || id.includes('\\') || id.includes('\0')) {
    throw new ProfileError(
      PROFILE_ERROR_CODES.INVALID_PROFILE_ID,
      `Bot id ${JSON.stringify(id)} must not contain path separators or NUL bytes.`
    );
  }
  if (id === '.' || id === '..' || id.split(/[\\/]/).includes('..')) {
    throw new ProfileError(
      PROFILE_ERROR_CODES.INVALID_PROFILE_ID,
      `Bot id ${JSON.stringify(id)} must not contain traversal segments.`
    );
  }
  if (!PROFILE_ID_RE.test(id)) {
    throw new ProfileError(
      PROFILE_ERROR_CODES.INVALID_PROFILE_ID,
      `Invalid bot id ${JSON.stringify(id)}: use lowercase letters, numbers, '.', '_' or '-', ` +
        'starting with a letter or number, up to 64 characters.'
    );
  }
  return id;
}

function isBotId(value) {
  return typeof value === 'string' && PROFILE_ID_RE.test(value);
}

// ---------------------------------------------------------------------------
// Presentation metadata (legacy bot.json)
// ---------------------------------------------------------------------------

function sanitizeAvatar(value) {
  if (typeof value !== 'string') return null;
  const avatar = value.trim();
  if (!avatar || avatar.length > MAX_BOT_AVATAR_CHARS) return null;
  // Avatars are presentation data. Accept inline raster images and http(s)
  // URLs only; an arbitrary scheme (javascript:, file:, data:text/html) is
  // dropped rather than escaping to the renderer.
  if (/^data:image\/(?:png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=\s]+$/i.test(avatar)) {
    return avatar;
  }
  if (/^https?:\/\/[^\s\u0000-\u001F]+$/i.test(avatar)) return avatar;
  return null;
}

/**
 * Sanitize known bot metadata fields. Unknown fields are dropped. Invalid field
 * types raise; over-cap strings are truncated and invalid avatars are dropped.
 *
 * @param {object|null|undefined} meta
 * @returns {{title:string, description:string, avatar:string|null}}
 */
export function sanitizeBotMetadata(meta) {
  if (meta === undefined || meta === null) {
    return { title: '', description: '', avatar: null };
  }
  if (!isPlainObject(meta)) {
    throw new BotError(BOT_METADATA_INVALID, 'Bot metadata must be a plain object.');
  }
  let title = '';
  if (meta.title !== undefined && meta.title !== null) {
    if (typeof meta.title !== 'string') {
      throw new BotError(BOT_METADATA_INVALID, 'bot.json `title` must be a string.');
    }
    title = sanitizeSingleLine(meta.title, MAX_BOT_TITLE_CHARS);
  }
  let description = '';
  if (meta.description !== undefined && meta.description !== null) {
    if (typeof meta.description !== 'string') {
      throw new BotError(BOT_METADATA_INVALID, 'bot.json `description` must be a string.');
    }
    description = sanitizeMultiLine(meta.description, MAX_BOT_DESCRIPTION_CHARS);
  }
  const avatar = sanitizeAvatar(meta.avatar);
  return { title, description, avatar };
}

function readRawMetadata(home) {
  try {
    const raw = fs.readFileSync(path.join(home, BOT_METADATA_FILE), 'utf8');
    const parsed = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    // Advisory metadata: a corrupt/unreadable bot.json must not hide a bot.
    return null;
  }
}

function hasMetadataFile(home) {
  if (typeof home !== 'string' || !home) return false;
  try {
    return fs.lstatSync(path.join(home, BOT_METADATA_FILE)).isFile();
  } catch {
    return false;
  }
}

/**
 * Read optional `<profile.home>/bot.json` presentation metadata.
 * Missing or corrupt metadata yields empty fields (never an invented profile).
 *
 * @param {{home:string}} profile
 * @returns {{title:string, description:string, avatar:string|null,
 *            createdAt:string|null, updatedAt:string|null}}
 */
export function readBotMetadata(profile) {
  const raw = readRawMetadata(assertHome(profile).home);
  if (!raw) {
    return { title: '', description: '', avatar: null, createdAt: null, updatedAt: null };
  }
  let clean;
  try {
    clean = sanitizeBotMetadata(raw);
  } catch {
    clean = { title: '', description: '', avatar: null };
  }
  return {
    ...clean,
    createdAt: normalizeTimestamp(raw.createdAt),
    updatedAt: normalizeTimestamp(raw.updatedAt),
  };
}

/**
 * Atomically write bot metadata to `<profile.home>/bot.json`. `createdAt` is
 * preserved from the existing file when possible; `updatedAt` is always bumped.
 *
 * @param {{home:string}} profile
 * @param {object} meta
 * @param {{now?: () => number|Date}} [options]
 */
export function writeBotMetadata(profile, meta, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const target = metadataPath(profile);
  const clean = sanitizeBotMetadata(meta);
  const existing = readRawMetadata(assertHome(profile).home) || {};
  const nowIso = new Date(resolveNow(opts.now)).toISOString();
  const payload = {
    schemaVersion: BOT_METADATA_SCHEMA_VERSION,
    title: clean.title,
    description: clean.description,
    ...(clean.avatar ? { avatar: clean.avatar } : {}),
    createdAt: normalizeTimestamp(existing.createdAt) || nowIso,
    updatedAt: nowIso,
  };
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  try {
    writeFileAtomic(target, text);
  } catch (error) {
    throw new BotError(
      BOT_METADATA_WRITE_FAILED,
      `Cannot write bot metadata at ${target}: ${error.message}`,
      { path: target, cause: error }
    );
  }
  return {
    title: payload.title,
    description: payload.description,
    avatar: clean.avatar,
    createdAt: payload.createdAt,
    updatedAt: payload.updatedAt,
  };
}

// ---------------------------------------------------------------------------
// Canonical Bot Chat identity
// ---------------------------------------------------------------------------

/**
 * Deterministic identity of a bot's permanent conversation. Core owns the
 * conversation file; this function only returns the spec.
 *
 * @param {string} botId
 * @returns {{sessionId:string, title:string, botId:string}}
 */
export function canonicalChat(botId) {
  const id = assertBotId(botId);
  return {
    sessionId: `bot-${id}`,
    title: BOT_CHAT_TITLE,
    botId: id,
  };
}

// ---------------------------------------------------------------------------
// Registry serialization
// ---------------------------------------------------------------------------

function registryInvalid(file, message, cause) {
  return new BotError(
    BOT_REGISTRY_INVALID,
    `Bot registry ${file} is invalid: ${message}`,
    { path: file, ...(cause ? { cause } : {}) }
  );
}

function normalizeSourceShape(value, file) {
  if (!isPlainObject(value)) {
    throw registryInvalid(file, 'each bot source must be an object.');
  }
  if (value.kind === 'profile') {
    if (typeof value.profileId !== 'string' || !isBotId(value.profileId)) {
      throw registryInvalid(file, 'profile sources require a valid `profileId`.');
    }
    return { kind: 'profile', profileId: value.profileId };
  }
  if (value.kind === 'external') {
    if (
      typeof value.agentId !== 'string' ||
      !value.agentId.trim() ||
      value.agentId.length > MAX_EXTERNAL_AGENT_ID_CHARS
    ) {
      throw registryInvalid(file, 'external sources require a non-empty `agentId`.');
    }
    return { kind: 'external', agentId: value.agentId.trim() };
  }
  throw registryInvalid(file, `unsupported source kind ${JSON.stringify(value.kind)}.`);
}

function normalizeStoredBot(raw, file, index, seen) {
  if (!isPlainObject(raw)) {
    throw registryInvalid(file, `bots[${index}] must be an object.`);
  }
  let id;
  try {
    id = assertBotId(raw.id);
  } catch (error) {
    throw registryInvalid(file, `bots[${index}] has an invalid id: ${error.message}`, error);
  }
  if (seen.has(id)) {
    throw registryInvalid(file, `duplicate bot id ${JSON.stringify(id)}.`);
  }
  seen.add(id);
  if (typeof raw.title !== 'string') {
    throw registryInvalid(file, `bot '${id}' has a non-string title.`);
  }
  if (typeof raw.description !== 'string') {
    throw registryInvalid(file, `bot '${id}' has a non-string description.`);
  }
  if (typeof raw.rolePrompt !== 'string') {
    throw registryInvalid(file, `bot '${id}' has a non-string rolePrompt.`);
  }
  if (typeof raw.isDefault !== 'boolean') {
    throw registryInvalid(file, `bot '${id}' has a non-boolean isDefault.`);
  }
  if (typeof raw.archived !== 'boolean') {
    throw registryInvalid(file, `bot '${id}' has a non-boolean archived.`);
  }
  if (typeof raw.storageProfileId !== 'string' || !isBotId(raw.storageProfileId)) {
    throw registryInvalid(file, `bot '${id}' has an invalid storageProfileId.`);
  }
  if (raw.workspacePath != null && !absoluteWorkspace(raw.workspacePath)) {
    throw registryInvalid(file, `bot '${id}' has an invalid workspacePath.`);
  }
  let model;
  try {
    model = normalizeStoredModel(raw.model);
  } catch (error) {
    throw registryInvalid(file, `bot '${id}' has an invalid model: ${error.message}`, error);
  }
  if (raw.avatar !== undefined && raw.avatar !== null && typeof raw.avatar !== 'string') {
    throw registryInvalid(file, `bot '${id}' has a non-string avatar.`);
  }
  const avatar = sanitizeAvatar(raw.avatar);
  const source = normalizeSourceShape(raw.source, file);
  const createdAt = normalizeTimestamp(raw.createdAt);
  const updatedAt = normalizeTimestamp(raw.updatedAt);
  return {
    id,
    title: sanitizeSingleLine(raw.title, MAX_BOT_TITLE_CHARS),
    description: sanitizeMultiLine(raw.description, MAX_BOT_DESCRIPTION_CHARS),
    ...(avatar ? { avatar } : {}),
    model,
    isDefault: raw.isDefault,
    source,
    storageProfileId: raw.storageProfileId,
    ...(raw.workspacePath ? { workspacePath: raw.workspacePath } : {}),
    rolePrompt: sanitizeMultiLine(raw.rolePrompt, MAX_BOT_ROLE_PROMPT_CHARS),
    archived: raw.archived,
    ...(createdAt ? { createdAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

function absoluteWorkspace(value) {
  return typeof value === 'string' && !value.includes('\0') && path.isAbsolute(value);
}

export function resolveBotWorkspace(value) {
  try {
    if (absoluteWorkspace(value)) {
      const directory = fs.realpathSync(value);
      if (fs.statSync(directory).isDirectory()) return directory;
    }
  } catch { /* The selected folder can be renamed or removed. */ }
  throw new BotError(INVALID_ARGUMENT, '项目文件夹不可用，请重新选择。');
}

function parseRegistryText(text, file) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw registryInvalid(file, 'not valid JSON.', error);
  }
  if (!isPlainObject(parsed)) {
    throw registryInvalid(file, 'the root must be an object.');
  }
  if (parsed.schemaVersion !== BOT_REGISTRY_SCHEMA_VERSION) {
    throw registryInvalid(
      file,
      `unsupported schemaVersion ${JSON.stringify(parsed.schemaVersion)}; ` +
        `expected ${BOT_REGISTRY_SCHEMA_VERSION}.`
    );
  }
  if (!Array.isArray(parsed.bots)) {
    throw registryInvalid(file, '`bots` must be an array.');
  }
  const seen = new Set();
  return parsed.bots.map((entry, index) => normalizeStoredBot(entry, file, index, seen));
}

function serializeRegistry(bots, file) {
  try {
    return `${JSON.stringify({ schemaVersion: BOT_REGISTRY_SCHEMA_VERSION, bots }, null, 2)}\n`;
  } catch (error) {
    throw registryInvalid(file, `cannot serialize registry: ${error.message}`, error);
  }
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

/**
 * Build an independent bot store backed by `bots.json`.
 *
 * @param {{
 *   profileRegistry: {
 *     list: () => Array<object>,
 *     resolve: (id?: string|null) => object,
 *     exists?: (id?: string|null) => boolean,
 *   },
 *   registryFile?: string|(() => string),
 *   getLegacyRoomMemberIds?: () => Set<string>|Iterable<string>,
 *   canUseConnection?: (agentId: string) => boolean,
 *   connectionTaskOnly?: (agentId: string) => boolean,
 *   now?: () => number|Date,
 *   stateDirFor?: (profile: object) => string,
 * }} options
 */
export function createBotStore(options = {}) {
  if (!isPlainObject(options)) {
    throw new BotError(
      INVALID_ARGUMENT,
      'createBotStore(options) requires an object: ' +
        '{ profileRegistry, registryFile?, getLegacyRoomMemberIds?, ' +
        'canUseConnection?, now?, stateDirFor? }.'
    );
  }
  const { profileRegistry } = options;
  if (
    !profileRegistry ||
    (typeof profileRegistry !== 'object' && typeof profileRegistry !== 'function') ||
    typeof profileRegistry.list !== 'function' ||
    typeof profileRegistry.resolve !== 'function'
  ) {
    throw new BotError(
      INVALID_ARGUMENT,
      'createBotStore requires a ProfileRegistry with list/resolve.'
    );
  }

  const now = typeof options.now === 'function' ? options.now : Date.now;
  const getLegacyRoomMemberIds =
    typeof options.getLegacyRoomMemberIds === 'function'
      ? options.getLegacyRoomMemberIds
      : null;
  const canUseConnection =
    typeof options.canUseConnection === 'function' ? options.canUseConnection : null;
  const connectionTaskOnly = options.connectionTaskOnly ?? (() => false);
  const stateDirResolver =
    typeof options.stateDirFor === 'function'
      ? options.stateDirFor
      : (profile) => profile.stateDir;

  function resolveProfileArg(profileOrId) {
    if (typeof profileOrId === 'string' || profileOrId === undefined || profileOrId === null) {
      return profileRegistry.resolve(profileOrId);
    }
    return profileOrId;
  }

  function stateDirFor(profileOrId) {
    const profile = resolveProfileArg(profileOrId);
    if (!isPlainObject(profile)) {
      throw new BotError(INVALID_ARGUMENT, 'stateDirFor requires a ProfileContext or profile id.');
    }
    let dir;
    try {
      dir = stateDirResolver(profile);
    } catch (error) {
      throw new BotError(
        INVALID_ARGUMENT,
        `stateDirFor failed for bot '${profile.id}': ${error.message}`,
        { profileId: profile.id, cause: error }
      );
    }
    if (typeof dir !== 'string' || !dir.trim() || !path.isAbsolute(dir)) {
      throw new BotError(
        INVALID_ARGUMENT,
        `stateDirFor('${profile.id}') must return an absolute path; received ${JSON.stringify(dir)}.`
      );
    }
    return path.resolve(dir);
  }

  function safeResolveProfile(id) {
    try {
      return profileRegistry.resolve(id);
    } catch {
      return null;
    }
  }

  function profileExists(id) {
    if (typeof profileRegistry.exists === 'function') {
      try {
        return profileRegistry.exists(id) === true;
      } catch {
        return false;
      }
    }
    return Boolean(safeResolveProfile(id));
  }

  function registryFile() {
    if (typeof options.registryFile === 'function') {
      const value = options.registryFile();
      if (typeof value !== 'string' || !value.trim()) {
        throw new BotError(
          INVALID_ARGUMENT,
          'registryFile() must return a non-empty path string.'
        );
      }
      return path.resolve(value);
    }
    if (options.registryFile !== undefined) {
      if (typeof options.registryFile !== 'string' || !options.registryFile.trim()) {
        throw new BotError(INVALID_ARGUMENT, 'registryFile must be a non-empty path string.');
      }
      return path.resolve(options.registryFile);
    }
    const defaultProfile = profileRegistry.resolve(DEFAULT_PROFILE_ID);
    return path.join(stateDirFor(defaultProfile), BOT_REGISTRY_FILE);
  }

  function persistRegistry(file, bots) {
    const text = serializeRegistry(bots, file);
    try {
      writeFileAtomic(file, text);
    } catch (error) {
      throw new BotError(
        BOT_REGISTRY_WRITE_FAILED,
        `Cannot write bot registry at ${file}: ${error.message}`,
        { path: file, cause: error }
      );
    }
  }

  function readRegistryState() {
    const file = registryFile();
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') {
        const bots = migrateLegacyBots();
        persistRegistry(file, bots);
        return { file, bots };
      }
      throw registryInvalid(file, `cannot read file: ${error.message}`, error);
    }
    return { file, bots: parseRegistryText(text, file) };
  }

  function legacyMemberIds() {
    if (!getLegacyRoomMemberIds) return new Set();
    let value;
    try {
      value = getLegacyRoomMemberIds();
    } catch {
      return new Set();
    }
    if (value instanceof Set) return new Set(value);
    if (Array.isArray(value)) return new Set(value);
    if (value && typeof value !== 'string' && typeof value[Symbol.iterator] === 'function') {
      try {
        return new Set(value);
      } catch {
        return new Set();
      }
    }
    return new Set();
  }

  function hasUsedLegacyChat(profile) {
    let dir;
    try {
      dir = stateDirFor(profile);
    } catch {
      return false;
    }
    let state;
    try {
      state = JSON.parse(fs.readFileSync(path.join(dir, 'conversations.json'), 'utf8'));
    } catch {
      return false;
    }
    if (!isPlainObject(state) || !Array.isArray(state.sessions)) return false;
    const sessionId = `bot-${profile.id}`;
    const session = state.sessions.find((item) => isPlainObject(item) && item.id === sessionId);
    return Boolean(
      session && Array.isArray(session.messages) && session.messages.length > 0
    );
  }

  function legacyEntry(id, info, context, memberIds, nowIso) {
    const isDefault = id === DEFAULT_PROFILE_ID;
    const home = context && typeof context.home === 'string'
      ? context.home
      : isPlainObject(info) && typeof info.home === 'string'
        ? info.home
        : null;
    const explicit = hasMetadataFile(home);
    const usedChat = context ? hasUsedLegacyChat(context) : false;
    const member = memberIds.has(id);
    if (!isDefault && !explicit && !usedChat && !member) return null;

    const raw = explicit ? readRawMetadata(home) : null;
    const title =
      raw && typeof raw.title === 'string'
        ? sanitizeSingleLine(raw.title, MAX_BOT_TITLE_CHARS)
        : '';
    const description =
      raw && typeof raw.description === 'string'
        ? sanitizeMultiLine(raw.description, MAX_BOT_DESCRIPTION_CHARS)
        : '';
    const profileDescription =
      isPlainObject(info) && typeof info.description === 'string' ? info.description : '';
    const rolePrompt =
      raw && typeof raw.rolePrompt === 'string'
        ? sanitizeMultiLine(raw.rolePrompt, MAX_BOT_ROLE_PROMPT_CHARS)
        : '';
    const avatar = raw ? sanitizeAvatar(raw.avatar) : null;
    const createdAt =
      (raw && normalizeTimestamp(raw.createdAt)) ||
      (isPlainObject(info) && normalizeTimestamp(info.createdAt)) ||
      nowIso;
    const updatedAt = (raw && normalizeTimestamp(raw.updatedAt)) || createdAt;
    return {
      id,
      title: title || id,
      description: description || profileDescription,
      ...(avatar ? { avatar } : {}),
      model: isPlainObject(info) && info.model !== undefined ? info.model : null,
      isDefault,
      source: { kind: 'profile', profileId: id },
      storageProfileId: id,
      rolePrompt,
      archived: false,
      createdAt,
      updatedAt,
    };
  }

  function migrateLegacyBots() {
    let listed;
    try {
      listed = profileRegistry.list();
    } catch (error) {
      throw new BotError(
        BOT_REGISTRY_INVALID,
        `Cannot migrate bots because profiles could not be listed: ${error.message}`,
        { cause: error }
      );
    }
    if (!Array.isArray(listed)) {
      throw new BotError(BOT_REGISTRY_INVALID, 'ProfileRegistry.list() must return an array.');
    }

    const infoById = new Map();
    for (const info of listed) {
      if (!isPlainObject(info) || !isBotId(info.id) || infoById.has(info.id)) continue;
      infoById.set(info.id, info);
    }
    if (!infoById.has(DEFAULT_PROFILE_ID)) {
      const defaultContext = safeResolveProfile(DEFAULT_PROFILE_ID);
      if (defaultContext) {
        infoById.set(DEFAULT_PROFILE_ID, {
          id: DEFAULT_PROFILE_ID,
          isDefault: true,
          home: defaultContext.home,
          description: '',
          model: null,
          createdAt: null,
        });
      }
    }

    const memberIds = legacyMemberIds();
    for (const memberId of memberIds) {
      if (!isBotId(memberId) || infoById.has(memberId)) continue;
      // The room-member snapshot is itself evidence of a legacy bot identity.
      // Keep the entry even when its Profile has since been deleted; it stays
      // readable with ready=false and becomes ready again if the Profile is
      // restored.
      const context = safeResolveProfile(memberId);
      infoById.set(memberId, {
        id: memberId,
        isDefault: memberId === DEFAULT_PROFILE_ID,
        home: context && typeof context.home === 'string' ? context.home : null,
        description: '',
        model: null,
        createdAt: null,
      });
    }

    const orderedIds = [];
    if (infoById.has(DEFAULT_PROFILE_ID)) orderedIds.push(DEFAULT_PROFILE_ID);
    for (const id of infoById.keys()) {
      if (id !== DEFAULT_PROFILE_ID) orderedIds.push(id);
    }

    const nowIso = new Date(resolveNow(now)).toISOString();
    const bots = [];
    for (const id of orderedIds) {
      const info = infoById.get(id);
      const context = safeResolveProfile(id);
      const entry = legacyEntry(id, info, context, memberIds, nowIso);
      if (entry) bots.push(entry);
    }
    return bots;
  }

  function connectionReady(agentId) {
    if (!canUseConnection) return false; // unverifiable external ref
    try {
      return canUseConnection(agentId) === true;
    } catch {
      return false;
    }
  }

  function computeReady(entry) {
    if (entry.archived) return false;
    if (!profileExists(entry.storageProfileId)) return false;
    if (entry.source.kind === 'profile') return profileExists(entry.source.profileId);
    return connectionReady(entry.source.agentId);
  }

  function toBot(entry) {
    const bot = {
      id: entry.id,
      title: entry.title || entry.id,
      description: entry.description || '',
    };
    if (entry.avatar) bot.avatar = entry.avatar;
    bot.model = entry.model ?? null;
    bot.isDefault = Boolean(entry.isDefault);
    bot.source = entry.source.kind === 'profile'
      ? { kind: 'profile', profileId: entry.source.profileId }
      : { kind: 'external', agentId: entry.source.agentId };
    bot.storageProfileId = entry.storageProfileId;
    bot.rolePrompt = entry.rolePrompt || '';
    bot.archived = Boolean(entry.archived);
    bot.ready = computeReady(entry);
    if (entry.workspacePath) bot.workspacePath = entry.workspacePath;
    if (bot.ready && entry.source.kind === 'external' && connectionTaskOnly(entry.source.agentId)) bot.taskOnly = true;
    return bot;
  }

  function listBots() {
    return readRegistryState().bots.map(toBot);
  }

  function getBot(id) {
    const botId = assertBotId(id);
    const entry = readRegistryState().bots.find((bot) => bot.id === botId);
    if (!entry) {
      throw new BotError(BOT_NOT_FOUND, `Bot '${botId}' does not exist.`, { botId });
    }
    return toBot(entry);
  }

  function normalizeSourceInput(input) {
    let source = input.source;
    if (source === undefined && typeof input.profileId === 'string') {
      source = { kind: 'profile', profileId: input.profileId };
    }
    if (!isPlainObject(source)) {
      throw new BotError(
        INVALID_ARGUMENT,
        'createBot({ source }) is required: { kind: "profile", profileId } or ' +
          '{ kind: "external", agentId }.'
      );
    }
    if (source.kind === 'profile') {
      const profileId = source.profileId;
      if (typeof profileId !== 'string') {
        throw new BotError(INVALID_ARGUMENT, 'Profile source requires a string `profileId`.');
      }
      assertBotId(profileId);
      return { kind: 'profile', profileId };
    }
    if (source.kind === 'external') {
      if (typeof source.agentId !== 'string') {
        throw new BotError(INVALID_ARGUMENT, 'External source requires a string `agentId`.');
      }
      const agentId = source.agentId.trim();
      if (
        !agentId ||
        agentId.length > MAX_EXTERNAL_AGENT_ID_CHARS ||
        /[\u0000-\u001F\u007F]/.test(agentId)
      ) {
        throw new BotError(
          INVALID_ARGUMENT,
          'External source `agentId` must be a non-empty, control-free string.'
        );
      }
      return { kind: 'external', agentId };
    }
    throw new BotError(
      INVALID_ARGUMENT,
      `Unsupported bot source kind ${JSON.stringify(source.kind)}.`
    );
  }

  function resolveStorageProfileId(source, input) {
    if (source.kind === 'profile') {
      if (
        input.storageProfileId !== undefined &&
        input.storageProfileId !== null &&
        input.storageProfileId !== source.profileId
      ) {
        throw new BotError(
          INVALID_ARGUMENT,
          'Profile-sourced bots store under their selected profile; storageProfileId is derived.'
        );
      }
      return source.profileId;
    }

    const owners = [];
    if (input.ownerProfileId !== undefined && input.ownerProfileId !== null) {
      owners.push(input.ownerProfileId);
    }
    if (input.storageProfileId !== undefined && input.storageProfileId !== null) {
      owners.push(input.storageProfileId);
    }
    if (owners.length === 0) {
      throw new BotError(
        INVALID_ARGUMENT,
        'External bots require `ownerProfileId` (the Profile that stores the bot).'
      );
    }
    if (owners.some((owner) => owner !== owners[0])) {
      throw new BotError(
        INVALID_ARGUMENT,
        'ownerProfileId and storageProfileId must match when both are provided.'
      );
    }
    const owner = owners[0];
    if (typeof owner !== 'string') {
      throw new BotError(INVALID_ARGUMENT, 'ownerProfileId must be a profile id string.');
    }
    assertBotId(owner);
    return owner;
  }

  function validateSourceAvailability(source, storageProfileId) {
    if (source.kind === 'profile') {
      if (!profileExists(source.profileId)) {
        throw new BotError(
          SOURCE_NOT_FOUND,
          `Source profile '${source.profileId}' does not exist.`,
          { profileId: source.profileId }
        );
      }
    } else if (canUseConnection) {
      let allowed;
      try {
        allowed = canUseConnection(source.agentId);
      } catch (error) {
        throw new BotError(
          SOURCE_NOT_FOUND,
          `Cannot use external connection '${source.agentId}': ${error.message}`,
          { agentId: source.agentId, cause: error }
        );
      }
      if (allowed !== true) {
        throw new BotError(
          SOURCE_NOT_FOUND,
          `External connection '${source.agentId}' is unavailable.`,
          { agentId: source.agentId }
        );
      }
    }
    if (!profileExists(storageProfileId)) {
      throw new BotError(
        SOURCE_NOT_FOUND,
        `Storage profile '${storageProfileId}' does not exist.`,
        { profileId: storageProfileId }
      );
    }
  }

  function normalizeTitle(value, field) {
    if (value === undefined || value === null) return '';
    if (typeof value !== 'string') {
      throw new BotError(INVALID_ARGUMENT, `${field} must be a string.`);
    }
    return sanitizeSingleLine(value, MAX_BOT_TITLE_CHARS);
  }

  function normalizeDescription(value) {
    if (value === undefined || value === null) return '';
    if (typeof value !== 'string') {
      throw new BotError(INVALID_ARGUMENT, 'Bot description must be a string.');
    }
    return sanitizeMultiLine(value, MAX_BOT_DESCRIPTION_CHARS);
  }

  function normalizeRolePrompt(value) {
    if (value === undefined || value === null) return '';
    if (typeof value !== 'string') {
      throw new BotError(INVALID_ARGUMENT, 'Bot rolePrompt must be a string.');
    }
    return sanitizeMultiLine(value, MAX_BOT_ROLE_PROMPT_CHARS);
  }

  function createBot(input) {
    if (!isPlainObject(input)) {
      throw new BotError(
        INVALID_ARGUMENT,
        'createBot() requires an object: { id, source, title?, description?, model? }.'
      );
    }
    const id = assertBotId(input.id);
    if (id === DEFAULT_PROFILE_ID) {
      throw new ProfileError(
        PROFILE_ERROR_CODES.DEFAULT_PROFILE_IMMUTABLE,
        "Cannot create a bot named 'default' - it is the built-in profile.",
        { profileId: id }
      );
    }

    const source = normalizeSourceInput(input);
    const storageProfileId = resolveStorageProfileId(source, input);
    const title = normalizeTitle(input.title, 'Bot title');
    const description = normalizeDescription(input.description);
    const rolePrompt = normalizeRolePrompt(input.rolePrompt);
    const avatar = sanitizeAvatar(input.avatar);
    const model =
      input.model === undefined ? null : normalizeModelInput(input.model);

    validateSourceAvailability(source, storageProfileId);

    const { file, bots } = readRegistryState();
    if (bots.some((bot) => bot.id === id)) {
      throw new BotError(BOT_EXISTS, `Bot '${id}' already exists.`, { botId: id });
    }

    const nowIso = new Date(resolveNow(now)).toISOString();
    const entry = {
      id,
      title,
      description,
      ...(avatar ? { avatar } : {}),
      model,
      isDefault: false,
      source,
      storageProfileId,
      rolePrompt,
      archived: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    bots.push(entry);
    persistRegistry(file, bots);
    return toBot(entry);
  }

  function sameSource(a, b) {
    if (a.kind !== b.kind) return false;
    return a.kind === 'profile'
      ? a.profileId === b.profileId
      : a.agentId === b.agentId;
  }

  function updateBot(id, input) {
    const botId = assertBotId(id);
    if (!isPlainObject(input)) {
      throw new BotError(INVALID_ARGUMENT, 'updateBot() requires an object.');
    }
    const { file, bots } = readRegistryState();
    const entry = bots.find((bot) => bot.id === botId);
    if (!entry) {
      throw new BotError(BOT_NOT_FOUND, `Bot '${botId}' does not exist.`, { botId });
    }

    if (input.id !== undefined && input.id !== botId) {
      throw new BotError(IMMUTABLE_FIELD, 'Bot id is immutable.', { botId });
    }
    if (input.source !== undefined) {
      const candidate = normalizeSourceInput({ source: input.source });
      if (!sameSource(candidate, entry.source)) {
        throw new BotError(IMMUTABLE_FIELD, 'Bot source is immutable.', { botId });
      }
    }
    if (
      input.storageProfileId !== undefined &&
      input.storageProfileId !== entry.storageProfileId
    ) {
      throw new BotError(IMMUTABLE_FIELD, 'Bot storage profile is immutable.', { botId });
    }
    if (
      input.ownerProfileId !== undefined &&
      input.ownerProfileId !== entry.storageProfileId
    ) {
      throw new BotError(IMMUTABLE_FIELD, 'Bot storage profile is immutable.', { botId });
    }
    if (
      input.isDefault !== undefined &&
      Boolean(input.isDefault) !== entry.isDefault
    ) {
      throw new BotError(IMMUTABLE_FIELD, 'Bot isDefault is immutable.', { botId });
    }

    if (input.title !== undefined) {
      entry.title = normalizeTitle(input.title, 'Bot title');
    }
    if (input.description !== undefined) {
      entry.description = normalizeDescription(input.description);
    }
    if (input.rolePrompt !== undefined) {
      entry.rolePrompt = normalizeRolePrompt(input.rolePrompt);
    }
    if (input.model !== undefined) {
      entry.model = normalizeModelInput(input.model);
    }
    if (input.avatar !== undefined) {
      const avatar = sanitizeAvatar(input.avatar);
      if (avatar) entry.avatar = avatar;
      else delete entry.avatar;
    }
    if (input.archived !== undefined) {
      if (typeof input.archived !== 'boolean') {
        throw new BotError(INVALID_ARGUMENT, 'Bot archived must be a boolean.');
      }
      entry.archived = input.archived;
    }
    if (input.workspacePath === null) delete entry.workspacePath;
    else if (input.workspacePath !== undefined) entry.workspacePath = resolveBotWorkspace(input.workspacePath);

    entry.updatedAt = new Date(resolveNow(now)).toISOString();
    persistRegistry(file, bots);
    return toBot(entry);
  }

  function removeBot(id, removeOptions) {
    const botId = assertBotId(id);
    if (!isPlainObject(removeOptions) || removeOptions.confirm !== botId) {
      throw new BotError(
        CONFIRMATION_REQUIRED,
        `Refusing to archive bot '${botId}': pass { confirm: ${JSON.stringify(botId)} } to confirm.`,
        { botId }
      );
    }
    const { file, bots } = readRegistryState();
    const entry = bots.find((bot) => bot.id === botId);
    if (!entry) {
      throw new BotError(BOT_NOT_FOUND, `Bot '${botId}' does not exist.`, { botId });
    }
    if (!entry.archived) {
      entry.archived = true;
      entry.updatedAt = new Date(resolveNow(now)).toISOString();
      persistRegistry(file, bots);
    }
    // Archiving never removes the Profile, its bot.json, or its chat sessions.
    return true;
  }

  function existsBot(id) {
    if (typeof id !== 'string' || !PROFILE_ID_RE.test(id)) return false;
    return readRegistryState().bots.some((bot) => bot.id === id && !bot.archived);
  }

  /**
   * Permanently drop archived identities that store their transcripts in a
   * Profile that is being deleted. Live identities are never touched: callers
   * must surface those as blockers before calling this.
   *
   * The registry update is one atomic write. `restore()` puts the previous
   * registry back if the subsequent Profile removal fails, so a failed delete
   * does not silently lose archived identities.
   *
   * @param {string} profileId
   * @returns {{profileId:string, removed:Array<{id:string,title:string,archived:true}>,
   *            live:Array<{id:string,title:string}>, restore:(()=>void)|null}}
   */
  function purgeArchivedBotsForProfile(profileId) {
    if (typeof profileId !== 'string' || !PROFILE_ID_RE.test(profileId)) {
      throw new BotError(
        INVALID_ARGUMENT,
        'purgeArchivedBotsForProfile() requires a valid profile id.'
      );
    }
    const { file, bots } = readRegistryState();
    const matching = bots.filter((bot) => bot.storageProfileId === profileId);
    const removed = matching.filter((bot) => bot.archived);
    const live = matching.filter((bot) => !bot.archived);
    if (!removed.length) {
      return {
        profileId,
        removed: [],
        live: live.map((bot) => ({ id: bot.id, title: bot.title || bot.id })),
        restore: null,
      };
    }

    const removedIds = new Set(removed.map((bot) => bot.id));
    const remaining = bots.filter((bot) => !removedIds.has(bot.id));
    // Keep the exact previous bytes for rollback. A legacy migration may have
    // just created the file, so fall back to the canonical serialization.
    let previousText;
    try {
      previousText = fs.readFileSync(file, 'utf8');
    } catch {
      previousText = serializeRegistry(bots, file);
    }
    persistRegistry(file, remaining);
    return {
      profileId,
      removed: removed.map((bot) => ({
        id: bot.id,
        title: bot.title || bot.id,
        archived: true,
      })),
      live: live.map((bot) => ({ id: bot.id, title: bot.title || bot.id })),
      restore() {
        try {
          writeFileAtomic(file, previousText);
        } catch (error) {
          throw new BotError(
            BOT_REGISTRY_WRITE_FAILED,
            `Cannot restore bot registry at ${file}: ${error.message}`,
            { path: file, cause: error }
          );
        }
      },
    };
  }

  /**
   * Legacy metadata bridge: keeps `<profile.home>/bot.json` writable and mirrors
   * the legacy same-id bot entry so older PATCH callers keep working.
   */
  function writeStoreBotMetadata(profileOrId, meta) {
    const profile = resolveProfileArg(profileOrId);
    const { file, bots } = readRegistryState();
    const result = writeBotMetadata(profile, meta, { now });
    const entry = bots.find((bot) => bot.id === profile.id);
    if (entry) {
      entry.title = result.title;
      entry.description = result.description;
      if (result.avatar) entry.avatar = result.avatar;
      else delete entry.avatar;
      entry.updatedAt = result.updatedAt;
      persistRegistry(file, bots);
    }
    return result;
  }

  return Object.freeze({
    listBots,
    getBot,
    createBot,
    updateBot,
    removeBot,
    purgeArchivedBotsForProfile,
    existsBot,
    canonicalChat,
    readBotMetadata: (profileOrId) => readBotMetadata(resolveProfileArg(profileOrId)),
    writeBotMetadata: writeStoreBotMetadata,
    stateDirFor,
  });
}
