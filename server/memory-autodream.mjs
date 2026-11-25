/**
 * Cortex Memory Self-Cleaning (`autoDream`) & Versioned Backup/Restore (T007).
 *
 * Adapted from `/tmp/ref-sources/claude-code/src/services/autoDream/consolidationPrompt.ts`
 * and built on top of Cortex's existing `server/memory-store.mjs`:
 * - Phase 1 (Orient): inspect current MEMORY.md & USER.md entries.
 * - Phase 2 (Gather / Deduplicate): collapse exact and normalized near-duplicate
 *   entries, keeping the richer/newer version.
 * - Phase 3 (Consolidate): convert relative temporal references ("yesterday",
 *   "today", "last week", "昨天", "今天", "上周") into explicit ISO dates
 *   anchored to `now`, and quarantine any entry failing `scanMemoryContent`.
 * - Phase 4 (Prune & Index): take a recoverable pre-write backup first, then
 *   commit the tightened entries atomically and record `.autodream-state.json`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ENTRY_DELIMITER,
  MEMORY_FILENAME,
  USER_FILENAME,
  createMemoryStore,
  scanMemoryContent,
} from './memory-store.mjs';

export const DEFAULT_AUTODREAM_INTERVAL_HOURS = 24;
export const DEFAULT_MAX_MEMORY_BACKUPS = 20;

const TARGET_FILES = Object.freeze({
  memory: MEMORY_FILENAME,
  user: USER_FILENAME,
});

function atomicWrite(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function isoDateOffset(anchorMs, deltaDays) {
  const d = new Date(anchorMs + deltaDays * 86_400_000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Convert standalone relative date words into explicit absolute ISO dates so
 * durable memories stay interpretable weeks/months later.
 */
export function absolutizeRelativeDates(text, nowMs = Date.now()) {
  let out = String(text || '');
  let replacements = 0;

  const today = isoDateOffset(nowMs, 0);
  const yesterday = isoDateOffset(nowMs, -1);
  const lastWeek = isoDateOffset(nowMs, -7);

  const rules = [
    { re: /\byesterday\b(?!\s*\(\d{4}-\d{2}-\d{2}\))/gi, replacement: `yesterday (${yesterday})` },
    { re: /\btoday\b(?!\s*\(\d{4}-\d{2}-\d{2}\))/gi, replacement: `today (${today})` },
    { re: /\blast week\b(?!\s*\(~\d{4}-\d{2}-\d{2}\))/gi, replacement: `last week (~${lastWeek})` },
    { re: /昨天(?!\s*[（(]\d{4}-\d{2}-\d{2}[）)])/g, replacement: `昨天（${yesterday}）` },
    { re: /今天(?!\s*[（(]\d{4}-\d{2}-\d{2}[）)])/g, replacement: `今天（${today}）` },
    { re: /上周(?!\s*[（(]~\d{4}-\d{2}-\d{2}[）)])/g, replacement: `上周（~${lastWeek}）` },
  ];

  for (const rule of rules) {
    out = out.replace(rule.re, () => {
      replacements += 1;
      return rule.replacement;
    });
  }

  return { text: out, replacements };
}

function canonicalEntryKey(entry) {
  return String(entry || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, ' ')
    .trim();
}

/**
 * Create a bounded versioned backup store under `<memoryDir>/.backups/`.
 */
