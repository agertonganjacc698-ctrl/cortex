/**
 * Cortex Per-Turn File Checkpoint Store & Conflict-Aware Rollback (T004).
 *
 * Inspired by Claude Code's `fileHistory` checkpointing:
 * - Captures pre-turn file snapshots from `turn-file-evidence.mjs` keyed by
 *   `(profileId, sessionId, runId)`.
 * - Persists atomically to `<stateDir>/checkpoints/<safeSessionId>.json` in a
 *   bounded ring buffer (no unbounded disk bloat).
 * - Before restoring, `previewRestore()` inspects current disk files against
 *   the post-turn `afterHash` so any manual user edits made AFTER the assistant
 *   turn are explicitly flagged as conflicts with an inline diff preview.
 * - `restoreCheckpoint()` skips conflicted files unless `forceConflicts: true`,
 *   re-validates every path against canonical workspace root & secret-file deny
 *   lists via `resolveWorkspaceFile`, and writes atomically.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  canonicalWorkspaceRoot,
  countLineChanges,
  resolveWorkspaceFile,
} from './turn-file-evidence.mjs';

export const DEFAULT_MAX_CHECKPOINTS_PER_SESSION = 30;
export const DEFAULT_MAX_FILES_PER_CHECKPOINT = 50;
export const DEFAULT_MAX_SNAPSHOT_BYTES = 256 * 1024;
export const DEFAULT_MAX_DIFF_PREVIEW_LINES = 80;

function safeSessionFileName(sessionId) {
  const cleaned = String(sessionId || '').trim().replace(/[^A-Za-z0-9._-]+/g, '-');
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'default';
  return cleaned.slice(0, 120);
}

function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function makeCheckpointId() {
  return `cp_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function splitLines(text) {
  if (!text) return [];
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * Generate a compact, bounded human-readable diff preview showing what will
 * change if we restore from `currentText` (or missing) back to `beforeText` (or deleted).
 */
export function buildCompactRestoreDiff({
  beforeExists,
  beforeText = '',
  currentExists,
  currentText = '',
  maxLines = DEFAULT_MAX_DIFF_PREVIEW_LINES,
}) {
  const curLines = currentExists ? splitLines(currentText) : [];
  const targetLines = beforeExists ? splitLines(beforeText) : [];

  if (!currentExists && !beforeExists) return '';
  const diff = [];

  if (!beforeExists) {
    // Restoring will remove a file created during the turn.
    // Handle zero-byte newly created files cleanly (claude-code fileHistory.ts parity).
    if (curLines.length === 0) return '- (空文件，将被删除)';
    const cap = Math.min(curLines.length, maxLines);
    for (let i = 0; i < cap; i += 1) diff.push(`- ${curLines[i]}`);
    if (curLines.length > cap) diff.push(`... (${curLines.length - cap} more lines removed)`);
    return diff.join('\n');
  }

  if (!currentExists) {
    // Restoring will recreate a file deleted during the turn.
    if (targetLines.length === 0) return '+ (空文件，将被恢复)';
    const cap = Math.min(targetLines.length, maxLines);
    for (let i = 0; i < cap; i += 1) diff.push(`+ ${targetLines[i]}`);
    if (targetLines.length > cap) diff.push(`... (${targetLines.length - cap} more lines restored)`);
    return diff.join('\n');
  }

  // Trim common prefix and suffix to spotlight the changed region cleanly.
  let prefix = 0;
  const minLen = Math.min(curLines.length, targetLines.length);
  while (prefix < minLen && curLines[prefix] === targetLines[prefix]) prefix += 1;

  let curEnd = curLines.length - 1;
  let targetEnd = targetLines.length - 1;
  while (curEnd >= prefix && targetEnd >= prefix && curLines[curEnd] === targetLines[targetEnd]) {
    curEnd -= 1;
    targetEnd -= 1;
  }

  const contextStart = Math.max(0, prefix - 2);
  const contextAfterEnd = Math.min(curLines.length - 1, curEnd + 2);

  if (contextStart > 0) diff.push(`@@ -${contextStart + 1} +${contextStart + 1} @@`);
  for (let i = contextStart; i < prefix && diff.length < maxLines; i += 1) {
    diff.push(`  ${curLines[i]}`);
  }
  for (let i = prefix; i <= curEnd && diff.length < maxLines; i += 1) {
    diff.push(`- ${curLines[i]}`);
  }
  for (let i = prefix; i <= targetEnd && diff.length < maxLines; i += 1) {
    diff.push(`+ ${targetLines[i]}`);
  }
  for (let i = curEnd + 1; i <= contextAfterEnd && diff.length < maxLines; i += 1) {
    diff.push(`  ${curLines[i]}`);
  }
  if (diff.length >= maxLines) {
    diff.push('... (diff truncated)');
  }
  return diff.join('\n');
}

