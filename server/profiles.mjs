// Cortex profile registry (WP-2a).
//
// Behavior is informed by Hermes Agent (MIT), hermes_cli/profiles.py and
// website/docs/user-guide/profiles.md: one home per profile, strict profile ids,
// identity markers instead of ghost directories, tombstones before removal, and a
// single-writer lock. The implementation is a clean rewrite for Cortex's Node/ESM
// layout; no Python code was copied.
//
// Contract: docs/AGENT-REFORM-WIRING.md section 1.
// Profile isolation is NOT a sandbox. Path boundaries for tools are a separate
// security concern.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_PROFILE_ID = 'default';

/** Strict on-disk profile id: lowercase, 1-64 chars, no path separators. */
export const PROFILE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** Tombstone written before a profile directory is removed. */
export const TOMBSTONE_FILE = '.deleted';

/** Single-writer lock file inside a profile's agent directory. */
export const LOCK_FILE = 'engine.lock';

/**
 * Identity markers that make a named profile visible. Cortex stores
 * auth/models/SYSTEM.md under agentDir, while hand-made or migrated profiles may
 * keep config/profile markers at the home root, so both locations are accepted.
 */
const IDENTITY_SUBPATHS = Object.freeze([
  'profile.json',
  'config.json',
  'agent/config.json',
  'auth.json',
  'agent/auth.json',
  'SYSTEM.md',
  'agent/SYSTEM.md',
]);

// A malformed/fresh lock may be mid-write; only treat it as stale after this
// grace period. Valid locks are classified by PID liveness instead.
const MALFORMED_LOCK_GRACE_MS = 2000;
const LOCK_ACQUIRE_ATTEMPTS = 4;
const DEFAULT_ROOT_DIR = path.join(os.homedir(), '.cortex');

export const PROFILE_ERROR_CODES = Object.freeze({
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  INVALID_PROFILE_ID: 'INVALID_PROFILE_ID',
  DEFAULT_PROFILE_IMMUTABLE: 'DEFAULT_PROFILE_IMMUTABLE',
  PROFILE_EXISTS: 'PROFILE_EXISTS',
  PROFILE_NOT_FOUND: 'PROFILE_NOT_FOUND',
  PROFILE_DIR_CONFLICT: 'PROFILE_DIR_CONFLICT',
  CONFIRMATION_REQUIRED: 'CONFIRMATION_REQUIRED',
  PROFILE_CREATE_FAILED: 'PROFILE_CREATE_FAILED',
  PROFILE_REMOVE_FAILED: 'PROFILE_REMOVE_FAILED',
  PROFILE_LIST_FAILED: 'PROFILE_LIST_FAILED',
  PROFILE_LOCKED: 'PROFILE_LOCKED',
  PROFILE_LOCK_OWNED_BY_OTHER: 'PROFILE_LOCK_OWNED_BY_OTHER',
  PROFILE_LOCK_FAILED: 'PROFILE_LOCK_FAILED',
});

const {
  INVALID_ARGUMENT,
  INVALID_PROFILE_ID,
  DEFAULT_PROFILE_IMMUTABLE,
  PROFILE_EXISTS,
  PROFILE_NOT_FOUND,
  PROFILE_DIR_CONFLICT,
  CONFIRMATION_REQUIRED,
  PROFILE_CREATE_FAILED,
  PROFILE_REMOVE_FAILED,
  PROFILE_LIST_FAILED,
  PROFILE_LOCKED,
  PROFILE_LOCK_OWNED_BY_OTHER,
  PROFILE_LOCK_FAILED,
} = PROFILE_ERROR_CODES;

/**
 * Typed profile error. `code` is stable for callers and tests; the message is for
 * humans and may carry the offending id/path.
 */
export class ProfileError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{profileId?: string, path?: string, ownerPid?: number|null,
   *          acquiredAt?: string|null, cause?: Error}} [details]
   */
  constructor(code, message, details = {}) {
    super(message, details.cause ? { cause: details.cause } : undefined);
    this.name = 'ProfileError';
    this.code = code;
    if (details.profileId !== undefined) this.profileId = details.profileId;
    if (details.path !== undefined) this.path = details.path;
    if (details.ownerPid !== undefined) this.ownerPid = details.ownerPid;
    if (details.acquiredAt !== undefined) this.acquiredAt = details.acquiredAt;
  }
}

/** Typed single-writer lock error. */
export class ProfileLockError extends ProfileError {
  constructor(code, message, details = {}) {
    super(code, message, details);
    this.name = 'ProfileLockError';
  }
}

