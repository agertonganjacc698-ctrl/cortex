/**
 * K2: shared binding for isolated worktrees of ordinary local Git repositories.
 *
 * This module is deliberately standalone: it does not import Cortex stores,
 * Kanban code, the subagent extension or any provider credentials. A later
 * wiring pass (after K1/P1 acceptance) can inject it into the Kanban dispatcher
 * and subagent paths without changing their current behavior.
 *
 * Contract summary:
 *   - The repository root is explicit. There is no cwd fallback.
 *   - `baseRef` defaults to HEAD *of that explicit repository*.
 *   - The requested ref is resolved once and pinned to a full commit id.
 *   - Each (profileId, taskId) scope receives one deterministic, detached
 *     linked worktree beneath an explicitly configured managed root.
 *   - The binding is persisted atomically next to the managed worktrees and
 *     recovered on restart. Repo identity is verified through Git's top-level
 *     and common-dir, exactly, after physical path canonicalization.
 *   - Binding state is namespaced by the canonical managed worktree root.
 *     Moving or redirecting that configured root starts a new namespace; use a
 *     stable real directory when prior bindings must remain discoverable.
 *   - Every failure path is fail-closed. This module never runs
 *     `git worktree remove`, `git worktree prune`, `git reset`, `git clean`,
 *     `git checkout` or any other destructive Git command, and it never
 *     deletes or force-removes a worktree.
 *   - Git is always invoked with an argv array (never a shell), an absolute
 *     validated cwd, and `--`/`--end-of-options` where a ref or path is
 *     caller-controlled.
 *
 * `gitRunner` injection seam:
 *   `(args: string[], context: { cwd: string, env: object }) =>
 *      { status: number | null, stdout?: string, stderr?: string }`
 *   The runner may throw; the helper wraps that as GIT_COMMAND_FAILED.
 *
 * Minimum Git: 2.20 (`rev-parse --end-of-options`). Local repositories only;
 * this module never fetches and never touches the network.
 *
 * Crash locks are fail-closed by design. An exclusive per-scope lock file
 * serializes concurrent retries. If the holder dies, the lock is NOT reclaimed
 * automatically: portable PID-liveness cannot rule out PID reuse or PID
 * namespaces, and Node has no atomic compare-and-delete for a file. Instead,
 * WORKTREE_BUSY carries lstat-only `lockEntry` metadata, owner pid/startedAt,
 * an advisory `ownerAlive` probe and a manual-recovery `hint`. Lock inspection
 * is lstat-first and adds O_NOFOLLOW/O_NONBLOCK where the platform provides
 * them; it refuses symlinks/non-regular files, never intentionally follows a
 * symlinked lock, and touches no path other than the exact lock file.
 *
 * WIRING NOTE (later pass only): `server/extensions/cortex-subagent.js` is
 * copied into the agent extensions directory from a fixed file list in
 * `server/cortex-core.mjs`, so it must not gain a new static sibling import of
 * this module. Use the existing dynamic module-candidate pattern or add this
 * file to the copy list when the subagent is wired. Kanban/Core/frontend
 * wiring is likewise deferred until K1/P1 acceptance.
 */

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const WORKTREE_BINDING_SCHEMA_VERSION = 1;

const BINDING_DIRECTORY_NAME = '.cortex-bindings';
const MAX_IDENTITY_LENGTH = 256;
const MAX_REF_LENGTH = 1024;
const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const MAX_LOCK_FILE_BYTES = 4096;
const FULL_COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const LEADING_DASH_PATTERN = /^-/;
const CONTROL_CHARACTER_PATTERN = /[\0\r\n]/;

const ERROR_CODE_LIST = Object.freeze([
  'INVALID_OPTIONS',
  'PROFILE_ID_INVALID',
  'TASK_ID_INVALID',
  'REPO_ROOT_REQUIRED',
  'REPO_ROOT_NOT_ABSOLUTE',
  'REPO_ROOT_MISSING',
  'REPO_ROOT_NOT_DIRECTORY',
  'REPO_ROOT_UNAVAILABLE',
  'REPO_NOT_GIT',
  'REPO_BARE',
  'REPO_NOT_WORKTREE',
  'REPO_ROOT_NOT_TOP_LEVEL',
  'REPO_COMMON_DIR_INVALID',
  'WORKTREE_ROOT_REQUIRED',
  'WORKTREE_ROOT_NOT_ABSOLUTE',
  'WORKTREE_ROOT_NOT_DIRECTORY',
  'WORKTREE_ROOT_UNAVAILABLE',
  'WORKTREE_ROOT_INSIDE_REPO',
  'WORKTREE_ROOT_INSIDE_GIT_DIR',
  'BINDING_DIR_INVALID',
  'BINDING_DIR_OUTSIDE_ROOT',
  'BASE_REF_INVALID',
  'BASE_REF_UNRESOLVED',
  'BASE_COMMIT_INVALID',
  'BASE_COMMIT_MISMATCH',
  'BINDING_INVALID',
  'BINDING_SCOPE_MISMATCH',
  'BINDING_REPO_MISMATCH',
  'BINDING_WORKTREE_ROOT_MISMATCH',
  'BINDING_PATH_MISMATCH',
  'BINDING_BASE_MISMATCH',
  'BINDING_WRITE_FAILED',
  'WORKTREE_BUSY',
  'WORKTREE_PATH_OCCUPIED',
  'WORKTREE_PATH_SYMLINK',
  'WORKTREE_MISSING',
  'WORKTREE_NOT_LINKED',
  'WORKTREE_IDENTITY_MISMATCH',
  'WORKTREE_GIT_DIR_INVALID',
  'WORKTREE_HEAD_INVALID',
  'WORKTREE_HEAD_MISMATCH',
  'WORKTREE_NOT_DETACHED',
  'WORKTREE_CREATE_FAILED',
  'GIT_COMMAND_FAILED',
]);

/** Frozen code table; every thrown WorktreeBindingError.code is one of these. */
export const WORKTREE_BINDING_ERROR_CODES = Object.freeze(
  Object.fromEntries(ERROR_CODE_LIST.map((code) => [code, code]))
);

/**
 * Fail-closed error raised by every public helper entry point.
 * `details` is diagnostic metadata only (never credentials).
 */
export class WorktreeBindingError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'WorktreeBindingError';
    this.code = code;
    this.details = details && typeof details === 'object' ? { ...details } : {};
  }
}

function fail(code, message, details = {}) {
  throw new WorktreeBindingError(code, message, details);
}

// ---------------------------------------------------------------------------
// Small validation / path helpers
// ---------------------------------------------------------------------------

function assertPlainObject(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail('INVALID_OPTIONS', `${field} must be a plain object`);
  }
}

function assertIdentityString(value, field, code) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_IDENTITY_LENGTH ||
    value.trim() !== value ||
    CONTROL_CHARACTER_PATTERN.test(value)
  ) {
    fail(
      code,
      `${field} must be a non-empty, trimmed string of at most ${MAX_IDENTITY_LENGTH} characters without NUL/newline characters`
    );
  }
  return value;
}

function assertAbsolutePathString(value, field, code) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.includes('\0') ||
    !path.isAbsolute(value)
  ) {
    fail(code, `${field} must be an absolute path`);
  }
  return value;
}

function realpath(input) {
  try {
    return typeof fs.realpathSync.native === 'function'
      ? fs.realpathSync.native(input)
      : fs.realpathSync(input);
  } catch {
    return null;
  }
}