export function createMemoryBackupStore(memoryDir, { maxBackups = DEFAULT_MAX_MEMORY_BACKUPS } = {}) {
  if (!memoryDir || typeof memoryDir !== 'string') {
    throw new Error('memoryDir is required for createMemoryBackupStore');
  }
  const backupsDir = path.join(memoryDir, '.backups');
  const indexPath = path.join(backupsDir, 'index.json');

  function loadIndex() {
    try {
      if (!fs.existsSync(indexPath)) return { version: 1, backups: [] };
      const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
      return parsed && Array.isArray(parsed.backups) ? parsed : { version: 1, backups: [] };
    } catch {
      return { version: 1, backups: [] };
    }
  }

  function saveIndex(data) {
    atomicWrite(indexPath, JSON.stringify(data, null, 2));
  }

  function backup(target = 'memory', { reason = 'manual' } = {}) {
    const filename = TARGET_FILES[target];
    if (!filename) throw new Error(`Invalid memory target: ${target}`);
    const sourcePath = path.join(memoryDir, filename);
    const content = fs.existsSync(sourcePath) ? fs.readFileSync(sourcePath, 'utf8') : '';
    const store = createMemoryStore({ memoryDir });
    const current = store.read(target);

    const id = `mbk_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const snapFile = `${id}.${target}.md`;
    atomicWrite(path.join(backupsDir, snapFile), content);

    const meta = {
      id,
      target,
      reason: String(reason || 'manual').slice(0, 80),
      file: snapFile,
      bytes: Buffer.byteLength(content, 'utf8'),
      entryCount: Array.isArray(current.entries) ? current.entries.length : 0,
      sha256: crypto.createHash('sha256').update(content, 'utf8').digest('hex'),
      createdAt: new Date().toISOString(),
    };

    const index = loadIndex();
    index.backups.push(meta);
    while (index.backups.length > maxBackups) {
      const evicted = index.backups.shift();
      if (evicted?.file) {
        try {
          fs.unlinkSync(path.join(backupsDir, evicted.file));
        } catch {
          // Best-effort cleanup.
        }
      }
    }
    saveIndex(index);
    return meta;
  }

  function listBackups(target = null) {
    const index = loadIndex();
    let list = index.backups.slice().reverse();
    if (target) list = list.filter((b) => b.target === target);
    return list;
  }

  function restoreBackup(backupId) {
    if (!backupId || typeof backupId !== 'string') {
      throw Object.assign(new Error('backupId is required'), { status: 400 });
    }
    const index = loadIndex();
    const entry = index.backups.find((b) => b.id === backupId);
    if (!entry) {
      throw Object.assign(new Error('未找到对应的记忆备份版本'), { status: 404 });
    }
    const snapPath = path.join(backupsDir, entry.file);
    if (!fs.existsSync(snapPath)) {
      throw Object.assign(new Error('记忆备份快照文件已丢失'), { status: 404 });
    }
    const content = fs.readFileSync(snapPath, 'utf8');
    const findings = scanMemoryContent(content);
    if (findings.length > 0) {
      throw Object.assign(
        new Error(`备份内容未通过安全扫描（${findings.join(', ')}），已拒绝恢复`),
        { status: 400 }
      );
    }

    // Always snapshot the current live memory before overwriting so restore is reversible.
    const safetyBackup = backup(entry.target, { reason: `pre-restore:${backupId}` });
    const targetPath = path.join(memoryDir, TARGET_FILES[entry.target]);
    atomicWrite(targetPath, content);

    return {
      ok: true,
      restoredId: entry.id,
      target: entry.target,
      safetyBackupId: safetyBackup.id,
      restoredAt: new Date().toISOString(),
    };
  }

  return {
    backup,
    listBackups,
    restoreBackup,
    backupsDir,
  };
}

function autoDreamStatePath(memoryDir) {
  return path.join(memoryDir, '.autodream-state.json');
}

export function readAutoDreamState(memoryDir) {
  try {
    const file = autoDreamStatePath(memoryDir);
    if (!fs.existsSync(file)) {
      return { lastRunAt: null, runCount: 0, lastSummary: null };
    }
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      lastRunAt: typeof parsed.lastRunAt === 'string' ? parsed.lastRunAt : null,
      runCount: Number.isInteger(parsed.runCount) ? parsed.runCount : 0,
      lastSummary: parsed.lastSummary || null,
    };
  } catch {
    return { lastRunAt: null, runCount: 0, lastSummary: null };
  }
}

/**
 * Run deterministic 4-phase memory consolidation (`autoDream`) on a Profile's
 * memory directory. Skips cleanly when within `minIntervalHours` unless `force: true`.
 */
export function runMemoryAutoDream(
  memoryDir,
  {
    now = () => Date.now(),
    minIntervalHours = DEFAULT_AUTODREAM_INTERVAL_HOURS,
    force = false,
  } = {}
) {
  const nowMs = now();
  const prevState = readAutoDreamState(memoryDir);
  if (!force && prevState.lastRunAt) {
    const elapsedMs = nowMs - Date.parse(prevState.lastRunAt);
    if (Number.isFinite(elapsedMs) && elapsedMs < minIntervalHours * 3_600_000) {
      return {
        ran: false,
        skippedReason: 'within_interval',
        state: prevState,
      };
    }
  }

  const store = createMemoryStore({ memoryDir });
  const backups = createMemoryBackupStore(memoryDir);
  const targetReports = {};
  let totalRemovedDuplicates = 0;
  let totalAbsolutizedDates = 0;
  let totalQuarantined = 0;
  let totalChangedTargets = 0;

  for (const target of ['memory', 'user']) {
    const current = store.read(target);
    const originalEntries = Array.isArray(current.entries) ? current.entries : [];
    const seen = new Map();
    const cleaned = [];
    let removedDuplicates = 0;
    let absolutizedDates = 0;
    let quarantined = 0;

    for (const rawEntry of originalEntries) {
      const trimmed = String(rawEntry || '').trim();
      if (!trimmed) {
        removedDuplicates += 1;
        continue;
      }
      // Quarantine entries that fail secret/injection scanning
      if (scanMemoryContent(trimmed).length > 0) {
        quarantined += 1;
        continue;
      }
      const dated = absolutizeRelativeDates(trimmed, nowMs);
      absolutizedDates += dated.replacements;
      const entryText = dated.text;
      const key = canonicalEntryKey(entryText);
      if (seen.has(key)) {
        // Keep the longer / richer version when duplicates collide.
        const idx = seen.get(key);
        if (entryText.length > cleaned[idx].length) {
          cleaned[idx] = entryText;
        }
        removedDuplicates += 1;
        continue;
      }
      seen.set(key, cleaned.length);
      cleaned.push(entryText);
    }

    const originalBody = originalEntries.join(ENTRY_DELIMITER);
    const cleanedBody = cleaned.join(ENTRY_DELIMITER);
    const changed = originalBody !== cleanedBody;
    let backupId = null;

    if (changed) {
      const savedBackup = backups.backup(target, { reason: 'autoDream' });
      backupId = savedBackup.id;
      const targetPath = path.join(memoryDir, TARGET_FILES[target]);
      atomicWrite(targetPath, cleanedBody ? `${cleanedBody}\n` : '');
      totalChangedTargets += 1;
    }

    totalRemovedDuplicates += removedDuplicates;
    totalAbsolutizedDates += absolutizedDates;
    totalQuarantined += quarantined;
    targetReports[target] = {
      beforeCount: originalEntries.length,
      afterCount: cleaned.length,
      removedDuplicates,
      absolutizedDates,
      quarantined,
      changed,
      backupId,
    };
  }

  const summary = {
    ranAt: new Date(nowMs).toISOString(),
    changedTargets: totalChangedTargets,
    removedDuplicates: totalRemovedDuplicates,
    absolutizedDates: totalAbsolutizedDates,
    quarantinedEntries: totalQuarantined,
    targets: targetReports,
  };

  const nextState = {
    lastRunAt: summary.ranAt,
    runCount: prevState.runCount + 1,
    lastSummary: summary,
  };
  atomicWrite(autoDreamStatePath(memoryDir), JSON.stringify(nextState, null, 2));

  return {
    ran: true,
    summary,
    state: nextState,
  };
}