function readCurrentDiskSnapshot(rootDir, relPath, maxBytes) {
  let resolved;
  try {
    resolved = resolveWorkspaceFile(rootDir, relPath, { mustExist: false, canonicalRoot: rootDir });
  } catch (error) {
    return { accessible: false, error: error?.message || '路径不可访问' };
  }
  if (!resolved.exists) {
    return { accessible: true, absPath: resolved.absPath, exists: false, text: '', digest: null, binary: false };
  }
  try {
    const stat = fs.lstatSync(resolved.absPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return { accessible: false, error: '目标不是普通文件' };
    }
    const buffer = fs.readFileSync(resolved.absPath);
    const digest = sha256Buffer(buffer);
    const binary = buffer.subarray(0, 8192).includes(0);
    if (binary || buffer.length > maxBytes) {
      return { accessible: true, absPath: resolved.absPath, exists: true, digest, binary, tooLarge: buffer.length > maxBytes, text: '' };
    }
    const text = new TextDecoder('utf-8', { fatal: false }).decode(buffer);
    return { accessible: true, absPath: resolved.absPath, exists: true, digest, binary: false, tooLarge: false, text };
  } catch (error) {
    return { accessible: false, error: error?.message || '读取文件失败' };
  }
}

function atomicWriteFile(filePath, content, mode = null) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  fs.writeFileSync(tmp, content, 'utf8');
  if (typeof mode === 'number' && Number.isInteger(mode) && mode > 0) {
    try {
      fs.chmodSync(tmp, mode & 0o777);
    } catch {
      // Best-effort permission restoration (e.g. non-POSIX filesystems).
    }
  }
  fs.renameSync(tmp, filePath);
}

/**
 * Create a profile-scoped file checkpoint store persisted under `<stateDir>/checkpoints/`.
 */