function entryExists(target) {
  try {
    fs.lstatSync(target);
    return true;
  } catch (error) {
    // Only a definitively absent entry is treated as free. Permission or
    // I/O errors are reported as "occupied" so callers fail closed rather
    // than proceeding to create over an unreadable path.
    if (error && error.code === 'ENOENT') return false;
    return true;
  }
}

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function describePathEntry(target) {
  try {
    const stats = fs.lstatSync(target);
    if (stats.isSymbolicLink()) {
      fail('WORKTREE_PATH_SYMLINK', `managed worktree path is a symbolic link: ${target}`, {
        path: target,
      });
    }
    fail('WORKTREE_PATH_OCCUPIED', `managed worktree path already exists: ${target}`, {
      path: target,
      isDirectory: stats.isDirectory(),
    });
  } catch (error) {
    if (error instanceof WorktreeBindingError) throw error;
    if (error && error.code === 'ENOENT') return;
    fail('WORKTREE_PATH_OCCUPIED', `managed worktree path cannot be inspected: ${target}`, {
      path: target,
      errorCode: error && error.code,
    });
  }
}

function truncate(value, limit) {
  const text = String(value || '');
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

/**
 * Git plumbing appends exactly one line ending to path output. Strip only that
 * ending: trimming all whitespace would corrupt legal directory names with
 * leading/trailing spaces and would not be "exact" path validation.
 */
function stripLineEnding(value) {
  return String(value || '').replace(/\r?\n$/, '');
}

function timestamp(now) {
  let value;
  try {
    value = typeof now === 'function' ? now() : Date.now();
  } catch (error) {
    fail('INVALID_OPTIONS', `now() failed: ${error && error.message ? error.message : error}`);
  }
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    fail('INVALID_OPTIONS', 'now() must return a valid Date or timestamp');
  }
  return date.toISOString();
}

/**
 * Resolve an explicitly configured existing directory to its canonical
 * absolute path. Symlinks are followed once for canonicalization; the returned
 * path is the exact path that must match the persisted binding later.
 */
function resolveExistingDirectory(input, field, codes) {
  assertAbsolutePathString(input, field, codes.notAbsolute);
  let stats;
  try {
    stats = fs.statSync(input);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      fail(codes.missing, `${field} does not exist: ${input}`, { path: input });
    }
    fail(codes.unavailable, `${field} is not accessible: ${input}`, {
      path: input,
      errorCode: error && error.code,
    });
  }
  if (!stats.isDirectory()) {
    fail(codes.notDirectory, `${field} is not a directory: ${input}`, { path: input });
  }
  const canonical = realpath(input);
  if (!canonical) {
    fail(codes.missing, `${field} cannot be canonicalized: ${input}`, { path: input });
  }
  return canonical;
}

/**
 * Create (if needed) an explicitly configured managed directory and return its
 * canonical path. `check(candidate)` runs on the proposed canonical path both
 * before and after creation, so containment is validated before any mkdir can
 * happen outside the intended root.
 */
function resolveManagedDirectory(input, { field, codes, check }) {
  assertAbsolutePathString(input, field, codes.notAbsolute);

  let existing = input;
  const suffix = [];
  for (;;) {
    let stats = null;
    try {
      stats = fs.lstatSync(existing);
    } catch (error) {
      if (!error || error.code !== 'ENOENT') {
        fail(codes.unavailable, `${field} is not accessible: ${input}`, {
          path: input,
          errorCode: error && error.code,
        });
      }
    }
    if (stats) break;
    const parent = path.dirname(existing);
    if (parent === existing) {
      fail(codes.unavailable, `${field} cannot be resolved: ${input}`, { path: input });
    }
    suffix.unshift(path.basename(existing));
    existing = parent;
  }

  const baseReal = realpath(existing);
  if (!baseReal) {
    fail(codes.unavailable, `${field} resolves to a missing path: ${input}`, { path: input });
  }
  let baseStats;
  try {
    baseStats = fs.statSync(baseReal);
  } catch (error) {
    fail(codes.unavailable, `${field} is not accessible: ${input}`, {
      path: input,
      errorCode: error && error.code,
    });
  }
  if (!baseStats.isDirectory()) {
    fail(codes.notDirectory, `${field} has a non-directory component: ${input}`, {
      path: input,
    });
  }

  const proposed = path.join(baseReal, ...suffix);
  if (typeof check === 'function') check(proposed);

  try {
    fs.mkdirSync(proposed, { recursive: true, mode: 0o700 });
  } catch (error) {
    fail(codes.unavailable, `${field} could not be created: ${input}`, {
      path: input,
      errorCode: error && error.code,
    });
  }

  const canonical = realpath(proposed);
  if (!canonical) {
    fail(codes.unavailable, `${field} cannot be canonicalized: ${input}`, { path: input });
  }
  let canonicalStats;
  try {
    canonicalStats = fs.statSync(canonical);
  } catch (error) {
    fail(codes.unavailable, `${field} is not accessible: ${canonical}`, {
      path: canonical,
      errorCode: error && error.code,
    });
  }
  if (!canonicalStats.isDirectory()) {
    fail(codes.notDirectory, `${field} is not a directory: ${input}`, { path: input });
  }
  if (typeof check === 'function') check(canonical);
  return canonical;
}

// ---------------------------------------------------------------------------
// Git runner (argv arrays only, sanitized repository-selection environment)
// ---------------------------------------------------------------------------

const GIT_REPOSITORY_ENV_KEYS = Object.freeze([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
]);

function sanitizedGitEnvironment(source = process.env) {
  const env = { ...(source && typeof source === 'object' ? source : {}) };
  for (const key of GIT_REPOSITORY_ENV_KEYS) delete env[key];
  // Local plumbing never needs an interactive credential prompt.
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

/**
 * Default synchronous Git runner. Exported so consumers can compose it (for
 * logging/injection) while retaining argv-only, no-shell execution.
 */
export function spawnSyncGitRunner(args, { cwd, env } = {}) {
  return spawnSync('git', args, {
    cwd,
    env: sanitizedGitEnvironment(env),
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
    windowsHide: true,
  });
}

function toText(value) {
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  return '';
}

function createGitRunner(runner) {
  const execute = typeof runner === 'function' ? runner : spawnSyncGitRunner;
  const env = sanitizedGitEnvironment();

  return function git(args, cwd, { allowFailure = false } = {}) {
    if (
      !Array.isArray(args) ||
      args.length === 0 ||
      args.some(
        (arg) => typeof arg !== 'string' || arg.length === 0 || arg.includes('\0')
      )
    ) {
      fail('INVALID_OPTIONS', 'git arguments must be a non-empty array of NUL-free strings');
    }
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || cwd.includes('\0')) {
      fail('INVALID_OPTIONS', 'git cwd must be an absolute path');
    }

    let result;
    try {
      result = execute(args, { cwd, env });
    } catch (error) {
      fail('GIT_COMMAND_FAILED', `git ${args[0]} failed to start: ${error && error.message ? error.message : error}`, {
        args,
        cwd,
      });
    }
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      fail('GIT_COMMAND_FAILED', 'git runner returned an invalid result', { args, cwd });
    }

    const status = typeof result.status === 'number' ? result.status : null;
    const stdout = toText(result.stdout);
    const stderr = toText(result.stderr);
    if (status !== 0 && !allowFailure) {
      const stderrText = stderr.trim();
      fail(
        'GIT_COMMAND_FAILED',
        `git ${args[0]} exited with status ${status === null ? 'null' : status}${stderrText ? `: ${truncate(stderrText, 2000)}` : ''}`,
        {
          args,
          cwd,
          status,
          stderr: truncate(stderrText, 4000),
          errorCode: result.error && result.error.code,
        }
      );
    }
    return { status, stdout, stderr };
  };
}

// ---------------------------------------------------------------------------
// Repository identity and base pinning
// ---------------------------------------------------------------------------

const REPO_ROOT_CODES = Object.freeze({
  notAbsolute: 'REPO_ROOT_NOT_ABSOLUTE',
  missing: 'REPO_ROOT_MISSING',
  notDirectory: 'REPO_ROOT_NOT_DIRECTORY',
  unavailable: 'REPO_ROOT_UNAVAILABLE',
});