// ---------------------------------------------------------------------------
// Small filesystem helpers
// ---------------------------------------------------------------------------

let uniqueCounter = 0;

function uniqueSuffix() {
  uniqueCounter = (uniqueCounter + 1) % 1_000_000_000;
  return `${process.pid}-${Date.now()}-${uniqueCounter}-${Math.random()
    .toString(16)
    .slice(2, 10)}`;
}

function serializeJson(value, label) {
  try {
    return `${JSON.stringify(value, null, 2)}\n`;
  } catch (error) {
    throw new ProfileError(
      INVALID_ARGUMENT,
      `${label} must be JSON-serializable: ${error.message}`,
      { cause: error }
    );
  }
}

function lstatSafe(target) {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

function isFile(target) {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

function isTombstoned(home) {
  return lstatSafe(path.join(home, TOMBSTONE_FILE)) !== null;
}

function readJsonSafe(target) {
  try {
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : null;
  } catch {
    // Metadata is advisory for listing; a corrupt file must not hide a profile
    // or break profile enumeration.
    return null;
  }
}

/**
 * Atomic JSON/text write: write a private temp file in the same directory, fsync,
 * then rename over the destination. A crash never leaves a truncated target.
 */
function writeFileAtomic(target, text, mode = 0o600) {
  const dir = path.dirname(target);
  const tmp = path.join(dir, `.${path.basename(target)}.tmp-${uniqueSuffix()}`);
  let fd;
  try {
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
      // temp file may not have been created
    }
    throw error;
  }
}

function resolveRootDir(rootDir) {
  if (rootDir === undefined || rootDir === null) return DEFAULT_ROOT_DIR;
  if (typeof rootDir !== 'string' || rootDir.trim() === '') {
    throw new ProfileError(
      INVALID_ARGUMENT,
      'createProfileRegistry({ rootDir }) requires a non-empty directory path.'
    );
  }
  return path.resolve(rootDir);
}

function assertValidProfileId(id) {
  if (typeof id !== 'string') {
    throw new ProfileError(
      INVALID_PROFILE_ID,
      `Profile id must be a string; received ${id === null ? 'null' : typeof id}.`
    );
  }
  if (id.includes('/') || id.includes('\\') || id.includes('\0')) {
    throw new ProfileError(
      INVALID_PROFILE_ID,
      `Profile id ${JSON.stringify(id)} must not contain path separators or NUL bytes.`
    );
  }
  if (id === '.' || id === '..' || id.split(/[\\/]/).includes('..')) {
    throw new ProfileError(
      INVALID_PROFILE_ID,
      `Profile id ${JSON.stringify(id)} must not contain traversal segments.`
    );
  }
  if (!PROFILE_ID_RE.test(id)) {
    throw new ProfileError(
      INVALID_PROFILE_ID,
      `Invalid profile id ${JSON.stringify(id)}: use lowercase letters, numbers, '.', '_' or '-', ` +
        'starting with a letter or number, up to 64 characters.'
    );
  }
  return id;
}

function assertSafeNamedHome(profilesRoot, home, id) {
  const rel = path.relative(profilesRoot, home);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new ProfileError(
      INVALID_PROFILE_ID,
      `Profile id ${JSON.stringify(id)} escapes the profiles root.`
    );
  }
  return home;
}

function namedProfileHasIdentity(home) {
  return IDENTITY_SUBPATHS.some((rel) => isFile(path.join(home, rel)));
}

function namedProfileIsLive(home) {
  const stat = lstatSafe(home);
  return Boolean(
    stat &&
      stat.isDirectory() &&
      !stat.isSymbolicLink() &&
      !isTombstoned(home) &&
      namedProfileHasIdentity(home)
  );
}

// ---------------------------------------------------------------------------
// Profile contexts
// ---------------------------------------------------------------------------

/** @typedef {ReturnType<typeof buildDefaultContext>} ProfileContext */

function buildDefaultContext(rootDir) {
  const home = rootDir;
  const agentDir = path.join(home, 'agent');
  return {
    id: DEFAULT_PROFILE_ID,
    home,
    agentDir,
    sessionDir: path.join(home, 'sessions'),
    memoryDir: path.join(home, 'memories'),
    skillsDir: path.join(agentDir, 'skills'),
    stateDir: home,
    authPath: path.join(agentDir, 'auth.json'),
    modelsPath: path.join(agentDir, 'models.json'),
    systemPath: path.join(agentDir, 'SYSTEM.md'),
    appendSystemPath: path.join(agentDir, 'APPEND_SYSTEM.md'),
    isDefault: true,
  };
}

