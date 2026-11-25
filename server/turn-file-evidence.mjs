import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

/**
 * Per-turn file evidence for Cortex completion reports.
 *
 * This module is deliberately complete (not an excerpt): Core wires it into a
 * turn-scoped capability scope, the Cortex capability extension sends bounded
 * before/after observations for named write/edit tools, and Core finalizes the
 * ledger once immediately before the terminal done event.
 *
 * Design constraints:
 * - Only paths the tools actually named are ever read.
 * - Observations are bounded by file count, text bytes, hash bytes and LCS
 *   work. Oversized/non-text files keep a binary flag but omit line counts.
 * - Repeated writes are collapsed into first-before -> last-after.
 * - Failed/aborted/incomplete observations are dropped.
 * - Absolute paths and symlinks must stay below the canonical workspace root.
 * - Internal and secret paths are never tracked or published.
 * - No temp payload files are written; only metadata leaves this module.
 */

const MAX_PATH_LENGTH = 4096;
const MAX_OBSERVATION_PATHS = 12;
const MAX_PENDING_OBSERVATIONS = 64;
const MAX_TOOL_CALL_ID_LENGTH = 256;
const MAX_BINARY_SAMPLE_BYTES = 8192;

const DEFAULT_MAX_TRACKED_FILES = 200;
const DEFAULT_MAX_CHANGES = 200;
const DEFAULT_MAX_TEXT_BYTES = 1024 * 1024;
const DEFAULT_MAX_HASH_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_LCS_CELLS = 4_000_000;

const INTERNAL_SEGMENTS = new Set([
  '.git',
  '.hg',
  '.svn',
  '.cortex',
  '.cortex-core',
  'node_modules',
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
]);

const SECRET_FILES = new Set([
  '.env',
  '.envrc',
  '.npmrc',
  '.netrc',
  '.git-credentials',
  '.pgpass',
  '.my.cnf',
  '.htpasswd',
  'credentials',
  'credentials.json',
  'secrets.json',
  'secret.json',
  'auth.json',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
]);

const SECRET_EXTENSIONS = ['.pem', '.key', '.p12', '.pfx', '.keystore', '.jks', '.ppk'];

/** File types that may be published or auto-marked as deliverables. */
export const DELIVERABLE_EXTENSIONS = Object.freeze([
  '.md', '.txt', '.csv', '.tsv', '.xlsx', '.docx', '.pdf', '.json', '.html',
  '.zip', '.dmg', '.tar', '.gz',
]);

/**
 * Docs/sheets that may automatically gain purpose:'deliverable' when written
 * through the normal write/edit tool. JSON and source files are deliberately
 * excluded so package manifests or code never become deliverables.
 */
export const AUTO_DELIVERABLE_EXTENSIONS = Object.freeze([
  '.md', '.txt', '.csv', '.tsv', '.xlsx', '.docx', '.pdf', '.html',
]);

const DELIVERABLE_EXTENSION_SET = new Set(DELIVERABLE_EXTENSIONS);
const AUTO_DELIVERABLE_EXTENSION_SET = new Set(AUTO_DELIVERABLE_EXTENSIONS);

function workspaceError(message, code) {
  return Object.assign(new Error(message), { code });
}

function positiveInteger(value, fallback) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function fileExtension(filePath) {
  const base = String(filePath || '').replace(/\\/g, '/').split('/').pop().toLowerCase();
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot) : '';
}

/** Existing MessageArtifact type for a deliverable path (html stays html). */
export function deliverableTypeForPath(filePath) {
  if (!DELIVERABLE_EXTENSION_SET.has(fileExtension(filePath))) return null;
  return /\.html?$/i.test(String(filePath || '')) ? 'html' : 'doc';
}

/**
 * Auto-deliverable purpose for normal write/edit artifacts. Source files and
 * package manifests always return null.
 */
export function deliverablePurposeForPath(filePath) {
  return AUTO_DELIVERABLE_EXTENSION_SET.has(fileExtension(filePath)) ? 'deliverable' : null;
}

