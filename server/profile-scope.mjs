/**
 * Profile request scope + scoped-write helpers (P1b).
 *
 * server/profiles.mjs owns profile identity and path construction. This module
 * turns one HTTP request into exactly one ProfileContext and provides the
 * filesystem primitives used by profile-scoped stores (tasks, RAG, project
 * memory, models/auth).
 *
 * Contract:
 * - An explicit `profile` may come from `?profile=<id>` or a JSON body's
 *   `profile` field. If both are present they must agree. A stored
 *   `profileId` is data, never a request scope selector. A request with no
 *   selector resolves to the built-in default profile (existing installs).
 * - Unknown, invalid and tombstoned ids are rejected by the registry before any
 *   read or write, so callers can never fall back to default by accident. An
 *   empty id is invalid, not "missing".
 * - Named-profile writes are confined to the resolved profile home. Symlinked
 *   path components and symlinked targets are refused instead of being
 *   followed. The default profile keeps its legacy path behavior (including
 *   user-managed symlinks) so existing installs are unchanged. Named profiles
 *   deliberately share the default login through `agent/auth.json`; that read
 *   path stays untouched, but a write through that symlink is never performed.
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  DEFAULT_PROFILE_ID,
  PROFILE_ERROR_CODES,
  ProfileError,
} from './profiles.mjs';

export const PROFILE_WRITE_SYMLINK = 'PROFILE_WRITE_SYMLINK';
export const PROFILE_WRITE_BOUNDARY = 'PROFILE_WRITE_BOUNDARY';

const {
  INVALID_ARGUMENT,
  INVALID_PROFILE_ID,
} = PROFILE_ERROR_CODES;

function lstatSafe(target) {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

/** True only for an existing symlink (a missing target is not a symlink). */
export function isSymbolicLink(target) {
  const stat = lstatSafe(target);
  return Boolean(stat && stat.isSymbolicLink());
}

function profileToken(value) {
  if (value === undefined || value === null) return null;
  return String(value);
}

/**
 * Extract the explicit profile selector without interpreting it. Returns null
 * when the request did not name a profile (so callers use the default).
 *
 * Only an explicit `profile` field is a scope selector. `profileId` on a stored
 * object (for example a scheduled task echoed back by the UI) is data, not a
 * request scope, and must not move the request into another profile. An empty
 * selector is returned as '' so the registry rejects it as invalid rather than
 * silently falling back to default.
 */
export function requestProfileId(url, body) {
  const fromBody =
    body && typeof body === 'object' ? profileToken(body.profile) : null;
  const fromUrl =
    url && typeof url.searchParams?.get === 'function'
      ? profileToken(url.searchParams.get('profile'))
      : null;
  if (fromBody !== null && fromUrl !== null && fromBody !== fromUrl) {
    throw new ProfileError(
      INVALID_ARGUMENT,
      `Conflicting profile selectors: query ${JSON.stringify(fromUrl)} and body ` +
        `${JSON.stringify(fromBody)} must agree.`,
    );
  }
  if (fromBody !== null) return fromBody;
  return fromUrl;
}

/**
 * Resolve the request's profile exactly once. The registry validates the id
 * strictly and throws PROFILE_NOT_FOUND / INVALID_PROFILE_ID for unusable ids.
 *
 * @param {{resolve: Function}} registry
 * @param {URL|string} url
 * @param {object} [body]
 */
export function resolveRequestProfile(registry, url, body) {
  if (!registry || typeof registry.resolve !== 'function') {
    throw new ProfileError(
      INVALID_ARGUMENT,
      'resolveRequestProfile requires a profile registry.'
    );
  }
  const requested = requestProfileId(url, body);
  return registry.resolve(requested === null ? DEFAULT_PROFILE_ID : requested);
}

function assertContext(ctx) {
  if (
    !ctx ||
    typeof ctx !== 'object' ||
    typeof ctx.isDefault !== 'boolean' ||
    typeof ctx.home !== 'string' ||
    typeof ctx.stateDir !== 'string'
  ) {
    throw new ProfileError(
      INVALID_ARGUMENT,
      'A resolved ProfileContext is required for profile-scoped paths.'
    );
  }
  return ctx;
}

/**
 * Build a path that lives in the default profile's established location or in
 * `stateDir/<name>` for a named profile. Pure: never creates directories.
 */
export function scopedStatePath(ctx, defaultPath, name) {
  assertContext(ctx);
  if (typeof name !== 'string' || !name || /[\\/]/.test(name) || name.includes('\0')) {
    throw new ProfileError(
      INVALID_ARGUMENT,
      `Scoped state filename must be a plain filename; received ${JSON.stringify(name)}.`
    );
  }
  return ctx.isDefault ? defaultPath : path.join(ctx.stateDir, name);
}

function assertInsideHome(target, ctx, label) {
  const root = path.resolve(ctx.home);
  const resolved = path.resolve(target);
  const rel = path.relative(root, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new ProfileError(
      PROFILE_WRITE_BOUNDARY,
      `Refusing to write ${label} outside Profile '${ctx.id}' home (${root}): ${resolved}`,
      { profileId: ctx.id, path: resolved }
    );
  }
  return { resolved, root, rel };
}