function buildNamedContext(rootDir, id) {
  const home = path.join(rootDir, 'profiles', id);
  const agentDir = path.join(home, 'agent');
  return {
    id,
    home,
    agentDir,
    sessionDir: path.join(home, 'sessions'),
    memoryDir: path.join(home, 'memories'),
    skillsDir: path.join(agentDir, 'skills'),
    stateDir: path.join(home, 'state'),
    authPath: path.join(agentDir, 'auth.json'),
    modelsPath: path.join(agentDir, 'models.json'),
    systemPath: path.join(agentDir, 'SYSTEM.md'),
    appendSystemPath: path.join(agentDir, 'APPEND_SYSTEM.md'),
    isDefault: false,
  };
}

/**
 * Presentation metadata for a profile. Only advisory fields are read; a corrupt
 * profile.json/config.json falls back to empty values.
 */
function readProfileMetadata(home) {
  const meta = readJsonSafe(path.join(home, 'profile.json')) || {};
  const rootConfig = readJsonSafe(path.join(home, 'config.json')) || {};
  const agentConfig = readJsonSafe(path.join(home, 'agent', 'config.json')) || {};
  return {
    name: typeof meta.name === 'string' ? meta.name.trim() : '',
    description:
      typeof meta.description === 'string' ? meta.description.trim() : '',
    model: modelLabel(agentConfig.model ?? rootConfig.model ?? meta.model),
    createdAt:
      typeof meta.createdAt === 'string' && meta.createdAt
        ? meta.createdAt
        : null,
  };
}

function modelLabel(value) {
  if (typeof value === 'string') return value.trim() || null;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of ['modelId', 'id', 'name']) {
      if (typeof value[key] === 'string' && value[key].trim()) {
        return value[key].trim();
      }
    }
  }
  return null;
}

function makeProfileInfo(ctx) {
  const meta = readProfileMetadata(ctx.home);
  return {
    id: ctx.id,
    name: meta.name,
    isDefault: ctx.isDefault,
    home: ctx.home,
    description: meta.description,
    model: meta.model,
    createdAt: meta.createdAt,
  };
}

/**
 * Remove a profile tree while keeping the tombstone in place until all user data
 * is gone. A plain recursive rm may delete `.deleted` first and then fail on a
 * locked/read-only child, which would leave a partially deleted tree visible
 * again. Here the tombstone is skipped during child removal and unlinked last.
 */
function removeProfileTree(home) {
  const tombstonePath = path.join(home, TOMBSTONE_FILE);
  for (const entry of fs.readdirSync(home, { withFileTypes: true })) {
    if (entry.name === TOMBSTONE_FILE) continue;
    const child = path.join(home, entry.name);
    if (entry.isSymbolicLink()) {
      // Never follow a profile-owned symlink out of the tree.
      fs.unlinkSync(child);
      continue;
    }
    fs.rmSync(child, {
      recursive: true,
      force: false,
      maxRetries: 3,
      retryDelay: 100,
    });
  }
  try {
    fs.unlinkSync(tombstonePath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  fs.rmdirSync(home);
}

function normalizeModel(model) {
  if (model === undefined || model === null) return null;
  if (typeof model === 'string') {
    const trimmed = model.trim();
    if (!trimmed) {
      throw new ProfileError(
        INVALID_ARGUMENT,
        'create({ model }) must be a non-empty string or a plain object.'
      );
    }
    return trimmed;
  }
  if (typeof model === 'object' && !Array.isArray(model)) {
    if (Object.keys(model).length === 0) {
      throw new ProfileError(
        INVALID_ARGUMENT,
        'create({ model }) object must not be empty.'
      );
    }
    return model;
  }
  throw new ProfileError(
    INVALID_ARGUMENT,
    'create({ model }) must be a non-empty string or a plain object.'
  );
}

// ---------------------------------------------------------------------------
// Single-writer lock helpers
// ---------------------------------------------------------------------------

/**
 * Liveness probe used for stale-lock recovery.
 *
 * POSIX: signal 0 is a pure existence check (EPERM still means the PID exists).
 * Windows: libuv maps the same probe to a process handle check (ESRCH means gone).
 * If the probe itself fails for an unknown reason, fail closed and treat the PID
 * as alive so two writers can never silently share one profile.
 *
 * @param {number} pid
 * @returns {boolean}
 */
export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error && error.code === 'ESRCH') return false;
    if (error && error.code === 'EPERM') return true;
    return true;
  }
}