/** True for private/internal or credential-bearing workspace paths. */
export function isDeniedWorkspacePath(relativePath) {
  const portable = String(relativePath || '').replace(/\\/g, '/');
  const segments = portable.split('/').filter(Boolean).map((segment) => segment.toLowerCase());
  if (!segments.length) return true;
  if (segments.some((segment) => INTERNAL_SEGMENTS.has(segment))) return true;
  const base = segments[segments.length - 1];
  if (base === '.env' || base.startsWith('.env.')) return true;
  if (SECRET_FILES.has(base)) return true;
  if (SECRET_EXTENSIONS.some((extension) => base.endsWith(extension))) return true;
  for (let index = 0; index < segments.length - 1; index += 1) {
    if (segments[index] === '.config' && ['gcloud', 'gh', 'hub'].includes(segments[index + 1])) {
      return true;
    }
    if (segments[index] === '.docker' && segments[index + 1] === 'config.json') return true;
  }
  return false;
}

/** Resolve the canonical workspace root, rejecting a missing/non-directory root. */
export function canonicalWorkspaceRoot(rootDir) {
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw workspaceError('工作区目录无效', 'INVALID_ROOT');
  }
  let real;
  try {
    real = fs.realpathSync(path.resolve(rootDir));
  } catch {
    throw workspaceError('工作区目录无效', 'INVALID_ROOT');
  }
  let stat;
  try {
    stat = fs.statSync(real);
  } catch {
    throw workspaceError('工作区目录无效', 'INVALID_ROOT');
  }
  if (!stat.isDirectory()) throw workspaceError('工作区目录无效', 'INVALID_ROOT');
  return real;
}

function portableRelativeInside(root, absolutePath) {
  const relative = path.relative(root, absolutePath);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return null;
  }
  return relative.split(path.sep).join('/');
}

function walkWorkspacePath(root, relativePath, mustExist) {
  const parts = relativePath.split('/');
  let current = root;
  for (let index = 0; index < parts.length; index += 1) {
    current = path.join(current, parts[index]);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        if (mustExist) throw workspaceError('文件不存在', 'NOT_FOUND');
        return { rootDir: root, absPath: current, relPath: parts.join('/'), exists: false };
      }
      throw workspaceError('无法访问此路径', 'INACCESSIBLE');
    }
    if (stat.isSymbolicLink()) throw workspaceError('路径包含符号链接', 'SYMLINK_PATH');
    if (index < parts.length - 1) {
      if (!stat.isDirectory()) throw workspaceError('路径不是目录', 'INVALID_PATH');
    } else {
      if (!stat.isFile()) throw workspaceError('路径不是普通文件', 'NOT_A_FILE');
      return { rootDir: root, absPath: current, relPath: parts.join('/'), exists: true, stat };
    }
  }
  throw workspaceError('路径无效', 'INVALID_PATH');
}

/**
 * Resolve a tool-supplied path to a canonical in-root file candidate.
 *
 * Absolute paths are accepted only when they resolve inside the root. Relative
 * paths may use portable separators, but `..` is always rejected. Every
 * existing component must be a non-symlink; the final component must be a
 * regular file when present. `mustExist` additionally requires a real file.
 */
export function resolveWorkspaceFile(rootDir, inputPath, options = {}) {
  const root = options.canonicalRoot || canonicalWorkspaceRoot(rootDir);
  if (typeof inputPath !== 'string') throw workspaceError('路径无效', 'INVALID_PATH');
  const raw = inputPath.trim();
  if (!raw || raw.length > MAX_PATH_LENGTH || raw.includes('\0')) {
    throw workspaceError('路径无效', 'INVALID_PATH');
  }
  const portable = raw.replace(/\\/g, '/');
  let relativePath;
  if (path.isAbsolute(raw) || path.win32.isAbsolute(raw)) {
    const absolute = path.resolve(portable);
    relativePath = portableRelativeInside(root, absolute);
    if (!relativePath) {
      // Tolerate an aliased root prefix (for example /var -> /private/var on
      // macOS) without ever accepting an absolute path outside the root.
      let canonicalCandidate = null;
      try {
        canonicalCandidate = fs.realpathSync(absolute);
      } catch {
        try {
          canonicalCandidate = path.join(fs.realpathSync(path.dirname(absolute)), path.basename(absolute));
        } catch {
          canonicalCandidate = null;
        }
      }
      relativePath = canonicalCandidate ? portableRelativeInside(root, canonicalCandidate) : null;
    }
    if (!relativePath) throw workspaceError('路径不在当前工作区', 'OUTSIDE_ROOT');
  } else {
    const segments = portable.split('/');
    if (segments.some((segment) => segment === '..')) {
      throw workspaceError('路径不在当前工作区', 'OUTSIDE_ROOT');
    }
    relativePath = segments.filter((segment) => segment && segment !== '.').join('/');
  }
  if (!relativePath) throw workspaceError('路径无效', 'INVALID_PATH');
  if (isDeniedWorkspacePath(relativePath)) {
    throw workspaceError('不能访问内部或敏感路径', 'DENIED_PATH');
  }
  return walkWorkspacePath(root, relativePath, Boolean(options.mustExist));
}