export function createFileCheckpointStore({
  stateDir,
  profileId = 'default',
  maxCheckpointsPerSession = DEFAULT_MAX_CHECKPOINTS_PER_SESSION,
  maxFilesPerCheckpoint = DEFAULT_MAX_FILES_PER_CHECKPOINT,
  maxSnapshotBytes = DEFAULT_MAX_SNAPSHOT_BYTES,
} = {}) {
  if (!stateDir || typeof stateDir !== 'string') {
    throw new Error('stateDir is required for createFileCheckpointStore');
  }
  const checkpointsDir = path.join(stateDir, 'checkpoints');

  function sessionStorePath(sessionId) {
    return path.join(checkpointsDir, `${safeSessionFileName(sessionId)}.json`);
  }

  function loadSessionRecord(sessionId) {
    const storePath = sessionStorePath(sessionId);
    try {
      if (!fs.existsSync(storePath)) {
        return { version: 1, profileId, sessionId: String(sessionId || ''), snapshotSequence: 0, checkpoints: [] };
      }
      const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'));
      if (!parsed || !Array.isArray(parsed.checkpoints)) {
        return { version: 1, profileId, sessionId: String(sessionId || ''), snapshotSequence: 0, checkpoints: [] };
      }
      if (!Number.isInteger(parsed.snapshotSequence) || parsed.snapshotSequence < parsed.checkpoints.length) {
        parsed.snapshotSequence = parsed.checkpoints.length;
      }
      return parsed;
    } catch {
      return { version: 1, profileId, sessionId: String(sessionId || ''), snapshotSequence: 0, checkpoints: [] };
    }
  }

  function saveSessionRecord(sessionId, record) {
    const storePath = sessionStorePath(sessionId);
    fs.mkdirSync(checkpointsDir, { recursive: true });
    const tmp = `${storePath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(record, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, storePath);
  }

  /**
   * Persist a new checkpoint from `turnFileEvidence.exportSnapshots()`.
   * Returns summary `{ id, sessionId, runId, rootDir, createdAt, fileCount, restorableCount }`
   * or `null` when there are no snapshots.
   */
  function saveFromEvidence({ sessionId, runId = null, rootDir, snapshots = [] } = {}) {
    if (!sessionId || !rootDir || !Array.isArray(snapshots) || snapshots.length === 0) {
      return null;
    }
    const canonicalRoot = canonicalWorkspaceRoot(rootDir);
    const bounded = snapshots.slice(0, maxFilesPerCheckpoint).map((snap) => ({
      path: String(snap.path || '').replace(/\\/g, '/'),
      kind: snap.kind === 'added' || snap.kind === 'deleted' ? snap.kind : 'modified',
      binary: Boolean(snap.binary),
      tooLarge: Boolean(snap.tooLarge),
      beforeExists: Boolean(snap.beforeExists),
      ...(typeof snap.beforeMode === 'number' && Number.isInteger(snap.beforeMode) ? { beforeMode: snap.beforeMode & 0o777 } : {}),
      ...(snap.beforeHash ? { beforeHash: String(snap.beforeHash) } : {}),
      ...(typeof snap.beforeText === 'string' ? { beforeText: snap.beforeText } : {}),
      afterExists: Boolean(snap.afterExists),
      ...(snap.afterHash ? { afterHash: String(snap.afterHash) } : {}),
      ...(typeof snap.afterText === 'string' ? { afterText: snap.afterText } : {}),
    }));

    const restorableCount = bounded.filter(
      (f) => !f.binary && !f.tooLarge && (!f.beforeExists || typeof f.beforeText === 'string')
    ).length;

    const checkpoint = {
      id: makeCheckpointId(),
      profileId,
      sessionId: String(sessionId),
      runId: runId ? String(runId) : null,
      rootDir: canonicalRoot,
      createdAt: Date.now(),
      restoredAt: null,
      files: bounded,
    };

    const record = loadSessionRecord(sessionId);
    record.profileId = profileId;
    record.sessionId = String(sessionId);
    record.snapshotSequence = (Number.isInteger(record.snapshotSequence) ? record.snapshotSequence : 0) + 1;
    checkpoint.sequence = record.snapshotSequence;
    record.checkpoints.push(checkpoint);
    if (record.checkpoints.length > maxCheckpointsPerSession) {
      record.checkpoints = record.checkpoints.slice(-maxCheckpointsPerSession);
    }
    saveSessionRecord(sessionId, record);

    return {
      id: checkpoint.id,
      sequence: checkpoint.sequence,
      profileId: checkpoint.profileId,
      sessionId: checkpoint.sessionId,
      runId: checkpoint.runId,
      rootDir: checkpoint.rootDir,
      createdAt: checkpoint.createdAt,
      fileCount: bounded.length,
      restorableCount,
    };
  }

  function list(sessionId) {
    if (!sessionId) return [];
    const record = loadSessionRecord(sessionId);
    return record.checkpoints
      .slice()
      .reverse()
      .map((cp) => ({
        id: cp.id,
        profileId: cp.profileId,
        sessionId: cp.sessionId,
        runId: cp.runId,
        rootDir: cp.rootDir,
        createdAt: cp.createdAt,
        restoredAt: cp.restoredAt || null,
        fileCount: Array.isArray(cp.files) ? cp.files.length : 0,
        files: (cp.files || []).map((f) => ({ path: f.path, kind: f.kind })),
      }));
  }

  function findCheckpoint(sessionId, checkpointId) {
    if (!sessionId || !checkpointId) return { record: null, checkpoint: null };
    const record = loadSessionRecord(sessionId);
    const checkpoint = record.checkpoints.find((cp) => cp.id === checkpointId) || null;
    return { record, checkpoint };
  }

  function previewRestore(sessionId, checkpointId) {
    const { checkpoint } = findCheckpoint(sessionId, checkpointId);
    if (!checkpoint) {
      const err = new Error('未找到对应的文件检查点');
      err.status = 404;
      throw err;
    }

    let canonicalRoot;
    try {
      canonicalRoot = canonicalWorkspaceRoot(checkpoint.rootDir);
    } catch {
      const err = new Error('检查点对应的工作区目录当前不可访问');
      err.status = 400;
      throw err;
    }

    const files = (checkpoint.files || []).map((entry) => {
      const disk = readCurrentDiskSnapshot(canonicalRoot, entry.path, maxSnapshotBytes);
      if (!disk.accessible) {
        return {
          path: entry.path,
          kind: entry.kind,
          restorable: false,
          reason: disk.error || '路径不可访问',
          userModifiedAfterTurn: false,
          alreadyAtBeforeState: false,
          currentExists: false,
          beforeExists: entry.beforeExists,
          previewDiff: '',
        };
      }

      if (entry.binary || entry.tooLarge || (entry.beforeExists && typeof entry.beforeText !== 'string')) {
        return {
          path: entry.path,
          kind: entry.kind,
          restorable: false,
          reason: entry.binary ? '二进制文件不支持自动文本还原' : '文件超过快照大小上限（256KB）',
          userModifiedAfterTurn: false,
          alreadyAtBeforeState: false,
          currentExists: disk.exists,
          beforeExists: entry.beforeExists,
          previewDiff: '',
        };
      }

      const alreadyAtBeforeState =
        (!entry.beforeExists && !disk.exists) ||
        (entry.beforeExists && disk.exists && entry.beforeHash && disk.digest === entry.beforeHash);

      // Compare current disk state to what the assistant left behind (`afterHash` / `afterExists`).
      const matchesPostTurn =
        (!entry.afterExists && !disk.exists) ||
        (entry.afterExists && disk.exists && entry.afterHash && disk.digest === entry.afterHash);

      const userModifiedAfterTurn = !alreadyAtBeforeState && !matchesPostTurn;

      const previewDiff = alreadyAtBeforeState
        ? ''
        : buildCompactRestoreDiff({
            beforeExists: entry.beforeExists,
            beforeText: entry.beforeText || '',
            currentExists: disk.exists,
            currentText: disk.text || '',
          });

      const lineCounts =
        !alreadyAtBeforeState && !disk.binary && !disk.tooLarge
          ? countLineChanges(disk.exists ? disk.text : '', entry.beforeExists ? entry.beforeText || '' : '')
          : null;

      return {
        path: entry.path,
        kind: entry.kind,
        restorable: !alreadyAtBeforeState,
        ...(alreadyAtBeforeState ? { reason: '当前文件已与修改前一致' } : {}),
        userModifiedAfterTurn,
        alreadyAtBeforeState,
        currentExists: disk.exists,
        beforeExists: entry.beforeExists,
        previewDiff,
        ...(lineCounts ? { additions: lineCounts.additions, deletions: lineCounts.deletions } : {}),
      };
    });

    return {
      checkpointId: checkpoint.id,
      profileId: checkpoint.profileId,
      sessionId: checkpoint.sessionId,
      runId: checkpoint.runId,
      rootDir: canonicalRoot,
      createdAt: checkpoint.createdAt,
      restoredAt: checkpoint.restoredAt || null,
      hasConflicts: files.some((f) => f.userModifiedAfterTurn),
      files,
    };
  }

  function restoreCheckpoint(sessionId, checkpointId, { paths = null, forceConflicts = false } = {}) {
    const { record, checkpoint } = findCheckpoint(sessionId, checkpointId);
    if (!checkpoint) {
      const err = new Error('未找到对应的文件检查点');
      err.status = 404;
      throw err;
    }

    const preview = previewRestore(sessionId, checkpointId);
    const selectedSet = Array.isArray(paths) && paths.length > 0
      ? new Set(paths.map((p) => String(p || '').replace(/\\/g, '/')))
      : null;

    const entryByPath = new Map((checkpoint.files || []).map((f) => [f.path, f]));
    const restored = [];
    const skipped = [];
    const errors = [];

    for (const item of preview.files) {
      if (selectedSet && !selectedSet.has(item.path)) continue;
      if (!item.restorable) {
        skipped.push({ path: item.path, reason: item.reason || '不可还原' });
        continue;
      }
      if (item.userModifiedAfterTurn && !forceConflicts) {
        skipped.push({ path: item.path, reason: '轮次结束后被手动修改，已跳过（需确认覆盖）', conflict: true });
        continue;
      }

      const entry = entryByPath.get(item.path);
      if (!entry) continue;

      let resolved;
      try {
        resolved = resolveWorkspaceFile(preview.rootDir, entry.path, {
          mustExist: false,
          canonicalRoot: preview.rootDir,
        });
      } catch (error) {
        errors.push({ path: entry.path, error: error?.message || '路径安全校验失败' });
        continue;
      }

      try {
        if (!entry.beforeExists) {
          if (fs.existsSync(resolved.absPath)) {
            fs.unlinkSync(resolved.absPath);
          }
          restored.push({ path: entry.path, action: 'deleted' });
        } else {
          atomicWriteFile(resolved.absPath, entry.beforeText || '', entry.beforeMode ?? null);
          restored.push({ path: entry.path, action: item.currentExists ? 'restored' : 'recreated' });
        }
      } catch (error) {
        errors.push({ path: entry.path, error: error?.message || '写入文件失败' });
      }
    }

    if (restored.length > 0) {
      checkpoint.restoredAt = Date.now();
      saveSessionRecord(sessionId, record);
    }

    return {
      ok: errors.length === 0,
      checkpointId: checkpoint.id,
      restored,
      skipped,
      errors,
      restoredAt: checkpoint.restoredAt || null,
    };
  }

  /**
   * Fast boolean-only check: would restoring this checkpoint change any file on
   * disk? Early-exits on the first differing file without computing line diffs.
   * Adapted from `claude-code/src/utils/fileHistory.ts` (`fileHistoryHasAnyChanges`).
   */
  function hasAnyChanges(sessionId, checkpointId) {
    const { checkpoint } = findCheckpoint(sessionId, checkpointId);
    if (!checkpoint) return false;
    let canonicalRoot;
    try {
      canonicalRoot = canonicalWorkspaceRoot(checkpoint.rootDir);
    } catch {
      return false;
    }
    for (const entry of checkpoint.files || []) {
      if (entry.binary || entry.tooLarge) continue;
      if (entry.beforeExists && typeof entry.beforeText !== 'string') continue;
      const disk = readCurrentDiskSnapshot(canonicalRoot, entry.path, maxSnapshotBytes);
      if (!disk.accessible) continue;
      if (!entry.beforeExists) {
        if (disk.exists) return true;
        continue;
      }
      if (!disk.exists) return true;
      if (!entry.beforeHash || disk.digest !== entry.beforeHash) return true;
    }
    return false;
  }

  return {
    saveFromEvidence,
    list,
    hasAnyChanges,
    previewRestore,
    restoreCheckpoint,
    get checkpointsDir() { return checkpointsDir; },
  };
}