function resolveRepoIdentity(repoRootInput, git) {
  const repoRoot = resolveExistingDirectory(repoRootInput, 'repoRoot', REPO_ROOT_CODES);

  const bare = git(['rev-parse', '--is-bare-repository'], repoRoot, {
    allowFailure: true,
  });
  if (bare.status !== 0) {
    fail('REPO_NOT_GIT', `repoRoot is not a Git repository: ${repoRoot}`, {
      repoRoot,
      stderr: truncate(bare.stderr.trim(), 2000),
    });
  }
  if (bare.stdout.trim() === 'true') {
    fail('REPO_BARE', `repoRoot is a bare Git repository: ${repoRoot}`, { repoRoot });
  }

  const insideWorkTree = git(['rev-parse', '--is-inside-work-tree'], repoRoot, {
    allowFailure: true,
  });
  if (insideWorkTree.status !== 0 || insideWorkTree.stdout.trim() !== 'true') {
    fail('REPO_NOT_WORKTREE', `repoRoot is not an ordinary Git working tree: ${repoRoot}`, {
      repoRoot,
      stderr: truncate(insideWorkTree.stderr.trim(), 2000),
    });
  }

  const topLevel = git(['rev-parse', '--show-toplevel'], repoRoot, {
    allowFailure: true,
  });
  if (topLevel.status !== 0) {
    fail('REPO_NOT_GIT', `git could not resolve repoRoot top-level: ${repoRoot}`, {
      repoRoot,
      stderr: truncate(topLevel.stderr.trim(), 2000),
    });
  }
  const topLevelRaw = stripLineEnding(topLevel.stdout);
  const topLevelCanonical = topLevelRaw ? realpath(topLevelRaw) : null;
  if (!topLevelCanonical) {
    fail('REPO_ROOT_UNAVAILABLE', `Git top-level cannot be canonicalized: ${topLevelRaw}`, {
      repoRoot,
      topLevel: topLevelRaw,
    });
  }
  if (topLevelCanonical !== repoRoot) {
    fail(
      'REPO_ROOT_NOT_TOP_LEVEL',
      `repoRoot must be the exact top-level of its working tree (top-level is ${topLevelCanonical})`,
      { repoRoot, topLevel: topLevelCanonical }
    );
  }

  const common = git(['rev-parse', '--git-common-dir'], repoRoot, {
    allowFailure: true,
  });
  if (common.status !== 0) {
    fail('REPO_COMMON_DIR_INVALID', `Git common-dir is unavailable for ${repoRoot}`, {
      repoRoot,
      stderr: truncate(common.stderr.trim(), 2000),
    });
  }
  const commonRaw = stripLineEnding(common.stdout);
  if (!commonRaw) {
    fail('REPO_COMMON_DIR_INVALID', `Git returned an empty common-dir for ${repoRoot}`, {
      repoRoot,
    });
  }
  const commonAbsolute = path.isAbsolute(commonRaw)
    ? commonRaw
    : path.resolve(repoRoot, commonRaw);
  const commonCanonical = realpath(commonAbsolute);
  if (!commonCanonical) {
    fail('REPO_COMMON_DIR_INVALID', `Git common-dir cannot be canonicalized: ${commonRaw}`, {
      repoRoot,
      commonDir: commonAbsolute,
    });
  }
  let commonStats;
  try {
    commonStats = fs.statSync(commonCanonical);
  } catch (error) {
    fail('REPO_COMMON_DIR_INVALID', `Git common-dir is not accessible: ${commonCanonical}`, {
      repoRoot,
      commonDir: commonCanonical,
      errorCode: error && error.code,
    });
  }
  if (!commonStats.isDirectory()) {
    fail('REPO_COMMON_DIR_INVALID', `Git common-dir is not a directory: ${commonCanonical}`, {
      repoRoot,
      commonDir: commonCanonical,
    });
  }

  return { repoRoot, commonDir: commonCanonical };
}

function validateBaseRef(rawBaseRef) {
  if (rawBaseRef === undefined) return 'HEAD';
  if (
    typeof rawBaseRef !== 'string' ||
    rawBaseRef.length === 0 ||
    rawBaseRef.length > MAX_REF_LENGTH ||
    rawBaseRef.trim() !== rawBaseRef ||
    /\s/.test(rawBaseRef) ||
    CONTROL_CHARACTER_PATTERN.test(rawBaseRef) ||
    LEADING_DASH_PATTERN.test(rawBaseRef)
  ) {
    fail(
      'BASE_REF_INVALID',
      `baseRef must be a trimmed, non-empty Git revision without whitespace, NUL/newline characters or a leading dash`
    );
  }
  return rawBaseRef;
}

function validateExpectedBaseCommit(rawBaseCommit) {
  if (rawBaseCommit === undefined) return null;
  if (typeof rawBaseCommit !== 'string' || !FULL_COMMIT_PATTERN.test(rawBaseCommit)) {
    fail(
      'BASE_COMMIT_INVALID',
      'baseCommit must be a full 40- or 64-character lowercase hexadecimal commit id'
    );
  }
  return rawBaseCommit;
}

function resolveBaseCommit(git, repoRoot, baseRef, expectedBaseCommit) {
  const resolved = git(
    ['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`],
    repoRoot,
    { allowFailure: true }
  );
  if (resolved.status !== 0) {
    fail('BASE_REF_UNRESOLVED', `baseRef does not resolve to a commit: ${baseRef}`, {
      baseRef,
      stderr: truncate(resolved.stderr.trim(), 2000),
    });
  }
  const lines = resolved.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const commit = lines.length > 0 ? lines[lines.length - 1] : '';
  if (!FULL_COMMIT_PATTERN.test(commit)) {
    fail('BASE_REF_UNRESOLVED', `baseRef did not resolve to a full commit id: ${baseRef}`, {
      baseRef,
      output: truncate(resolved.stdout.trim(), 500),
    });
  }
  if (expectedBaseCommit && expectedBaseCommit !== commit) {
    fail(
      'BASE_COMMIT_MISMATCH',
      `requested baseCommit ${expectedBaseCommit} is not the commit of baseRef ${baseRef} (${commit})`,
      { baseRef, baseCommit: commit, expectedBaseCommit }
    );
  }
  return commit;
}

// ---------------------------------------------------------------------------
// Scope / deterministic managed paths
// ---------------------------------------------------------------------------

function deriveScopeKey(profileId, taskId) {
  return crypto
    .createHash('sha256')
    .update(
      `cortex-worktree-binding\0${WORKTREE_BINDING_SCHEMA_VERSION}\0${profileId}\0${taskId}`,
      'utf8'
    )
    .digest('hex');
}

function safePathSegment(value, fallback) {
  const cleaned = value
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[.-]+/, '')
    .replace(/[.-]+$/, '')
    .slice(0, 24);
  return cleaned || fallback;
}

function deriveWorktreeDirectoryName(profileId, taskId, scopeKey) {
  const profile = safePathSegment(profileId, 'profile');
  const task = safePathSegment(taskId, 'task');
  return `wt-${profile}-${task}-${scopeKey.slice(0, 12)}`;
}

// ---------------------------------------------------------------------------
// Binding persistence (atomic JSON files)
// ---------------------------------------------------------------------------

function bindingDirectoryErrors() {
  return {
    notAbsolute: 'BINDING_DIR_INVALID',
    missing: 'BINDING_DIR_INVALID',
    notDirectory: 'BINDING_DIR_INVALID',
    unavailable: 'BINDING_DIR_INVALID',
  };
}

function readBindingFile(bindingPath) {
  let stats;
  try {
    stats = fs.lstatSync(bindingPath);
  } catch (error) {
    // `undefined` unambiguously means "no binding file". Parsed falsy JSON
    // values (null/false/0/"") must still reach validation and fail closed.
    if (error && error.code === 'ENOENT') return undefined;
    fail('BINDING_INVALID', `binding cannot be inspected: ${bindingPath}`, {
      bindingPath,
      errorCode: error && error.code,
    });
  }
  if (!stats.isFile() || stats.isSymbolicLink()) {
    fail('BINDING_INVALID', `binding is not a regular file: ${bindingPath}`, {
      bindingPath,
      isSymbolicLink: stats.isSymbolicLink(),
      isDirectory: stats.isDirectory(),
    });
  }
  let text;
  try {
    text = fs.readFileSync(bindingPath, 'utf8');
  } catch (error) {
    fail('BINDING_INVALID', `binding cannot be read: ${bindingPath}`, {
      bindingPath,
      errorCode: error && error.code,
    });
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    fail('BINDING_INVALID', `binding is not valid JSON: ${bindingPath}`, {
      bindingPath,
      error: truncate(error && error.message, 500),
    });
  }
}