function assertLockContext(ctx) {
  if (!ctx || typeof ctx !== 'object') {
    throw new ProfileError(
      INVALID_ARGUMENT,
      'Profile lock helpers require a ProfileContext.'
    );
  }
  if (typeof ctx.agentDir !== 'string' || ctx.agentDir.trim() === '') {
    throw new ProfileError(
      INVALID_ARGUMENT,
      'ProfileContext.agentDir must be a non-empty path.'
    );
  }
  if (!path.isAbsolute(ctx.agentDir)) {
    throw new ProfileError(
      INVALID_ARGUMENT,
      `ProfileContext.agentDir must be absolute; received ${JSON.stringify(ctx.agentDir)}.`
    );
  }
  return path.join(ctx.agentDir, LOCK_FILE);
}

function assertPid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new ProfileError(
      INVALID_ARGUMENT,
      `Lock pid must be a positive integer; received ${String(pid)}.`
    );
  }
  return pid;
}

/**
 * @typedef {Object} LockRecord
 * @property {string} raw
 * @property {object|null} info
 * @property {fs.Stats} stat
 */

/** @returns {LockRecord|null} */
function readLockFile(lockPath) {
  let stat;
  try {
    stat = fs.statSync(lockPath);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw new ProfileLockError(
      PROFILE_LOCK_FAILED,
      `Cannot inspect profile lock ${lockPath}: ${error.message}`,
      { path: lockPath, cause: error }
    );
  }

  let raw = '';
  try {
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error.code !== 'EISDIR') {
      throw new ProfileLockError(
        PROFILE_LOCK_FAILED,
        `Cannot read profile lock ${lockPath}: ${error.message}`,
        { path: lockPath, cause: error }
      );
    }
    // A directory at engine.lock is unreadable, but stat carries its age so the
    // stale-lock policy can still give a deterministic answer.
  }

  let info = null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      info = parsed;
    }
  } catch {
    // malformed; age policy decides
  }
  return { raw, info, stat };
}

/** @returns {'live'|'stale'} */
function classifyLock(record) {
  const pid = record && record.info ? record.info.pid : undefined;
  if (Number.isInteger(pid) && pid > 0) {
    return isProcessAlive(pid) ? 'live' : 'stale';
  }
  const mtime =
    record && record.stat && Number.isFinite(record.stat.mtimeMs)
      ? record.stat.mtimeMs
      : 0;
  return Date.now() - mtime < MALFORMED_LOCK_GRACE_MS ? 'live' : 'stale';
}