/**
 * Validate an existing file for publish_artifact and return its MessageArtifact
 * metadata. No file content is read: only realpath/lstat/enumeration checks.
 */
export function resolveDeliverableFile(rootDir, inputPath, options = {}) {
  const resolved = resolveWorkspaceFile(rootDir, inputPath, { ...options, mustExist: true });
  const type = deliverableTypeForPath(resolved.relPath);
  if (!type) {
    throw workspaceError('仅支持发布文档、表格或常见压缩包', 'UNSUPPORTED_DELIVERABLE');
  }
  const artifact = {
    name: path.basename(resolved.absPath),
    path: resolved.absPath,
    rootDir: resolved.rootDir,
    type,
    purpose: 'deliverable',
  };
  return { artifact, relPath: resolved.relPath, rootDir: resolved.rootDir };
}

function splitLines(text) {
  if (!text) return [];
  const lines = text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * Exact LCS line deltas within a bounded DP budget. Returns null when the
 * comparison exceeds maxCells; callers then omit counts instead of guessing.
 */
export function countLineChanges(beforeText, afterText, maxCells = DEFAULT_MAX_LCS_CELLS) {
  const before = splitLines(String(beforeText ?? ''));
  const after = splitLines(String(afterText ?? ''));
  if (before.length * after.length > maxCells) return null;
  if (!before.length || !after.length) {
    return { additions: after.length, deletions: before.length };
  }
  const long = before.length >= after.length ? before : after;
  const short = before.length >= after.length ? after : before;
  let previous = new Uint32Array(short.length + 1);
  let current = new Uint32Array(short.length + 1);
  for (let i = 1; i <= long.length; i += 1) {
    for (let j = 1; j <= short.length; j += 1) {
      if (long[i - 1] === short[j - 1]) current[j] = previous[j - 1] + 1;
      else current[j] = Math.max(previous[j], current[j - 1]);
    }
    const swap = previous;
    previous = current;
    current = swap;
    current.fill(0);
  }
  const lcs = previous[short.length];
  return { additions: after.length - lcs, deletions: before.length - lcs };
}

function readRange(fd, position, length) {
  if (length <= 0) return Buffer.alloc(0);
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const read = fs.readSync(fd, buffer, offset, length - offset, position + offset);
    if (!read) break;
    offset += read;
  }
  return buffer.subarray(0, offset);
}

function hashFileRange(fd, size, maxHashBytes) {
  const hash = createHash('sha256');
  hash.update(`size:${size};`);
  const chunkSize = 64 * 1024;
  const range = Math.min(size, maxHashBytes);
  const positions = size <= maxHashBytes
    ? [[0, size]]
    : [[0, Math.floor(range / 2)], [size - Math.floor(range / 2), Math.floor(range / 2)]];
  for (const [position, length] of positions) {
    let offset = 0;
    while (offset < length) {
      const chunk = Math.min(chunkSize, length - offset);
      const buffer = readRange(fd, position + offset, chunk);
      if (!buffer.length) break;
      hash.update(buffer);
      offset += buffer.length;
    }
  }
  return hash.digest('hex');
}

function openNoFollow(absPath) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  try {
    return fs.openSync(absPath, flags);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    if (error?.code === 'ELOOP') throw workspaceError('路径包含符号链接', 'SYMLINK_PATH');
    throw workspaceError('无法读取此路径', 'INACCESSIBLE');
  }
}

/**
 * Bounded snapshot of one workspace file: missing, small UTF-8 text, small
 * binary, or large (kind 'large' plus a bounded digest for no-op detection).
 * Never reads more than maxTextBytes/hash sample bytes per observation.
 */