function assertNoSymlinkAncestors(resolved, root, rel, ctx, label) {
  const parts = rel.split(path.sep);
  parts.pop(); // the target itself is checked separately
  let cursor = root;
  for (const part of parts) {
    if (!part || part === '.') continue;
    cursor = path.join(cursor, part);
    const stat = lstatSafe(cursor);
    if (!stat) break; // missing components are created as real directories
    if (stat.isSymbolicLink()) {
      throw new ProfileError(
        PROFILE_WRITE_SYMLINK,
        `Refusing to write ${label} through symlinked path component ${cursor} ` +
          `for Profile '${ctx.id}'.`,
        { profileId: ctx.id, path: cursor }
      );
    }
    if (!stat.isDirectory()) {
      throw new ProfileError(
        PROFILE_WRITE_BOUNDARY,
        `Refusing to write ${label} through non-directory path component ${cursor} ` +
          `for Profile '${ctx.id}'.`,
        { profileId: ctx.id, path: cursor }
      );
    }
  }
}

/**
 * Validate a file target for a profile-scoped write. Rejects paths outside the
 * profile home. Named profiles additionally reject symlinked ancestors and a
 * symlinked target; the default profile keeps its legacy path behavior so
 * existing installations with user-managed symlinks continue to work.
 */
export function assertWritableTarget(target, ctx, label = 'file') {
  assertContext(ctx);
  const { resolved, root, rel } = assertInsideHome(target, ctx, label);
  if (!ctx.isDefault) {
    assertNoSymlinkAncestors(resolved, root, rel, ctx, label);
    if (isSymbolicLink(resolved)) {
      throw new ProfileError(
        PROFILE_WRITE_SYMLINK,
        `Refusing to write ${label} through symlink ${resolved} for Profile '${ctx.id}'. ` +
          'The link may be shared with another profile; change the profile-owned file instead.',
        { profileId: ctx.id, path: resolved }
      );
    }
  }
  return resolved;
}

/**
 * Validate a directory that a profile-scoped mutation will write into (for
 * example a skills root). Named profile directories may not be symlinks; the
 * default profile keeps legacy behavior.
 */
export function assertWritableDirectory(target, ctx, label = 'directory') {
  assertContext(ctx);
  const { resolved, root, rel } = assertInsideHome(target, ctx, label);
  if (!ctx.isDefault) {
    assertNoSymlinkAncestors(resolved, root, rel, ctx, label);
    if (isSymbolicLink(resolved)) {
      throw new ProfileError(
        PROFILE_WRITE_SYMLINK,
        `Refusing to modify ${label} through symlink ${resolved} for Profile '${ctx.id}'.`,
        { profileId: ctx.id, path: resolved }
      );
    }
  }
  return resolved;
}

function profileDirResolvesInsideHome(ctx, dir) {
  let rootReal;
  let dirReal;
  try {
    rootReal = fs.realpathSync(path.resolve(ctx.home));
    dirReal = fs.realpathSync(dir);
  } catch {
    return false;
  }
  return dirReal === rootReal || dirReal.startsWith(rootReal + path.sep);
}

/**
 * Atomic, symlink-safe scoped write: private temp file in the target directory,
 * fsync, rename over the destination. Named profiles reject symlinked targets
 * and components up front; the default profile keeps its legacy symlink
 * behavior for user-managed paths.
 */
export function writeScopedFile(target, text, ctx, options = {}) {
  const { label = 'file', mode = 0o600 } = options;
  let resolved = assertWritableTarget(target, ctx, label);
  // For the default profile, keep validating the user-facing path (which is
  // inside the default home) even when a user-managed symlink points outside.
  const boundaryTarget = ctx.isDefault ? path.resolve(target) : resolved;
  // Default-profile installs may deliberately symlink user data (for example
  // auth.json to a secret store). Keep the legacy "write through the link"
  // behavior there; named profiles never reach this branch for symlinks.
  if (ctx.isDefault && isSymbolicLink(resolved)) {
    try {
      resolved = fs.realpathSync(resolved);
    } catch {}
  }
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // A parent component may be swapped to a symlink while mkdir runs. Named
  // profiles verify the resolved parent still belongs to the profile before
  // creating a file; default keeps its legacy user-managed paths.
  if (!ctx.isDefault && !profileDirResolvesInsideHome(ctx, dir)) {
    throw new ProfileError(
      PROFILE_WRITE_BOUNDARY,
      `Refusing to write ${label}: parent directory ${dir} no longer resolves ` +
        `inside Profile '${ctx.id}' home.`,
      { profileId: ctx.id, path: dir }
    );
  }
  // Re-check after creating parent directories: an existing symlinked parent
  // must still be refused before the rename.
  assertWritableTarget(boundaryTarget, ctx, label);
  const tmp = path.join(
    dir,
    `.${path.basename(resolved)}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`
  );
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', mode);
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    // Narrow the parent-swap window immediately before publishing.
    assertWritableTarget(boundaryTarget, ctx, label);
    if (!ctx.isDefault && !profileDirResolvesInsideHome(ctx, dir)) {
      throw new ProfileError(
        PROFILE_WRITE_BOUNDARY,
        `Refusing to write ${label}: parent directory ${dir} changed during the write.`,
        { profileId: ctx.id, path: dir }
      );
    }
    fs.renameSync(tmp, resolved);
    return resolved;
  } catch (error) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    throw error;
  }
}

/** Throw the registry's typed validation error for a profile id. */
export function invalidProfileId(id, message) {
  throw new ProfileError(
    INVALID_PROFILE_ID,
    message || `Invalid profile id ${JSON.stringify(String(id))}.`
  );
}