function removeStaleLock(lockPath, record, profileId) {
  let current;
  try {
    current = readLockFile(lockPath);
  } catch {
    return false;
  }
  if (!current) return true;
  // Another process may have replaced the stale lock between inspection and
  // unlink. Only remove the exact file we classified.
  if (
    current.raw !== record.raw ||
    (current.stat.ino !== 0 &&
      record.stat.ino !== 0 &&
      current.stat.ino !== record.stat.ino)
  ) {
    return false;
  }
  try {
    fs.unlinkSync(lockPath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    throw new ProfileLockError(
      PROFILE_LOCK_FAILED,
      `Cannot remove stale profile lock ${lockPath}: ${error.message}`,
      { profileId, path: lockPath, cause: error }
    );
  }
}

/**
 * Acquire the exclusive engine lock for a profile.
 *
 * Uses O_EXCL (`wx`) so only one writer creates `<agentDir>/engine.lock`. A lock
 * whose PID is no longer alive is removed and acquisition is retried. A lock that
 * cannot be parsed is only treated as stale after a short grace period (it may be
 * another writer between open and write).
 *
 * @param {ProfileContext} ctx
 * @param {number} [pid] writer process id, defaults to process.pid
 * @returns {{pid:number,time:number,acquiredAt:string,profile:string|null,path:string}}
 * @throws {ProfileLockError} PROFILE_LOCKED when a live writer owns the profile
 */
export function acquireProfileLock(ctx, pid = process.pid) {
  const lockPath = assertLockContext(ctx);
  assertPid(pid);
  const profileId = typeof ctx.id === 'string' ? ctx.id : null;
  const info = {
    schemaVersion: 1,
    pid,
    time: Date.now(),
    acquiredAt: new Date().toISOString(),
    profile: profileId,
  };
  const text = serializeJson(info, 'profile lock');

  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new ProfileLockError(
      PROFILE_LOCK_FAILED,
      `Cannot create profile agent directory for ${lockPath}: ${error.message}`,
      { profileId, path: lockPath, cause: error }
    );
  }

  for (let attempt = 0; attempt < LOCK_ACQUIRE_ATTEMPTS; attempt += 1) {
    let fd;
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
    } catch (error) {
      if (error.code !== 'EEXIST') {
        throw new ProfileLockError(
          PROFILE_LOCK_FAILED,
          `Cannot create profile lock ${lockPath}: ${error.message}`,
          { profileId, path: lockPath, cause: error }
        );
      }
      const existing = readLockFile(lockPath);
      if (!existing) continue; // lock vanished; retry immediately
      if (classifyLock(existing) === 'live') {
        const ownerPid =
          existing.info && Number.isInteger(existing.info.pid)
            ? existing.info.pid
            : null;
        const acquiredAt =
          existing.info && typeof existing.info.acquiredAt === 'string'
            ? existing.info.acquiredAt
            : null;
        throw new ProfileLockError(
          PROFILE_LOCKED,
          ownerPid
            ? `Profile '${profileId}' is already locked by PID ${ownerPid}` +
                (acquiredAt ? ` since ${acquiredAt}` : '') +
                '. Another writer must release it first.'
            : `Profile '${profileId}' has a recent unreadable lock at ${lockPath}. ` +
                'Another writer may still be starting up.',
          { profileId, path: lockPath, ownerPid, acquiredAt }
        );
      }
      removeStaleLock(lockPath, existing, profileId);
      continue;
    }

    try {
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      return { ...info, path: lockPath };
    } catch (error) {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // best effort
        }
      }
      // We created this file, so clean up our own partial lock.
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // best effort
      }
      throw new ProfileLockError(
        PROFILE_LOCK_FAILED,
        `Cannot write profile lock ${lockPath}: ${error.message}`,
        { profileId, path: lockPath, cause: error }
      );
    }
  }

  throw new ProfileLockError(
    PROFILE_LOCKED,
    `Could not acquire profile lock ${lockPath} after ${LOCK_ACQUIRE_ATTEMPTS} attempts.`,
    { profileId, path: lockPath }
  );
}

/**
 * Release the engine lock for a profile.
 *
 * Only the owning PID (or a cleanup caller when the owner is provably dead) may
 * remove the lock. A live lock owned by a different PID is refused.
 *
 * @param {ProfileContext} ctx
 * @param {number} [pid]
 * @returns {boolean} true when a lock file was removed
 */