function snapshotPath(resolved, limits) {
  let fd;
  try {
    fd = openNoFollow(resolved.absPath);
  } catch {
    return null;
  }
  if (fd === null) return { path: resolved.relPath, exists: false, kind: 'missing' };
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    const size = stat.size;
    if (size <= limits.maxTextBytes) {
      const buffer = readRange(fd, 0, size);
      const digest = sha256(buffer);
      if (buffer.includes(0)) {
        return { path: resolved.relPath, exists: true, kind: 'binary', binary: true, size, digest };
      }
      let text;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
      } catch {
        return { path: resolved.relPath, exists: true, kind: 'binary', binary: true, size, digest };
      }
      return {
        path: resolved.relPath,
        exists: true,
        kind: 'text',
        binary: false,
        size,
        mode: stat.mode & 0o777,
        digest,
        text,
        lineCount: splitLines(text).length,
      };
    }
    const head = readRange(fd, 0, Math.min(size, MAX_BINARY_SAMPLE_BYTES));
    const binary = head.includes(0);
    return {
      path: resolved.relPath,
      exists: true,
      kind: binary ? 'binary' : 'large',
      binary,
      size,
      digest: hashFileRange(fd, size, limits.maxHashBytes),
    };
  } finally {
    try { fs.closeSync(fd); } catch { /* The snapshot is still usable. */ }
  }
}

function sameSnapshot(before, after) {
  if (!before || !after) return false;
  if (before.exists !== after.exists) return false;
  if (!before.exists) return true;
  if (before.size !== after.size) return false;
  return before.digest === after.digest;
}

function buildChange(relativePath, before, after, limits) {
  if (!before || !after) return null;
  if (!before.exists && !after.exists) return null;
  if (sameSnapshot(before, after)) return null;
  const kind = !before.exists ? 'added' : !after.exists ? 'deleted' : 'modified';
  const binary = Boolean(
    (before.exists && before.binary) || (after.exists && after.binary)
  );
  const change = { path: relativePath, kind };
  if (binary) return { ...change, binary: true };
  if (kind === 'added') {
    if (after.kind === 'text') {
      change.additions = after.lineCount;
      change.deletions = 0;
    }
    return change;
  }
  if (kind === 'deleted') {
    if (before.kind === 'text') {
      change.additions = 0;
      change.deletions = before.lineCount;
    }
    return change;
  }
  if (before.kind === 'text' && after.kind === 'text') {
    const counts = countLineChanges(before.text, after.text, limits.maxLcsCells);
    if (counts) {
      change.additions = counts.additions;
      change.deletions = counts.deletions;
    }
  }
  return change;
}

function normalizeToolCallId(value) {
  if (typeof value !== 'string') return '';
  const id = value.trim();
  return id && id.length <= MAX_TOOL_CALL_ID_LENGTH ? id : '';
}

function normalizePathList(paths) {
  if (!Array.isArray(paths)) return [];
  const seen = new Set();
  const result = [];
  for (const value of paths) {
    if (typeof value !== 'string') continue;
    const candidate = value.trim();
    if (!candidate || candidate.length > MAX_PATH_LENGTH || seen.has(candidate)) continue;
    seen.add(candidate);
    result.push(candidate);
    if (result.length >= MAX_OBSERVATION_PATHS) break;
  }
  return result;
}

/**
 * Create a bounded per-turn evidence ledger.
 *
 * @param {object} options
 * @param {string} options.rootDir Canonical workspace root.
 * @param {string} [options.sessionId] Owning UI session, checked for delegated
 *   change claims.
 */