function writeBindingFile(bindingPath, record) {
  const serialized = `${JSON.stringify(record, null, 2)}\n`;
  const temporary = `${bindingPath}.tmp-${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
  let descriptor = null;
  try {
    descriptor = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(descriptor, serialized, 'utf8');
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = null;
    fs.renameSync(temporary, bindingPath);
  } catch (error) {
    if (descriptor !== null) {
      try {
        fs.closeSync(descriptor);
      } catch {
        // Best-effort descriptor cleanup.
      }
    }
    try {
      fs.unlinkSync(temporary);
    } catch {
      // Best-effort temporary-file cleanup.
    }
    fail('BINDING_WRITE_FAILED', `binding cannot be persisted: ${bindingPath}`, {
      bindingPath,
      errorCode: error && error.code,
    });
  }
}

/**
 * lstat-only description of the exact lock path. Never follows a symlink and
 * never reads file contents. Used solely for actionable WORKTREE_BUSY details.
 */
function describeLockEntry(lockPath) {
  try {
    const stats = fs.lstatSync(lockPath);
    return {
      kind: stats.isSymbolicLink()
        ? 'symlink'
        : stats.isFile()
          ? 'file'
          : stats.isDirectory()
            ? 'directory'
            : 'other',
      size: stats.size,
      mtime: stats.mtime instanceof Date ? stats.mtime.toISOString() : null,
    };
  } catch (error) {
    if (error && error.code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'unreadable', errorCode: error && error.code };
  }
}

/**
 * Advisory PID probe for diagnostics only. It is deliberately never used to
 * reclaim a lock: ESRCH can be misleading across PID namespaces and a reused
 * PID can belong to an unrelated live process.
 */
function probeOwnerPid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error && error.code === 'ESRCH') return false;
    if (error && error.code === 'EPERM') return true;
    return null;
  }
}

/**
 * Read lock metadata without following a symlink and without reading more than
 * MAX_LOCK_FILE_BYTES from a non-regular file. O_NOFOLLOW/O_NONBLOCK are used
 * where available; fstat is the final authority on file type. Returns null for
 * missing, malformed or unsafe entries so callers fail closed.
 */
function readLockOwner(lockPath) {
  const constants = fs.constants || {};
  let flags = typeof constants.O_RDONLY === 'number' ? constants.O_RDONLY : 0;
  // Avoid platform-specific open-flag failures on Windows; the lstat check
  // above remains the symlink guard there.
  if (process.platform !== 'win32') {
    if (typeof constants.O_NOFOLLOW === 'number') flags |= constants.O_NOFOLLOW;
    if (typeof constants.O_NONBLOCK === 'number') flags |= constants.O_NONBLOCK;
  }

  let descriptor = null;
  try {
    // On platforms without O_NOFOLLOW (notably Windows) this rejects the
    // common symlink case before opening. fstat validates the opened object.
    const linkStats = fs.lstatSync(lockPath);
    if (linkStats.isSymbolicLink() || !linkStats.isFile()) return null;
    if (linkStats.size > MAX_LOCK_FILE_BYTES) return null;

    descriptor = fs.openSync(lockPath, flags);
    const stats = fs.fstatSync(descriptor);
    if (!stats.isFile() || stats.size > MAX_LOCK_FILE_BYTES) return null;

    const buffer = Buffer.allocUnsafe(MAX_LOCK_FILE_BYTES);
    const bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, 0);
    const parsed = JSON.parse(buffer.toString('utf8', 0, bytesRead));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

    const owner = {
      pid: typeof parsed.pid === 'number' ? parsed.pid : null,
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : null,
    };
    // Only present for locks created by this helper; externally created lock
    // files (including test fixtures) keep the minimal { pid, startedAt }
    // diagnostic shape.
    if (typeof parsed.token === 'string') owner.token = parsed.token;
    return owner;
  } catch {
    return null;
  } finally {
    if (descriptor !== null) {
      try {
        fs.closeSync(descriptor);
      } catch {
        // Best-effort descriptor cleanup.
      }
    }
  }
}

function acquireLock(lockPath) {
  let descriptor;
  try {
    descriptor = fs.openSync(lockPath, 'wx', 0o600);
  } catch (error) {
    if (error && error.code === 'EEXIST') {
      const owner = readLockOwner(lockPath);
      const ownerAlive = owner ? probeOwnerPid(owner.pid) : null;
      fail(
        'WORKTREE_BUSY',
        `another worktree binding operation holds the scope lock: ${lockPath} (fail-closed; see details.hint)`,
        {
          lockPath,
          owner,
          ownerAlive,
          lockEntry: describeLockEntry(lockPath),
          hint:
            'No automatic stale-lock reclamation is performed. Confirm the owner process is gone, verify this exact path is a regular file (do not follow a symlink), then remove only that lock file manually. The binding and managed worktree are untouched.',
        }
      );
    }
    fail('BINDING_WRITE_FAILED', `scope lock cannot be created: ${lockPath}`, {
      lockPath,
      errorCode: error && error.code,
    });
  }

  // The token lets release avoid unlinking a lock file that was externally
  // replaced between acquisition and release.
  const token = crypto.randomBytes(16).toString('hex');
  let bodyWritten = false;
  try {
    fs.writeFileSync(
      descriptor,
      `${JSON.stringify({
        pid: process.pid,
        startedAt: new Date().toISOString(),
        token,
      })}\n`,
      'utf8'
    );
    fs.fsyncSync(descriptor);
    bodyWritten = true;
  } catch {
    // The exclusive lock is already held even if its diagnostic body failed.
  }

  let released = false;
  return function releaseLock() {
    if (released) return;
    released = true;
    try {
      fs.closeSync(descriptor);
    } catch {
      // Best-effort descriptor cleanup.
    }
    try {
      // The token is the only safe proof that the entry at lockPath is still
      // the file this acquisition created. Without a written token (extremely
      // rare fs failure) leave the lock in place: a stale lock is recoverable
      // manually, while deleting a replaced/foreign entry is not acceptable.
      const owner = readLockOwner(lockPath);
      if (bodyWritten && owner && owner.token === token) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      // Best-effort lock cleanup; anything unproven stays fail-closed.
    }
  };
}

function validateBindingRecord(record, context) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    fail('BINDING_INVALID', 'binding record must be a JSON object', {
      bindingPath: context.bindingPath,
    });
  }
  if (record.schemaVersion !== WORKTREE_BINDING_SCHEMA_VERSION) {
    fail('BINDING_INVALID', 'binding schemaVersion is not supported', {
      bindingPath: context.bindingPath,
      schemaVersion: record.schemaVersion,
    });
  }
  if (record.state !== 'creating' && record.state !== 'active') {
    fail('BINDING_INVALID', 'binding state must be "creating" or "active"', {
      bindingPath: context.bindingPath,
      state: record.state,
    });
  }
  if (!record.scope || typeof record.scope !== 'object' || Array.isArray(record.scope)) {
    fail('BINDING_INVALID', 'binding scope is missing', {
      bindingPath: context.bindingPath,
    });
  }
  if (
    record.scope.profileId !== context.profileId ||
    record.scope.taskId !== context.taskId
  ) {
    fail('BINDING_SCOPE_MISMATCH', 'binding belongs to a different profile/task scope', {
      bindingPath: context.bindingPath,
      expected: { profileId: context.profileId, taskId: context.taskId },
      actual: record.scope,
    });
  }
  if (record.scopeKey !== context.scopeKey) {
    fail('BINDING_INVALID', 'binding scopeKey does not match its scope', {
      bindingPath: context.bindingPath,
    });
  }

  for (const key of ['repoRoot', 'commonDir', 'worktreeRoot', 'worktreePath']) {
    if (
      typeof record[key] !== 'string' ||
      !path.isAbsolute(record[key]) ||
      record[key].includes('\0')
    ) {
      fail('BINDING_INVALID', `binding ${key} must be an absolute path`, {
        bindingPath: context.bindingPath,
        field: key,
      });
    }
  }

  if (record.state === 'active') {
    if (
      typeof record.worktreeGitDir !== 'string' ||
      !path.isAbsolute(record.worktreeGitDir) ||
      record.worktreeGitDir.includes('\0')
    ) {
      fail('BINDING_INVALID', 'active binding worktreeGitDir must be an absolute path', {
        bindingPath: context.bindingPath,
      });
    }
  } else if (record.worktreeGitDir !== null) {
    fail('BINDING_INVALID', 'creating binding worktreeGitDir must be null', {
      bindingPath: context.bindingPath,
    });
  }

  if (
    typeof record.baseRef !== 'string' ||
    record.baseRef.length === 0 ||
    record.baseRef.length > MAX_REF_LENGTH ||
    record.baseRef.trim() !== record.baseRef ||
    /\s/.test(record.baseRef) ||
    CONTROL_CHARACTER_PATTERN.test(record.baseRef) ||
    LEADING_DASH_PATTERN.test(record.baseRef)
  ) {
    fail('BINDING_INVALID', 'binding baseRef is invalid', {
      bindingPath: context.bindingPath,
    });
  }
  if (
    typeof record.baseCommit !== 'string' ||
    !FULL_COMMIT_PATTERN.test(record.baseCommit)
  ) {
    fail('BINDING_INVALID', 'binding baseCommit is not a full commit id', {
      bindingPath: context.bindingPath,
    });
  }
  if (typeof record.createdAt !== 'string' || typeof record.updatedAt !== 'string') {
    fail('BINDING_INVALID', 'binding timestamps are missing', {
      bindingPath: context.bindingPath,
    });
  }
  if (!isInside(record.worktreeRoot, record.worktreePath)) {
    fail('BINDING_INVALID', 'binding worktreePath is outside its managed worktreeRoot', {
      bindingPath: context.bindingPath,
    });
  }
  return record;
}

function assertBindingIdentity(record, context) {
  if (
    record.repoRoot !== context.repo.repoRoot ||
    record.commonDir !== context.repo.commonDir
  ) {
    fail(
      'BINDING_REPO_MISMATCH',
      'this profile/task scope is already bound to a different repository',
      {
        bindingPath: context.bindingPath,
        bound: { repoRoot: record.repoRoot, commonDir: record.commonDir },
        requested: context.repo,
      }
    );
  }
  if (record.worktreeRoot !== context.worktreeRoot) {
    fail(
      'BINDING_WORKTREE_ROOT_MISMATCH',
      'this profile/task scope is already bound to a different managed worktree root',
      {
        bindingPath: context.bindingPath,
        bound: record.worktreeRoot,
        requested: context.worktreeRoot,
      }
    );
  }
  if (record.worktreePath !== context.worktreePath) {
    fail('BINDING_PATH_MISMATCH', 'binding worktreePath does not match the managed allocation', {
      bindingPath: context.bindingPath,
      bound: record.worktreePath,
      expected: context.worktreePath,
    });
  }
}

function assertRequestedBase(record, context) {
  if (context.baseRefProvided && record.baseRef !== context.baseRef) {
    fail(
      'BINDING_BASE_MISMATCH',
      'this profile/task scope is already pinned to a different base ref',
      {
        bindingPath: context.bindingPath,
        bound: record.baseRef,
        requested: context.baseRef,
      }
    );
  }
  if (context.expectedBaseCommit && record.baseCommit !== context.expectedBaseCommit) {
    fail(
      'BINDING_BASE_MISMATCH',
      'this profile/task scope is already pinned to a different base commit',
      {
        bindingPath: context.bindingPath,
        bound: record.baseCommit,
        requested: context.expectedBaseCommit,
      }
    );
  }
}

// ---------------------------------------------------------------------------
// Linked-worktree verification (read-only)
// ---------------------------------------------------------------------------

function listRegisteredWorktreePaths(git, repoRoot) {
  const result = git(['worktree', 'list', '--porcelain'], repoRoot, {
    allowFailure: true,
  });
  if (result.status !== 0) {
    fail('GIT_COMMAND_FAILED', 'git worktree list failed', {
      cwd: repoRoot,
      status: result.status,
      stderr: truncate(result.stderr.trim(), 2000),
    });
  }
  const paths = [];
  for (const line of result.stdout.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      paths.push(line.slice('worktree '.length));
    }
  }
  return paths;
}

function isRegisteredWorktree(git, repoRoot, worktreePath) {
  for (const registered of listRegisteredWorktreePaths(git, repoRoot)) {
    const resolved = path.resolve(repoRoot, registered);
    if (resolved === worktreePath) return true;
    const canonical = realpath(resolved);
    if (canonical !== null && canonical === worktreePath) return true;
  }
  return false;
}

function verifyWorktree(context, record) {
  const { worktreePath, commonDir, baseCommit } = record;
  const { git } = context;

  if (!isInside(context.worktreeRoot, worktreePath)) {
    fail('BINDING_PATH_MISMATCH', 'bound worktree is outside the managed root', {
      worktreePath,
      worktreeRoot: context.worktreeRoot,
    });
  }

  let pathStats;
  try {
    pathStats = fs.lstatSync(worktreePath);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      fail('WORKTREE_MISSING', `bound worktree is missing: ${worktreePath}`, {
        worktreePath,
      });
    }
    fail('WORKTREE_PATH_OCCUPIED', `bound worktree cannot be inspected: ${worktreePath}`, {
      worktreePath,
      errorCode: error && error.code,
    });
  }
  if (pathStats.isSymbolicLink()) {
    fail('WORKTREE_PATH_SYMLINK', `bound worktree path is a symbolic link: ${worktreePath}`, {
      worktreePath,
    });
  }
  if (!pathStats.isDirectory()) {
    fail('WORKTREE_PATH_OCCUPIED', `bound worktree path is not a directory: ${worktreePath}`, {
      worktreePath,
    });
  }

  // The stored path is canonical. Any redirection (replaced parent symlink,
  // moved directory, replaced worktree) must not silently pass verification.
  const canonicalWorktree = realpath(worktreePath);
  if (!canonicalWorktree || canonicalWorktree !== worktreePath) {
    fail(
      'WORKTREE_PATH_SYMLINK',
      `bound worktree no longer resolves to its canonical path: ${worktreePath}`,
      { worktreePath, resolved: canonicalWorktree }
    );
  }

  // A linked worktree has a `.git` file, not a `.git` directory. This also
  // distinguishes it from the primary checkout.
  const dotGitFile = path.join(worktreePath, '.git');
  let dotGitStats;
  try {
    dotGitStats = fs.lstatSync(dotGitFile);
  } catch (error) {
    fail('WORKTREE_NOT_LINKED', `bound worktree has no .git file: ${dotGitFile}`, {
      worktreePath,
      errorCode: error && error.code,
    });
  }
  if (!dotGitStats.isFile() || dotGitStats.isSymbolicLink()) {
    fail('WORKTREE_NOT_LINKED', `bound worktree .git is not a regular file: ${dotGitFile}`, {
      worktreePath,
    });
  }

  let dotGitText;
  try {
    dotGitText = fs.readFileSync(dotGitFile, 'utf8');
  } catch (error) {
    fail('WORKTREE_NOT_LINKED', `bound worktree .git file cannot be read: ${dotGitFile}`, {
      worktreePath,
      errorCode: error && error.code,
    });
  }
  // Preserve path-internal/trailing spaces: strip only the CR/LF line ending.
  const gitDirMatch = /^gitdir: (.*?)\r?$/m.exec(dotGitText);
  if (!gitDirMatch) {
    fail('WORKTREE_NOT_LINKED', `bound worktree .git file has no gitdir entry: ${dotGitFile}`, {
      worktreePath,
    });
  }
  const rawGitDir = gitDirMatch[1];
  const absoluteGitDir = path.isAbsolute(rawGitDir)
    ? rawGitDir
    : path.resolve(worktreePath, rawGitDir);
  const canonicalGitDir = realpath(absoluteGitDir);
  if (!canonicalGitDir) {
    fail('WORKTREE_GIT_DIR_INVALID', `worktree gitdir cannot be canonicalized: ${rawGitDir}`, {
      worktreePath,
      gitDir: absoluteGitDir,
    });
  }
  let gitDirStats;
  try {
    gitDirStats = fs.statSync(canonicalGitDir);
  } catch (error) {
    fail('WORKTREE_GIT_DIR_INVALID', `worktree gitdir is not accessible: ${canonicalGitDir}`, {
      worktreePath,
      gitDir: canonicalGitDir,
      errorCode: error && error.code,
    });
  }
  if (!gitDirStats.isDirectory()) {
    fail('WORKTREE_GIT_DIR_INVALID', `worktree gitdir is not a directory: ${canonicalGitDir}`, {
      worktreePath,
      gitDir: canonicalGitDir,
    });
  }

  // Linked worktree admin state must live under <commonDir>/worktrees. This
  // rejects a `.git` file that points at the primary checkout or a foreign
  // repository's admin directory.
  const worktreesRoot = path.join(commonDir, 'worktrees');
  if (!isInside(worktreesRoot, canonicalGitDir)) {
    fail(
      'WORKTREE_IDENTITY_MISMATCH',
      'worktree gitdir is not under the bound repository common-dir/worktrees',
      { worktreePath, gitDir: canonicalGitDir, commonDir }
    );
  }
  if (record.worktreeGitDir && record.worktreeGitDir !== canonicalGitDir) {
    fail('WORKTREE_IDENTITY_MISMATCH', 'worktree gitdir differs from the persisted binding', {
      worktreePath,
      bound: record.worktreeGitDir,
      actual: canonicalGitDir,
    });
  }

  // Git's admin dir stores a back-pointer to the worktree's `.git` file.
  const backPointerFile = path.join(canonicalGitDir, 'gitdir');
  let backPointerText;
  try {
    backPointerText = fs.readFileSync(backPointerFile, 'utf8');
  } catch (error) {
    fail('WORKTREE_IDENTITY_MISMATCH', 'worktree gitdir has no gitdir back-pointer', {
      worktreePath,
      gitDir: canonicalGitDir,
      errorCode: error && error.code,
    });
  }
  const backPointerRaw = stripLineEnding(backPointerText);
  if (!backPointerRaw) {
    fail('WORKTREE_IDENTITY_MISMATCH', 'worktree gitdir back-pointer is empty', {
      worktreePath,
      gitDir: canonicalGitDir,
    });
  }
  const backPointerAbsolute = path.isAbsolute(backPointerRaw)
    ? backPointerRaw
    : path.resolve(canonicalGitDir, backPointerRaw);
  const backPointerCanonical = realpath(backPointerAbsolute);
  const dotGitCanonical = realpath(dotGitFile);
  if (
    !backPointerCanonical ||
    !dotGitCanonical ||
    backPointerCanonical !== dotGitCanonical
  ) {
    fail(
      'WORKTREE_IDENTITY_MISMATCH',
      'worktree gitdir back-pointer does not identify this worktree',
      {
        worktreePath,
        gitDir: canonicalGitDir,
        backPointer: backPointerCanonical,
        dotGit: dotGitCanonical,
      }
    );
  }

  // Independent Git identity checks. Every returned path is canonicalized and
  // compared exactly; prefix/case-insensitive matching is deliberately absent.
  const commonResult = git(['rev-parse', '--git-common-dir'], worktreePath, {
    allowFailure: true,
  });
  if (commonResult.status !== 0) {
    fail('WORKTREE_IDENTITY_MISMATCH', 'git could not resolve worktree common-dir', {
      worktreePath,
      stderr: truncate(commonResult.stderr.trim(), 2000),
    });
  }
  const commonRaw = stripLineEnding(commonResult.stdout);
  const commonAbsolute = path.isAbsolute(commonRaw)
    ? commonRaw
    : path.resolve(worktreePath, commonRaw);
  const commonCanonical = realpath(commonAbsolute);
  if (commonCanonical !== commonDir) {
    fail('WORKTREE_IDENTITY_MISMATCH', 'worktree common-dir differs from the binding', {
      worktreePath,
      bound: commonDir,
      actual: commonCanonical,
    });
  }

  // `--absolute-git-dir` avoids Git versions that print a cwd-relative path
  // for linked worktrees; the result is still canonicalized and compared.
  const gitDirResult = git(['rev-parse', '--absolute-git-dir'], worktreePath, {
    allowFailure: true,
  });
  if (gitDirResult.status !== 0) {
    fail('WORKTREE_IDENTITY_MISMATCH', 'git could not resolve worktree gitdir', {
      worktreePath,
      stderr: truncate(gitDirResult.stderr.trim(), 2000),
    });
  }
  const gitDirRaw = stripLineEnding(gitDirResult.stdout);
  const gitDirAbsolute = path.isAbsolute(gitDirRaw)
    ? gitDirRaw
    : path.resolve(worktreePath, gitDirRaw);
  const gitDirCanonical = realpath(gitDirAbsolute);
  if (gitDirCanonical !== canonicalGitDir) {
    fail('WORKTREE_IDENTITY_MISMATCH', 'worktree git-dir differs from its .git pointer', {
      worktreePath,
      expected: canonicalGitDir,
      actual: gitDirCanonical,
    });
  }

  const topLevelResult = git(['rev-parse', '--show-toplevel'], worktreePath, {
    allowFailure: true,
  });
  if (topLevelResult.status !== 0) {
    fail('WORKTREE_IDENTITY_MISMATCH', 'git could not resolve worktree top-level', {
      worktreePath,
      stderr: truncate(topLevelResult.stderr.trim(), 2000),
    });
  }
  const topLevelCanonical = realpath(stripLineEnding(topLevelResult.stdout));
  if (topLevelCanonical !== worktreePath) {
    fail('WORKTREE_IDENTITY_MISMATCH', 'worktree top-level differs from the binding', {
      worktreePath,
      actual: topLevelCanonical,
    });
  }

  // The managed worktree must stay detached so it cannot share a branch with
  // the user's checkout or another managed worktree.
  const symbolic = git(['symbolic-ref', '-q', 'HEAD'], worktreePath, {
    allowFailure: true,
  });
  if (symbolic.status === 0) {
    fail('WORKTREE_NOT_DETACHED', 'managed worktree HEAD is attached to a branch', {
      worktreePath,
      branch: symbolic.stdout.trim(),
    });
  }
  if (symbolic.status !== 1) {
    fail('GIT_COMMAND_FAILED', 'git symbolic-ref failed unexpectedly', {
      cwd: worktreePath,
      status: symbolic.status,
      stderr: truncate(symbolic.stderr.trim(), 2000),
    });
  }

  const headResult = git(
    ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}'],
    worktreePath,
    { allowFailure: true }
  );
  if (headResult.status !== 0) {
    fail('WORKTREE_HEAD_INVALID', 'git could not resolve the managed worktree HEAD', {
      worktreePath,
      stderr: truncate(headResult.stderr.trim(), 2000),
    });
  }
  const headCommit = headResult.stdout.trim();
  if (!FULL_COMMIT_PATTERN.test(headCommit)) {
    fail('WORKTREE_HEAD_INVALID', 'managed worktree HEAD is not a full commit id', {
      worktreePath,
      head: truncate(headResult.stdout.trim(), 500),
    });
  }

  if (headCommit !== baseCommit) {
    // Commits made inside the managed worktree after binding are legitimate
    // and must be preserved. They are accepted only when the pinned base is an
    // ancestor; anything else is a reassignment/tampering signal.
    const ancestor = git(
      ['merge-base', '--is-ancestor', baseCommit, headCommit],
      worktreePath,
      { allowFailure: true }
    );
    if (ancestor.status === 1) {
      fail(
        'WORKTREE_HEAD_MISMATCH',
        'managed worktree HEAD is not the pinned base commit or its descendant',
        { worktreePath, baseCommit, headCommit }
      );
    }
    if (ancestor.status !== 0) {
      fail('GIT_COMMAND_FAILED', 'git merge-base --is-ancestor failed unexpectedly', {
        cwd: worktreePath,
        status: ancestor.status,
        stderr: truncate(ancestor.stderr.trim(), 2000),
      });
    }
  }

  return { headCommit, worktreeGitDir: canonicalGitDir };
}

// ---------------------------------------------------------------------------
// Core binding flow
// ---------------------------------------------------------------------------

const ALLOWED_OPTIONS = Object.freeze(
  new Set([
    'repoRoot',
    'worktreeRoot',
    'profileId',
    'taskId',
    'baseRef',
    'baseCommit',
    'bindingDir',
    'gitRunner',
    'now',
  ])
);

function normalizeOptions(options) {
  assertPlainObject(options, 'options');
  for (const key of Object.keys(options)) {
    if (!ALLOWED_OPTIONS.has(key)) {
      fail('INVALID_OPTIONS', `unknown option: ${key}`);
    }
  }
  if (options.repoRoot === undefined) {
    fail('REPO_ROOT_REQUIRED', 'options.repoRoot is required');
  }
  if (options.worktreeRoot === undefined) {
    fail('WORKTREE_ROOT_REQUIRED', 'options.worktreeRoot is required');
  }
  const profileId = assertIdentityString(
    options.profileId,
    'profileId',
    'PROFILE_ID_INVALID'
  );
  const taskId = assertIdentityString(options.taskId, 'taskId', 'TASK_ID_INVALID');
  const baseRefProvided = options.baseRef !== undefined;
  const baseRef = validateBaseRef(options.baseRef);
  const expectedBaseCommit = validateExpectedBaseCommit(options.baseCommit);
  if (options.gitRunner !== undefined && typeof options.gitRunner !== 'function') {
    fail('INVALID_OPTIONS', 'gitRunner must be a function');
  }
  if (options.now !== undefined && typeof options.now !== 'function') {
    fail('INVALID_OPTIONS', 'now must be a function');
  }
  if (options.bindingDir !== undefined && typeof options.bindingDir !== 'string') {
    fail('BINDING_DIR_INVALID', 'bindingDir must be an absolute path');
  }
  return {
    repoRootInput: options.repoRoot,
    worktreeRootInput: options.worktreeRoot,
    bindingDirInput: options.bindingDir,
    profileId,
    taskId,
    baseRef,
    baseRefProvided,
    expectedBaseCommit,
    gitRunner: options.gitRunner,
    now: options.now,
  };
}

function resolveScopePaths(options, repo) {
  const { profileId, taskId } = options;
  const scopeKey = deriveScopeKey(profileId, taskId);

  const worktreeRoot = resolveManagedDirectory(options.worktreeRootInput, {
    field: 'worktreeRoot',
    codes: {
      notAbsolute: 'WORKTREE_ROOT_NOT_ABSOLUTE',
      missing: 'WORKTREE_ROOT_UNAVAILABLE',
      notDirectory: 'WORKTREE_ROOT_NOT_DIRECTORY',
      unavailable: 'WORKTREE_ROOT_UNAVAILABLE',
    },
    check(candidate) {
      if (candidate === repo.repoRoot || isInside(repo.repoRoot, candidate)) {
        fail(
          'WORKTREE_ROOT_INSIDE_REPO',
          'worktreeRoot must not be inside the repository working tree',
          { worktreeRoot: candidate, repoRoot: repo.repoRoot }
        );
      }
      if (candidate === repo.commonDir || isInside(repo.commonDir, candidate)) {
        fail(
          'WORKTREE_ROOT_INSIDE_GIT_DIR',
          'worktreeRoot must not be inside the repository Git directory',
          { worktreeRoot: candidate, commonDir: repo.commonDir }
        );
      }
    },
  });

  const bindingDirInput =
    options.bindingDirInput === undefined
      ? path.join(worktreeRoot, BINDING_DIRECTORY_NAME)
      : options.bindingDirInput;
  const bindingDir = resolveManagedDirectory(bindingDirInput, {
    field: 'bindingDir',
    codes: bindingDirectoryErrors(),
    check(candidate) {
      if (candidate === worktreeRoot || !isInside(worktreeRoot, candidate)) {
        fail(
          'BINDING_DIR_OUTSIDE_ROOT',
          'bindingDir must be a child directory of worktreeRoot',
          { bindingDir: candidate, worktreeRoot }
        );
      }
      // worktreeRoot is allowed to enclose the repository (for example when
      // worktrees live beside a checkout). The control directory still must
      // never cause lock/binding writes inside the user's checkout or Git dir.
      if (candidate === repo.repoRoot || isInside(repo.repoRoot, candidate)) {
        fail(
          'BINDING_DIR_INVALID',
          'bindingDir must not be inside the repository working tree',
          { bindingDir: candidate, repoRoot: repo.repoRoot }
        );
      }
      if (candidate === repo.commonDir || isInside(repo.commonDir, candidate)) {
        fail(
          'BINDING_DIR_INVALID',
          'bindingDir must not be inside the repository Git directory',
          { bindingDir: candidate, commonDir: repo.commonDir }
        );
      }
    },
  });

  const worktreePath = path.join(
    worktreeRoot,
    deriveWorktreeDirectoryName(profileId, taskId, scopeKey)
  );
  if (!isInside(worktreeRoot, worktreePath)) {
    fail('INVALID_OPTIONS', 'derived worktree path escaped the managed root', {
      worktreeRoot,
      worktreePath,
    });
  }
  if (worktreePath === bindingDir || isInside(bindingDir, worktreePath)) {
    fail('INVALID_OPTIONS', 'derived worktree path overlaps the binding directory', {
      bindingDir,
      worktreePath,
    });
  }
  if (isInside(worktreePath, bindingDir)) {
    fail('INVALID_OPTIONS', 'bindingDir must not be nested inside the allocated worktree path', {
      bindingDir,
      worktreePath,
    });
  }
  if (worktreePath === repo.repoRoot || isInside(repo.repoRoot, worktreePath)) {
    fail('WORKTREE_ROOT_INSIDE_REPO', 'derived worktree path is inside the repository', {
      worktreePath,
      repoRoot: repo.repoRoot,
    });
  }
  if (worktreePath === repo.commonDir || isInside(repo.commonDir, worktreePath)) {
    fail('INVALID_OPTIONS', 'derived worktree path is inside the repository Git directory', {
      worktreePath,
      commonDir: repo.commonDir,
    });
  }

  return {
    scopeKey,
    worktreeRoot,
    bindingDir,
    bindingPath: path.join(bindingDir, `${scopeKey}.json`),
    lockPath: path.join(bindingDir, `${scopeKey}.lock`),
    worktreePath,
  };
}

function buildResult(record, context, { created, recovered, reused, headCommit }) {
  return {
    created,
    recovered,
    reused,
    bindingPath: context.bindingPath,
    lockPath: context.lockPath,
    binding: {
      ...record,
      scope: { ...record.scope },
    },
    scope: { ...record.scope },
    repoRoot: record.repoRoot,
    commonDir: record.commonDir,
    worktreeRoot: record.worktreeRoot,
    worktreePath: record.worktreePath,
    worktreeGitDir: record.worktreeGitDir,
    baseRef: record.baseRef,
    baseCommit: record.baseCommit,
    headCommit,
  };
}

function createWorktreeFromRecord(context, record, { recovered }) {
  const { git, repo } = context;
  if (entryExists(record.worktreePath)) {
    // Never adopt/delete/overwrite a path that appeared after our check. If it
    // is a valid worktree of ours, a prior `creating` binding path would have
    // verified it before reaching here.
    describePathEntry(record.worktreePath);
  }

  try {
    fs.mkdirSync(path.dirname(record.worktreePath), { recursive: true, mode: 0o700 });
  } catch (error) {
    fail('WORKTREE_CREATE_FAILED', 'could not prepare the managed worktree parent', {
      worktreePath: record.worktreePath,
      errorCode: error && error.code,
    });
  }

  const add = git(
    ['worktree', 'add', '--detach', '--', record.worktreePath, record.baseCommit],
    repo.repoRoot,
    { allowFailure: true }
  );
  if (add.status !== 0) {
    fail('WORKTREE_CREATE_FAILED', 'git worktree add failed', {
      worktreePath: record.worktreePath,
      baseCommit: record.baseCommit,
      status: add.status,
      stderr: truncate(add.stderr.trim(), 4000),
    });
  }

  // Verify the worktree we just created before marking the binding active. A
  // failure here leaves the binding in `creating` state and the worktree in
  // place; a later call may recover it, and nothing is ever deleted.
  const verified = verifyWorktree(context, record);
  const activeRecord = {
    ...record,
    state: 'active',
    worktreeGitDir: verified.worktreeGitDir,
    updatedAt: timestamp(context.now),
  };
  writeBindingFile(context.bindingPath, activeRecord);

  return buildResult(activeRecord, context, {
    created: !recovered,
    recovered,
    reused: false,
    headCommit: verified.headCommit,
  });
}

function bindLocked(context) {
  const { git, repo, bindingPath } = context;

  const existing = readBindingFile(bindingPath);
  if (existing !== undefined) {
    const record = validateBindingRecord(existing, context);
    assertBindingIdentity(record, context);
    assertRequestedBase(record, context);

    if (entryExists(record.worktreePath)) {
      const verified = verifyWorktree(context, record);
      let activeRecord = record;
      if (record.state !== 'active' || record.worktreeGitDir !== verified.worktreeGitDir) {
        activeRecord = {
          ...record,
          state: 'active',
          worktreeGitDir: verified.worktreeGitDir,
          updatedAt: timestamp(context.now),
        };
        writeBindingFile(bindingPath, activeRecord);
      }
      return buildResult(activeRecord, context, {
        created: false,
        recovered: record.state !== 'active',
        reused: record.state === 'active',
        headCommit: verified.headCommit,
      });
    }

    // The binding is durable but the directory is gone. Recreate only when
    // Git has no admin registration for it. A stale registration is not
    // pruned here: pruning/removing worktree metadata is a caller/user action.
    if (isRegisteredWorktree(git, repo.repoRoot, record.worktreePath)) {
      fail(
        'WORKTREE_MISSING',
        'bound worktree is missing but still registered with Git; prune it manually before retrying',
        { worktreePath: record.worktreePath, worktreeGitDir: record.worktreeGitDir }
      );
    }

    const creatingRecord = {
      ...record,
      state: 'creating',
      worktreeGitDir: null,
      updatedAt: timestamp(context.now),
    };
    writeBindingFile(bindingPath, creatingRecord);
    return createWorktreeFromRecord(context, creatingRecord, { recovered: true });
  }

  // New binding: resolve and pin the requested commit exactly once.
  const baseCommit = resolveBaseCommit(
    git,
    repo.repoRoot,
    context.baseRef,
    context.expectedBaseCommit
  );
  if (entryExists(context.worktreePath)) {
    describePathEntry(context.worktreePath);
  }

  const nowIso = timestamp(context.now);
  const record = {
    schemaVersion: WORKTREE_BINDING_SCHEMA_VERSION,
    state: 'creating',
    scope: { profileId: context.profileId, taskId: context.taskId },
    scopeKey: context.scopeKey,
    repoRoot: repo.repoRoot,
    commonDir: repo.commonDir,
    worktreeRoot: context.worktreeRoot,
    worktreePath: context.worktreePath,
    worktreeGitDir: null,
    baseRef: context.baseRef,
    baseCommit,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  writeBindingFile(bindingPath, record);
  return createWorktreeFromRecord(context, record, { recovered: false });
}

/**
 * Create, recover or safely reuse the isolated worktree bound to one
 * (profileId, taskId) scope of one explicitly configured local repository.
 *
 * @param {object} options
 * @param {string} options.repoRoot      Absolute path to the exact top-level of
 *                                       an ordinary local Git working tree.
 * @param {string} options.worktreeRoot  Absolute managed root for allocated
 *                                       worktrees. Created if missing.
 * @param {string} options.profileId     Non-empty profile identity (scope half).
 * @param {string} options.taskId        Non-empty task identity (scope half).
 * @param {string} [options.baseRef]     Revision to pin; defaults to HEAD of
 *                                       the explicit repoRoot.
 * @param {string} [options.baseCommit]  Optional full commit id that baseRef
 *                                       must resolve to; mismatches fail.
 * @param {string} [options.bindingDir]  Optional child of worktreeRoot for
 *                                       binding JSON/lock files. Defaults to
 *                                       `<worktreeRoot>/.cortex-bindings`.
 * @param {Function} [options.gitRunner] Injection seam (see module header).
 * @param {Function} [options.now]       Clock injection for timestamps.
 * @returns {object} Binding view (exact canonical paths, pinned baseCommit,
 *                   verified headCommit and flags):
 *   - `created`: this call wrote a new binding and created its worktree.
 *   - `recovered`: this call adopted a persisted `creating` binding or
 *     recreated a missing worktree from an existing binding.
 *   - `reused`: an active binding and its verified worktree were returned
 *     without mutating the worktree.
 *   `bindingPath` is the persisted JSON file; `lockPath` is its deterministic
 *   scope-lock path (not held after the call returns).
 * @throws {WorktreeBindingError} Fail-closed with a stable `code`. A
 *   WORKTREE_BUSY error includes `lockPath`, `owner` (pid/startedAt when
 *   readable), an advisory `ownerAlive` probe, an lstat-only `lockEntry`
 *   description and a manual-recovery `hint`. Stale locks are never reclaimed
 *   automatically, never time-expired and never followed through symlinks.
 */
export function bindWorktree(options = {}) {
  const normalized = normalizeOptions(options);
  const git = createGitRunner(normalized.gitRunner);
  const repo = resolveRepoIdentity(normalized.repoRootInput, git);
  const scopePaths = resolveScopePaths(normalized, repo);

  const context = {
    git,
    repo,
    profileId: normalized.profileId,
    taskId: normalized.taskId,
    scopeKey: scopePaths.scopeKey,
    worktreeRoot: scopePaths.worktreeRoot,
    bindingDir: scopePaths.bindingDir,
    bindingPath: scopePaths.bindingPath,
    lockPath: scopePaths.lockPath,
    worktreePath: scopePaths.worktreePath,
    baseRef: normalized.baseRef,
    baseRefProvided: normalized.baseRefProvided,
    expectedBaseCommit: normalized.expectedBaseCommit,
    now: normalized.now,
  };

  const releaseLock = acquireLock(context.lockPath);
  try {
    return bindLocked(context);
  } finally {
    releaseLock();
  }
}

/** Default 60s timeout, 64 MiB output limit, argv-only synchronous Git. */
export const WORKTREE_BINDING_LIMITS = Object.freeze({
  gitTimeoutMs: GIT_TIMEOUT_MS,
  gitMaxBufferBytes: GIT_MAX_BUFFER,
  bindingSchemaVersion: WORKTREE_BINDING_SCHEMA_VERSION,
});