export function releaseProfileLock(ctx, pid = process.pid) {
  const lockPath = assertLockContext(ctx);
  assertPid(pid);
  const profileId = typeof ctx.id === 'string' ? ctx.id : null;
  const record = readLockFile(lockPath);
  if (!record) return false;

  const ownerPid =
    record.info && Number.isInteger(record.info.pid) ? record.info.pid : null;
  if (ownerPid !== null) {
    if (ownerPid !== pid && isProcessAlive(ownerPid)) {
      throw new ProfileLockError(
        PROFILE_LOCK_OWNED_BY_OTHER,
        `Profile '${profileId}' lock is owned by PID ${ownerPid}, not PID ${pid}.`,
        {
          profileId,
          path: lockPath,
          ownerPid,
          acquiredAt:
            typeof record.info.acquiredAt === 'string'
              ? record.info.acquiredAt
              : null,
        }
      );
    }
  } else if (classifyLock(record) === 'live') {
    throw new ProfileLockError(
      PROFILE_LOCKED,
      `Profile '${profileId}' has a recent unreadable lock at ${lockPath}; ` +
        'refusing to release it without a verifiable owner PID.',
      { profileId, path: lockPath }
    );
  }

  try {
    fs.unlinkSync(lockPath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw new ProfileLockError(
      PROFILE_LOCK_FAILED,
      `Cannot release profile lock ${lockPath}: ${error.message}`,
      { profileId, path: lockPath, cause: error }
    );
  }
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

/**
 * @param {{rootDir?: string}} [options]
 * @returns {{
 *   resolve: (id?: string|null) => ProfileContext,
 *   list: () => Array<{id:string,isDefault:boolean,home:string,description:string,model:string|null,createdAt:string|null}>,
 *   create: (options: {id:string,description?:string,model?:string|object}) => ProfileContext,
 *   remove: (id: string, options: {confirm: string}) => void,
 *   exists: (id?: string|null) => boolean
 * }}
 */
export function createProfileRegistry(options = {}) {
  if (
    options === null ||
    typeof options !== 'object' ||
    Array.isArray(options)
  ) {
    throw new ProfileError(
      INVALID_ARGUMENT,
      'createProfileRegistry(options) requires an object: { rootDir? }.'
    );
  }
  const resolvedRoot = resolveRootDir(options.rootDir);
  const profilesRoot = path.join(resolvedRoot, 'profiles');

  const defaultContext = () => buildDefaultContext(resolvedRoot);
  const namedContext = (id) => buildNamedContext(resolvedRoot, id);

  function namedHome(id) {
    assertValidProfileId(id);
    if (id === DEFAULT_PROFILE_ID) {
      throw new ProfileError(
        INVALID_PROFILE_ID,
        "'default' is reserved for the built-in profile."
      );
    }
    const home = path.join(profilesRoot, id);
    return assertSafeNamedHome(profilesRoot, home, id);
  }

  function resolve(id) {
    if (id === undefined || id === null || id === DEFAULT_PROFILE_ID) {
      return defaultContext();
    }
    const home = namedHome(id);
    const stat = lstatSafe(home);
    if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) {
      throw new ProfileError(
        PROFILE_NOT_FOUND,
        `Profile '${id}' does not exist at ${home}. Create it first.`,
        { profileId: id, path: home }
      );
    }
    if (isTombstoned(home)) {
      const tombstone = readJsonSafe(path.join(home, TOMBSTONE_FILE));
      throw new ProfileError(
        PROFILE_NOT_FOUND,
        `Profile '${id}' is deleted` +
          (tombstone && typeof tombstone.deletedAt === 'string'
            ? ` (tombstoned ${tombstone.deletedAt})`
            : '') +
          '.',
        { profileId: id, path: home }
      );
    }
    if (!namedProfileHasIdentity(home)) {
      throw new ProfileError(
        PROFILE_NOT_FOUND,
        `Directory ${home} exists but has no profile identity file ` +
          '(profile.json, config.json, auth.json, or SYSTEM.md); refusing to resolve it as a profile.',
        { profileId: id, path: home }
      );
    }
    return namedContext(id);
  }

  function list() {
    const items = [makeProfileInfo(defaultContext())];
    let entries;
    try {
      entries = fs.readdirSync(profilesRoot, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return items;
      throw new ProfileError(
        PROFILE_LIST_FAILED,
        `Cannot list profiles under ${profilesRoot}: ${error.message}`,
        { path: profilesRoot, cause: error }
      );
    }

    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (!entry.isDirectory()) continue; // also skips symlinks
      const id = entry.name;
      if (id === DEFAULT_PROFILE_ID || !PROFILE_ID_RE.test(id)) continue;
      const home = path.join(profilesRoot, id);
      if (!namedProfileIsLive(home)) continue;
      items.push(makeProfileInfo(namedContext(id)));
    }
    return items;
  }

  function create(options) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new ProfileError(
        INVALID_ARGUMENT,
        'create() requires an object: { id, description?, model? }.'
      );
    }
    const { id, name, description, model } = options;

    if (id === DEFAULT_PROFILE_ID) {
      throw new ProfileError(
        DEFAULT_PROFILE_IMMUTABLE,
        `Cannot create a profile named 'default' - it is the built-in profile (${resolvedRoot}).`,
        { profileId: id, path: resolvedRoot }
      );
    }
    const target = namedHome(id);

    let trimmedName = '';
    if (name !== undefined && name !== null) {
      if (typeof name !== 'string') {
        throw new ProfileError(
          INVALID_ARGUMENT,
          'create({ name }) must be a string.'
        );
      }
      trimmedName = name.trim().slice(0, 80);
    }

    let trimmedDescription = '';
    if (description !== undefined && description !== null) {
      if (typeof description !== 'string') {
        throw new ProfileError(
          INVALID_ARGUMENT,
          'create({ description }) must be a string.'
        );
      }
      trimmedDescription = description.trim();
    }

    const normalizedModel = normalizeModel(model);
    const createdAt = new Date().toISOString();
    const profileMeta = {
      schemaVersion: 1,
      id,
      ...(trimmedName ? { name: trimmedName } : {}),
      description: trimmedDescription,
      model: normalizedModel,
      createdAt,
    };
    // Serialize before touching the filesystem so circular model objects fail
    // without leaving a half-created profile behind.
    const profileText = serializeJson(profileMeta, 'profile.json');
    const configText = normalizedModel
      ? serializeJson({ model: normalizedModel }, 'config.json')
      : null;

    const existing = lstatSafe(target);
    if (existing) {
      if (existing.isDirectory() && !existing.isSymbolicLink()) {
        if (namedProfileIsLive(target)) {
          throw new ProfileError(
            PROFILE_EXISTS,
            `Profile '${id}' already exists at ${target}.`,
            { profileId: id, path: target }
          );
        }
        if (isTombstoned(target)) {
          throw new ProfileError(
            PROFILE_DIR_CONFLICT,
            `Cannot create profile '${id}': ${target} contains a .deleted tombstone ` +
              'from an interrupted removal. Finish or remove that directory manually.',
            { profileId: id, path: target }
          );
        }
        throw new ProfileError(
          PROFILE_DIR_CONFLICT,
          `Cannot create profile '${id}': ${target} exists but carries no profile identity ` +
            'file, so it is not listed as a profile. Move or remove that directory first.',
          { profileId: id, path: target }
        );
      }
      throw new ProfileError(
        PROFILE_DIR_CONFLICT,
        `Cannot create profile '${id}': ${target} already exists and is not a profile directory.`,
        { profileId: id, path: target }
      );
    }

    try {
      fs.mkdirSync(profilesRoot, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw new ProfileError(
        PROFILE_CREATE_FAILED,
        `Cannot create profiles directory ${profilesRoot}: ${error.message}`,
        { profileId: id, path: profilesRoot, cause: error }
      );
    }

    // Build in a dot-prefixed staging directory (never a valid profile id) and
    // publish with one rename, so a concurrent list() never sees a partial tree.
    const staging = path.join(
      profilesRoot,
      `.create-${id}-${uniqueSuffix()}`
    );
    try {
      fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
      for (const rel of ['agent', 'sessions', 'memories', 'agent/skills', 'state']) {
        fs.mkdirSync(path.join(staging, rel), { recursive: true, mode: 0o700 });
      }
      if (configText) {
        writeFileAtomic(path.join(staging, 'agent', 'config.json'), configText);
      }
      // profile.json is the final identity marker.
      writeFileAtomic(path.join(staging, 'profile.json'), profileText);
      fs.renameSync(staging, target);
    } catch (error) {
      try {
        fs.rmSync(staging, { recursive: true, force: true });
      } catch {
        // best effort; staging is invisible to list()
      }
      if (error instanceof ProfileError) throw error;
      if (
        error.code === 'EEXIST' ||
        error.code === 'ENOTEMPTY' ||
        error.code === 'EPERM'
      ) {
        throw new ProfileError(
          PROFILE_EXISTS,
          `Profile '${id}' was created concurrently at ${target}.`,
          { profileId: id, path: target, cause: error }
        );
      }
      throw new ProfileError(
        PROFILE_CREATE_FAILED,
        `Cannot create profile '${id}' at ${target}: ${error.message}`,
        { profileId: id, path: target, cause: error }
      );
    }

    return namedContext(id);
  }

  function remove(id, options) {
    if (typeof id !== 'string' || id.length === 0) {
      throw new ProfileError(
        INVALID_ARGUMENT,
        "remove(id, { confirm }) requires a profile id string."
      );
    }
    if (id === DEFAULT_PROFILE_ID) {
      throw new ProfileError(
        DEFAULT_PROFILE_IMMUTABLE,
        `Cannot delete the default profile (${resolvedRoot}).`,
        { profileId: id, path: resolvedRoot }
      );
    }
    const home = namedHome(id);
    if (!options || typeof options !== 'object' || options.confirm !== id) {
      throw new ProfileError(
        CONFIRMATION_REQUIRED,
        `Refusing to delete profile '${id}': pass { confirm: ${JSON.stringify(id)} } to confirm.`,
        { profileId: id, path: home }
      );
    }

    const stat = lstatSafe(home);
    if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) {
      throw new ProfileError(
        PROFILE_NOT_FOUND,
        `Profile '${id}' does not exist at ${home}.`,
        { profileId: id, path: home }
      );
    }

    const tombstoned = isTombstoned(home);
    if (!tombstoned && !namedProfileHasIdentity(home)) {
      throw new ProfileError(
        PROFILE_DIR_CONFLICT,
        `Refusing to delete ${home}: it is not a profile (no identity file and no tombstone).`,
        { profileId: id, path: home }
      );
    }

    // Never remove a home a live engine owns. A stale lock is safe to clear.
    const lockPath = path.join(namedContext(id).agentDir, LOCK_FILE);
    const lock = readLockFile(lockPath);
    if (lock) {
      if (classifyLock(lock) === 'live') {
        const ownerPid =
          lock.info && Number.isInteger(lock.info.pid) ? lock.info.pid : null;
        throw new ProfileLockError(
          PROFILE_LOCKED,
          ownerPid
            ? `Cannot delete profile '${id}': PID ${ownerPid} still owns its engine lock.`
            : `Cannot delete profile '${id}': a recent unreadable engine lock exists at ${lockPath}.`,
          { profileId: id, path: lockPath, ownerPid }
        );
      }
      try {
        fs.unlinkSync(lockPath);
      } catch (error) {
        if (error.code !== 'ENOENT') {
          throw new ProfileError(
            PROFILE_REMOVE_FAILED,
            `Cannot remove stale lock ${lockPath}: ${error.message}`,
            { profileId: id, path: lockPath, cause: error }
          );
        }
      }
    }

    // Tombstone first: concurrent list/resolve calls stop advertising the profile
    // even if recursive removal fails or a stale process recreates the tree.
    const tombstoneText = serializeJson(
      {
        schemaVersion: 1,
        id,
        deletedAt: new Date().toISOString(),
        time: Date.now(),
        pid: process.pid,
      },
      'profile tombstone'
    );
    try {
      writeFileAtomic(path.join(home, TOMBSTONE_FILE), tombstoneText);
    } catch (error) {
      if (error.code === 'ENOENT') return; // removed concurrently after the checks
      throw new ProfileError(
        PROFILE_REMOVE_FAILED,
        `Cannot tombstone profile '${id}' at ${home}: ${error.message}`,
        { profileId: id, path: home, cause: error }
      );
    }

    try {
      removeProfileTree(home);
    } catch (error) {
      if (error.code === 'ENOENT') return; // already removed concurrently
      // Keep the profile hidden even if removal raced with a recreated entry.
      try {
        writeFileAtomic(path.join(home, TOMBSTONE_FILE), tombstoneText);
      } catch {
        // best effort; the original error is the actionable one
      }
      throw new ProfileError(
        PROFILE_REMOVE_FAILED,
        `Profile '${id}' is tombstoned but its directory could not be removed: ${error.message}`,
        { profileId: id, path: home, cause: error }
      );
    }
  }

  function update(id, patch) {
    if (typeof id !== 'string' || id.length === 0) {
      throw new ProfileError(
        INVALID_ARGUMENT,
        'update(id, patch) requires a profile id string.'
      );
    }
    if (id === DEFAULT_PROFILE_ID) {
      throw new ProfileError(
        DEFAULT_PROFILE_IMMUTABLE,
        `Cannot rename or update metadata for the default profile (${resolvedRoot}).`,
        { profileId: id, path: resolvedRoot }
      );
    }
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new ProfileError(
        INVALID_ARGUMENT,
        'update(id, patch) requires a plain object: { name?, description? }.'
      );
    }
    const ctx = resolve(id);
    const metaPath = path.join(ctx.home, 'profile.json');
    const current = readJsonSafe(metaPath) || {
      schemaVersion: 1,
      id: ctx.id,
      description: '',
      model: null,
      createdAt: new Date().toISOString(),
    };

    const next = {
      schemaVersion: current.schemaVersion || 1,
      id: ctx.id,
      name: typeof current.name === 'string' ? current.name.trim() : '',
      description:
        typeof current.description === 'string' ? current.description.trim() : '',
      model: current.model ?? null,
      createdAt: current.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    if (Object.prototype.hasOwnProperty.call(patch, 'name')) {
      if (patch.name !== null && typeof patch.name !== 'string') {
        throw new ProfileError(INVALID_ARGUMENT, 'update({ name }) must be a string.');
      }
      next.name = typeof patch.name === 'string' ? patch.name.trim().slice(0, 80) : '';
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'description')) {
      if (patch.description !== null && typeof patch.description !== 'string') {
        throw new ProfileError(INVALID_ARGUMENT, 'update({ description }) must be a string.');
      }
      next.description =
        typeof patch.description === 'string' ? patch.description.trim().slice(0, 500) : '';
    }

    const text = serializeJson(next, 'profile.json');
    writeFileAtomic(metaPath, text);
    return makeProfileInfo(ctx);
  }

  function exists(id) {
    if (id === undefined || id === null || id === DEFAULT_PROFILE_ID) {
      return true;
    }
    if (typeof id !== 'string' || !PROFILE_ID_RE.test(id)) return false;
    return namedProfileIsLive(path.join(profilesRoot, id));
  }

  return { resolve, list, create, update, remove, exists };
}