export function createTurnFileEvidence(options = {}) {
  const root = canonicalWorkspaceRoot(options.rootDir);
  const sessionId = typeof options.sessionId === 'string' ? options.sessionId : null;
  const maxTrackedFiles = positiveInteger(options.maxTrackedFiles, DEFAULT_MAX_TRACKED_FILES);
  const maxChanges = positiveInteger(options.maxChanges, DEFAULT_MAX_CHANGES);
  const limits = {
    maxTextBytes: positiveInteger(options.maxTextBytes, DEFAULT_MAX_TEXT_BYTES),
    maxHashBytes: positiveInteger(options.maxHashBytes, DEFAULT_MAX_HASH_BYTES),
    maxLcsCells: positiveInteger(options.maxLcsCells, DEFAULT_MAX_LCS_CELLS),
  };

  const observations = new Map();
  const exact = new Map();
  const delegated = new Map();
  const droppedPaths = new Set();
  let finalized = false;
  let cached = null;

  function beginObservation({ toolCallId, paths, toolName } = {}) {
    if (finalized) return { observed: 0 };
    const id = normalizeToolCallId(toolCallId);
    if (!id || observations.has(id) || observations.size >= MAX_PENDING_OBSERVATIONS) {
      return { observed: 0 };
    }
    const entries = [];
    const seen = new Set();
    let prospectiveNew = 0;
    for (const candidate of normalizePathList(paths)) {
      let resolved;
      try {
        resolved = resolveWorkspaceFile(root, candidate, { mustExist: false, canonicalRoot: root });
      } catch {
        continue;
      }
      const relativePath = resolved.relPath;
      if (seen.has(relativePath)) continue;
      seen.add(relativePath);
      const existing = exact.get(relativePath);
      if (existing) {
        entries.push({ rel: relativePath, before: existing.before });
        continue;
      }
      if (exact.size + delegated.size + prospectiveNew >= maxTrackedFiles) continue;
      let before;
      try {
        before = snapshotPath(resolved, limits);
      } catch {
        continue;
      }
      if (!before) continue;
      entries.push({ rel: relativePath, before });
      prospectiveNew += 1;
    }
    if (!entries.length) return { observed: 0 };
    observations.set(id, {
      entries,
      toolName: typeof toolName === 'string' ? toolName.slice(0, 64) : '',
    });
    return { observed: entries.length };
  }

  function completeObservation({ toolCallId, isError } = {}) {
    if (finalized) return { recorded: 0 };
    const id = normalizeToolCallId(toolCallId);
    const observation = id ? observations.get(id) : null;
    if (!observation) return { recorded: 0 };
    observations.delete(id);
    if (isError === true) return { recorded: 0 };
    let recorded = 0;
    for (const entry of observation.entries) {
      let resolved;
      try {
        resolved = resolveWorkspaceFile(root, entry.rel, { mustExist: false, canonicalRoot: root });
      } catch {
        continue;
      }
      let after;
      try {
        after = snapshotPath(resolved, limits);
      } catch {
        continue;
      }
      if (!after) continue;
      const existing = exact.get(entry.rel);
      if (existing) {
        if (!sameSnapshot(existing.after, after)) {
          existing.after = after;
          recorded += 1;
        }
        continue;
      }
      if (exact.size + delegated.size >= maxTrackedFiles) {
        if (!sameSnapshot(entry.before, after)) droppedPaths.add(entry.rel);
        continue;
      }
      if (sameSnapshot(entry.before, after)) continue;
      exact.set(entry.rel, { before: entry.before, after });
      recorded += 1;
    }
    return { recorded };
  }

  function abortObservation({ toolCallId } = {}) {
    const id = normalizeToolCallId(toolCallId);
    if (id) observations.delete(id);
    return { aborted: Boolean(id) };
  }

  /**
   * Optional Workbench-delegated paths. Only claims whose kind is known from
   * the existing before/after snapshot are accepted: 'modified' (present in
   * both snapshots) or 'deleted'. Added files are omitted because clean tracked
   * files that were modified would otherwise be misreported as added. Exact
   * write evidence always wins and duplicates are dropped.
   */
  function addDelegatedChanges(changes, claim = {}) {
    if (finalized || !Array.isArray(changes)) return { accepted: 0 };
    if (claim.sessionId !== undefined) {
      if (!sessionId || claim.sessionId !== sessionId) return { accepted: 0 };
    }
    if (claim.rootDir !== undefined) {
      let claimedRoot;
      try {
        claimedRoot = canonicalWorkspaceRoot(claim.rootDir);
      } catch {
        return { accepted: 0 };
      }
      if (claimedRoot !== root) return { accepted: 0 };
    }
    let accepted = 0;
    for (const change of changes.slice(0, maxTrackedFiles)) {
      if (!change || typeof change !== 'object') continue;
      const kind = change.kind;
      if (kind !== 'modified' && kind !== 'deleted') continue;
      let resolved;
      try {
        resolved = resolveWorkspaceFile(root, change.path, {
          canonicalRoot: root,
          mustExist: kind === 'modified',
        });
      } catch {
        continue;
      }
      if (kind === 'modified' && !resolved.exists) continue;
      if (kind === 'deleted' && resolved.exists) continue;
      const relativePath = resolved.relPath;
      if (exact.has(relativePath) || delegated.has(relativePath)) continue;
      if (exact.size + delegated.size >= maxTrackedFiles) {
        droppedPaths.add(relativePath);
        continue;
      }
      delegated.set(relativePath, kind);
      accepted += 1;
    }
    return { accepted };
  }

  /**
   * Short pre-finalize query for the Core artifact hook: true only when this
   * turn's exact evidence saw the path created (missing before, present after).
   * Reads stored ledger snapshots only; it never touches the filesystem and has
   * no finalize/reset side effects.
   */
  function wasCreated(workspaceRelativePath) {
    if (typeof workspaceRelativePath !== 'string') return false;
    if (!workspaceRelativePath || workspaceRelativePath.length > MAX_PATH_LENGTH) return false;
    if (workspaceRelativePath.includes('\0')) return false;
    const relativePath = workspaceRelativePath.replace(/\\/g, '/');
    const evidence = exact.get(relativePath);
    return Boolean(
      evidence &&
      evidence.before &&
      evidence.before.exists === false &&
      evidence.after &&
      evidence.after.exists === true
    );
  }

  function finalize() {
    if (finalized) return cached;
    finalized = true;
    observations.clear();
    const changes = [];
    for (const [relativePath, { before, after }] of exact) {
      const change = buildChange(relativePath, before, after, limits);
      if (change) changes.push(change);
    }
    for (const [relativePath, kind] of delegated) {
      if (exact.has(relativePath)) continue;
      changes.push({ path: relativePath, kind });
    }
    changes.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
    const limited = changes.slice(0, maxChanges);
    const reportedPaths = new Set(changes.map((change) => change.path));
    const droppedCount = [...droppedPaths].filter((relativePath) => !reportedPaths.has(relativePath)).length;
    const omitted = changes.length - limited.length + droppedCount;
    cached = limited.length
      ? { rootDir: root, changes: limited, ...(omitted > 0 ? { omitted } : {}) }
      : null;
    return cached;
  }

  function reset() {
    observations.clear();
    exact.clear();
    delegated.clear();
    droppedPaths.clear();
    finalized = false;
    cached = null;
  }

  /**
   * Export exact before/after file snapshots captured during this turn for
   * file-checkpoint persistence. Read-only: never touches disk or mutates ledger.
   */
  function exportSnapshots({ maxSnapshotBytes = 256 * 1024 } = {}) {
    const snapshots = [];
    for (const [relativePath, { before, after }] of exact) {
      if (!before || !after) continue;
      if (!before.exists && !after.exists) continue;
      if (sameSnapshot(before, after)) continue;
      const kind = !before.exists ? 'added' : !after.exists ? 'deleted' : 'modified';
      const binary = Boolean((before.exists && before.binary) || (after.exists && after.binary));
      const beforeTooLarge =
        before.exists &&
        (before.kind === 'large' || (typeof before.size === 'number' && before.size > maxSnapshotBytes));
      const afterTooLarge =
        after.exists &&
        (after.kind === 'large' || (typeof after.size === 'number' && after.size > maxSnapshotBytes));
      snapshots.push({
        path: relativePath,
        kind,
        binary,
        tooLarge: Boolean(beforeTooLarge || afterTooLarge),
        beforeExists: Boolean(before.exists),
        ...(before.exists && typeof before.mode === 'number' ? { beforeMode: before.mode } : {}),
        ...(before.exists && before.digest ? { beforeHash: before.digest } : {}),
        ...(before.exists && before.kind === 'text' && !beforeTooLarge ? { beforeText: before.text } : {}),
        afterExists: Boolean(after.exists),
        ...(after.exists && after.digest ? { afterHash: after.digest } : {}),
        ...(after.exists && after.kind === 'text' && !afterTooLarge ? { afterText: after.text } : {}),
      });
    }
    snapshots.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return snapshots;
  }

  return {
    beginObservation,
    completeObservation,
    abortObservation,
    addDelegatedChanges,
    wasCreated,
    exportSnapshots,
    finalize,
    reset,
    get rootDir() { return root; },
    get sessionId() { return sessionId; },
  };
}

/**
 * Build the exact EngineEvent payload for the WS layer. Core's sendEvent adds
 * the active runId; this keeps the TASK.md contract fields exact and strips any
 * accidental extra metadata.
 */
export function toTurnFileReportEvent(report) {
  if (!report || !Array.isArray(report.changes) || !report.changes.length) return null;
  const changes = report.changes.map((change) => {
    const shaped = {
      path: String(change.path || '').replace(/\\/g, '/'),
      kind: change.kind,
    };
    if (typeof change.additions === 'number' && Number.isFinite(change.additions)) {
      shaped.additions = Math.max(0, Math.trunc(change.additions));
    }
    if (typeof change.deletions === 'number' && Number.isFinite(change.deletions)) {
      shaped.deletions = Math.max(0, Math.trunc(change.deletions));
    }
    if (change.binary === true) shaped.binary = true;
    return shaped;
  });
  const event = { type: 'turn_file_report', rootDir: report.rootDir, changes };
  if (typeof report.omitted === 'number' && report.omitted > 0) {
    event.omitted = Math.trunc(report.omitted);
  }
  return event;
}
