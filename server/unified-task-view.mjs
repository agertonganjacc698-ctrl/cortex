/**
 * Unified, Profile-scoped, strictly read-only task query view (T002-2).
 *
 * Aggregates existing records across five persistence sources for a single
 * resolved ProfileContext without ever creating directories/files, initializing
 * or migrating SQLite databases, repairing orphan state, or starting timers /
 * dispatchers / executors.
 *
 * Non-atomic cross-source snapshot: each source is read independently on a
 * best-effort basis so a single corrupt or unreadable source degrades cleanly
 * without hiding healthy sources or masquerading as an empty collection.
 */

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { handoffHasRunProvenance } from './profile-handoff.mjs';

export const UNIFIED_TASK_VIEW_SCHEMA_VERSION = 1;

const DEFAULT_MAX_RECORDS_PER_SOURCE = 200;
const DEFAULT_MAX_FILES_PER_SOURCE = 200;
const DEFAULT_MAX_TOTAL_RECORDS = 500;
const MAX_JSON_FILE_BYTES = 8 * 1024 * 1024;
const SQLITE_HEADER_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');

function enc(segment) {
  return encodeURIComponent(String(segment ?? ''));
}

function clampPositiveInt(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

function toIsoOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof value === 'string') {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

function truncateText(value, max = 240) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

function parseJsonSafe(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    return null;
  }
}

/**
 * Strip host absolute paths or credential-like substrings from public errors.
 */
function safeError(code, message) {
  const sanitized = String(message || '读取失败')
    .replace(/\/[^\s:'")]+/g, '<path>')
    .replace(/[A-Za-z]:\\[^\s:'")]+/g, '<path>')
    .slice(0, 240);
  return { code: String(code || 'READ_ERROR'), message: sanitized };
}

/**
 * Inspect each segment under `baseDir` with lstatSync so no directory or file
 * symlink can escape the Profile's storage boundary. Distinguishes:
 * - ENOENT -> `{ kind: 'missing' }`
 * - ENOTDIR -> `{ kind: 'error', error: { code: 'ENOTDIR', ... } }`
 * - Symlink -> `{ kind: 'error', error: { code: 'SYMLINK_REJECTED', ... } }`
 * - Boundary escape -> `{ kind: 'error', error: { code: 'PATH_OUT_OF_BOUNDS', ... } }`
 */
function inspectSafePath(baseDir, segments, { allowRootSymlink = false, expect = 'file' } = {}) {
  const resolvedBase = path.resolve(baseDir);

  let baseStat;
  try {
    baseStat = fs.lstatSync(resolvedBase);
  } catch (err) {
    if (err?.code === 'ENOENT') return { kind: 'missing' };
    if (err?.code === 'ENOTDIR') {
      return { kind: 'error', error: safeError('ENOTDIR', '存储根目录路径结构异常') };
    }
    return { kind: 'error', error: safeError(err?.code || 'IO_ERROR', '无法访问存储根目录') };
  }

  if (baseStat.isSymbolicLink() && !allowRootSymlink) {
    return { kind: 'error', error: safeError('SYMLINK_REJECTED', '拒绝通过符号链接访问存储根目录') };
  }
  if (!baseStat.isDirectory() && !(baseStat.isSymbolicLink() && allowRootSymlink)) {
    return { kind: 'error', error: safeError('ENOTDIR', '存储根目录不是有效目录') };
  }

  let current = resolvedBase;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = String(segments[i] ?? '');
    if (!seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\')) {
      return { kind: 'error', error: safeError('INVALID_PATH_SEGMENT', '路径段不合法') };
    }
    current = path.join(current, seg);
    const rel = path.relative(resolvedBase, current);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return { kind: 'error', error: safeError('PATH_OUT_OF_BOUNDS', '目标路径越出允许目录范围') };
    }

    let st;
    try {
      st = fs.lstatSync(current);
    } catch (err) {
      if (err?.code === 'ENOENT') return { kind: 'missing' };
      if (err?.code === 'ENOTDIR') {
        return { kind: 'error', error: safeError('ENOTDIR', '存储路径包含非目录段') };
      }
      return { kind: 'error', error: safeError(err?.code || 'IO_ERROR', '无法检查存储路径') };
    }

    if (st.isSymbolicLink()) {
      return { kind: 'error', error: safeError('SYMLINK_REJECTED', '拒绝读取越界或符号链接路径') };
    }

    const isLast = i === segments.length - 1;
    if (!isLast) {
      if (!st.isDirectory()) {
        return { kind: 'error', error: safeError('ENOTDIR', '中间存储路径不是目录') };
      }
    } else if (expect === 'dir' && !st.isDirectory()) {
      return { kind: 'error', error: safeError('ENOTDIR', '目标存储路径不是目录') };
    } else if (expect === 'file' && !st.isFile()) {
      return { kind: 'error', error: safeError('INVALID_FILE_TYPE', '目标存储路径不是常规文件') };
    }
  }

  return { kind: 'ok', targetPath: current };
}

function readStrictJson(filePath) {
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') return { kind: 'missing' };
    if (err?.code === 'ENOTDIR') {
      return { kind: 'error', error: safeError('ENOTDIR', '文件路径结构异常') };
    }
    return { kind: 'error', error: safeError(err?.code || 'IO_ERROR', '无法读取文件状态') };
  }
  if (st.isSymbolicLink()) {
    return { kind: 'error', error: safeError('SYMLINK_REJECTED', '拒绝读取符号链接文件') };
  }
  if (!st.isFile()) {
    return { kind: 'error', error: safeError('INVALID_FILE_TYPE', '目标不是常规文件') };
  }
  if (st.size > MAX_JSON_FILE_BYTES) {
    return { kind: 'error', error: safeError('FILE_TOO_LARGE', '存储文件超出只读体积上限') };
  }

  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'error', error: safeError(err?.code || 'IO_ERROR', '读取 JSON 文件失败') };
  }

  try {
    const data = JSON.parse(text);
    return { kind: 'ok', data };
  } catch {
    return { kind: 'error', error: safeError('CORRUPT_JSON', '持久化 JSON 文件解析失败') };
  }
}

function inspectSqliteHeader(dbPath) {
  let fd;
  try {
    fd = fs.openSync(dbPath, 'r');
    const buf = Buffer.alloc(20);
    const bytesRead = fs.readSync(fd, buf, 0, 20, 0);
    if (bytesRead < 20 || !buf.subarray(0, 16).equals(SQLITE_HEADER_MAGIC)) {
      return {
        kind: 'error',
        error: safeError('INVALID_SQLITE_FILE', 'Kanban 数据库文件头无效或已损坏'),
      };
    }
    const isWal = buf[18] === 2 || buf[19] === 2;
    return { kind: 'ok', isWal };
  } catch (err) {
    return { kind: 'error', error: safeError(err?.code || 'IO_ERROR', '无法读取数据库文件头') };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function checkWalCompanions(stateDir, allowRootSymlink) {
  const wal = inspectSafePath(stateDir, ['kanban.db-wal'], {
    allowRootSymlink,
    expect: 'file',
  });
  const shm = inspectSafePath(stateDir, ['kanban.db-shm'], {
    allowRootSymlink,
    expect: 'file',
  });
  if (wal.kind === 'error') return { ok: false, error: wal.error };
  if (shm.kind === 'error') return { ok: false, error: shm.error };
  if (wal.kind === 'missing' || shm.kind === 'missing') {
    return {
      ok: false,
      error: safeError(
        'WAL_COMPANION_MISSING',
        'Kanban WAL 数据库缺少伴随文件（-wal/-shm），严格只读模式下不创建辅助文件'
      ),
    };
  }
  return { ok: true };
}

function verificationStatusFromRunVerification(verification, review) {
  if (review && typeof review === 'object') {
    if (review.approved === true) return 'manual_passed';
    if (review.approved === false) return 'failed';
  }
  if (verification && typeof verification === 'object') {
    if (verification.status === 'passed') return 'automated_passed';
    if (verification.status === 'failed') return 'failed';
    if (verification.status === 'blocked') return 'blocked';
    if (verification.status === 'manual') return 'awaiting_manual_review';
  }
  return 'unknown';
}

function readKanbanSource({ profile, mountedKanbanStore, maxRecords, includeArchived }) {
  let rawTasks = [];
  let rawLinks = [];
  const latestRunByTaskId = new Map();
  let truncated = false;

  if (mountedKanbanStore && typeof mountedKanbanStore.listTasks === 'function') {
    try {
      const fetched = mountedKanbanStore.listTasks({
        includeArchived,
        withLinks: false,
        limit: maxRecords + 1,
      });
      if (fetched.length > maxRecords) {
        truncated = true;
        rawTasks = fetched.slice(0, maxRecords);
      } else {
        rawTasks = fetched;
      }
      if (typeof mountedKanbanStore.listLinks === 'function') {
        rawLinks = mountedKanbanStore.listLinks();
      }
      if (typeof mountedKanbanStore.listRuns === 'function') {
        for (const task of rawTasks) {
          const runs = mountedKanbanStore.listRuns(task.id);
          if (Array.isArray(runs) && runs.length > 0) {
            latestRunByTaskId.set(task.id, runs[runs.length - 1]);
          }
        }
      }
    } catch (err) {
      return {
        meta: {
          status: 'error',
          count: 0,
          truncated: false,
          error: safeError(err?.code || 'KANBAN_READ_ERROR', '读取已挂载 Kanban 存储失败'),
        },
        records: [],
        goalLinksByCardKey: new Map(),
      };
    }
  } else {
    const inspected = inspectSafePath(profile.stateDir, ['kanban.db'], {
      allowRootSymlink: profile.isDefault,
      expect: 'file',
    });
    if (inspected.kind === 'missing') {
      return {
        meta: { status: 'not_initialized', count: 0, truncated: false, error: null },
        records: [],
        goalLinksByCardKey: new Map(),
      };
    }
    if (inspected.kind === 'error') {
      return {
        meta: { status: 'error', count: 0, truncated: false, error: inspected.error },
        records: [],
        goalLinksByCardKey: new Map(),
      };
    }

    const headerCheck = inspectSqliteHeader(inspected.targetPath);
    if (headerCheck.kind === 'error') {
      return {
        meta: { status: 'error', count: 0, truncated: false, error: headerCheck.error },
        records: [],
        goalLinksByCardKey: new Map(),
      };
    }
    if (headerCheck.isWal) {
      const companions = checkWalCompanions(profile.stateDir, profile.isDefault);
      if (!companions.ok) {
        return {
          meta: { status: 'error', count: 0, truncated: false, error: companions.error },
          records: [],
          goalLinksByCardKey: new Map(),
        };
      }
    }

    let db = null;
    try {
      db = new DatabaseSync(inspected.targetPath, { readOnly: true });
      const tables = new Set(
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all()
          .map((row) => String(row.name || ''))
      );
      if (!tables.has('tasks')) {
        return {
          meta: {
            status: 'error',
            count: 0,
            truncated: false,
            error: safeError('INVALID_SCHEMA', 'Kanban 数据库缺少 tasks 表'),
          },
          records: [],
          goalLinksByCardKey: new Map(),
        };
      }
      const whereClause = includeArchived ? '' : " WHERE status != 'archived'";
      const rows = db
        .prepare(
          `SELECT * FROM tasks${whereClause} ORDER BY priority DESC, created_at ASC, rowid ASC LIMIT ?`
        )
        .all(maxRecords + 1);
      if (rows.length > maxRecords) {
        truncated = true;
        rawTasks = rows.slice(0, maxRecords);
      } else {
        rawTasks = rows;
      }
      if (tables.has('task_links')) {
        rawLinks = db
          .prepare('SELECT parent_id, child_id FROM task_links ORDER BY parent_id, child_id')
          .all();
      }
      if (tables.has('task_runs') && rawTasks.length > 0) {
        const stmt = db.prepare(
          'SELECT id, task_id, profile, status, claimed_from, run_id, outcome, summary, error, started_at, ended_at FROM task_runs WHERE task_id = ? ORDER BY id DESC LIMIT 1'
        );
        for (const task of rawTasks) {
          const latest = stmt.get(task.id);
          if (latest) latestRunByTaskId.set(task.id, latest);
        }
      }
    } catch (err) {
      return {
        meta: {
          status: 'error',
          count: 0,
          truncated: false,
          error: safeError(err?.code || 'SQLITE_READ_ERROR', '只读查询 Kanban 数据库失败'),
        },
        records: [],
        goalLinksByCardKey: new Map(),
      };
    } finally {
      if (db) {
        try {
          db.close();
        } catch {}
      }
    }
  }

  const keyForCard = (taskId) => `kanban:${enc(profile.id)}:${enc(taskId)}`;
  const loadedIds = new Set(rawTasks.map((t) => String(t.id)));
  const parentsByChild = new Map();
  const childrenByParent = new Map();
  for (const link of rawLinks) {
    const p = String(link.parent_id || '');
    const c = String(link.child_id || '');
    if (!loadedIds.has(p) || !loadedIds.has(c)) continue;
    if (!parentsByChild.has(c)) parentsByChild.set(c, []);
    parentsByChild.get(c).push(p);
    if (!childrenByParent.has(p)) childrenByParent.set(p, []);
    childrenByParent.get(p).push(c);
  }

  const goalLinksByCardKey = new Map();
  const records = rawTasks.map((task) => {
    const id = String(task.id);
    const recordKey = keyForCard(id);
    const latestRun = latestRunByTaskId.get(id) || null;
    const goalVerification = parseJsonSafe(task.goal_verification);
    const verifiedLinks = [];
    for (const parentId of parentsByChild.get(id) || []) {
      verifiedLinks.push({
        relation: 'child_of_kanban_card',
        targetRecordKey: keyForCard(parentId),
        evidenceField: 'task_links.parent_id',
      });
    }
    for (const childId of childrenByParent.get(id) || []) {
      verifiedLinks.push({
        relation: 'parent_of_kanban_card',
        targetRecordKey: keyForCard(childId),
        evidenceField: 'task_links.child_id',
      });
    }

    const goalMode = Boolean(task.goal_mode);
    if (goalMode && typeof task.goal_run_id === 'string' && task.goal_run_id.trim()) {
      goalLinksByCardKey.set(recordKey, {
        goalRunId: task.goal_run_id.trim(),
        goalRunProfile:
          typeof task.goal_run_profile === 'string' ? task.goal_run_profile.trim() : null,
      });
    }

    const hasAssignment = Boolean(
      task.assignee || task.current_run_id != null || task.claim_lock || latestRun
    );
    const reportSummary = truncateText(task.result || latestRun?.summary || '', 300);

    return {
      recordKey,
      source: 'kanban',
      rawId: id,
      profileScope: profile.id,
      profileAttribution: 'physical_store',
      title: truncateText(task.title || id, 160),
      rawStatus: String(task.status || 'unknown'),
      verificationStatus: verificationStatusFromRunVerification(goalVerification, null),
      updatedAt: toIsoOrNull(task.updated_at || task.created_at),
      verifiedLinks,
      evidenceRefs: {
        assignment: hasAssignment
          ? {
              assignee: task.assignee || null,
              currentAttemptId: task.current_run_id != null ? String(task.current_run_id) : null,
              latestAttemptStatus: latestRun?.status || null,
            }
          : null,
        report: reportSummary ? { refType: 'kanban_result', summary: reportSummary } : null,
        review: goalVerification
          ? {
              refType: 'kanban_goal_verification',
              status: String(goalVerification.status || 'unknown'),
            }
          : null,
      },
      meta: {
        goalMode,
        goalState: task.goal_state || null,
        blockKind: task.block_kind || null,
      },
    };
  });

  return {
    meta: { status: 'ok', count: records.length, truncated, error: null },
    records,
    goalLinksByCardKey,
  };
}

function readRunsSource({ profile, cortexDir, maxRecords }) {
  const inspected = inspectSafePath(cortexDir, ['runs.json'], {
    allowRootSymlink: true,
    expect: 'file',
  });
  if (inspected.kind === 'missing') {
    return {
      meta: { status: 'not_initialized', count: 0, truncated: false, error: null },
      records: [],
    };
  }
  if (inspected.kind === 'error') {
    return {
      meta: { status: 'error', count: 0, truncated: false, error: inspected.error },
      records: [],
    };
  }

  const parsed = readStrictJson(inspected.targetPath);
  if (parsed.kind === 'missing') {
    return {
      meta: { status: 'not_initialized', count: 0, truncated: false, error: null },
      records: [],
    };
  }
  if (parsed.kind === 'error') {
    return {
      meta: { status: 'error', count: 0, truncated: false, error: parsed.error },
      records: [],
    };
  }
  if (!parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data) || !Array.isArray(parsed.data.runs)) {
    return {
      meta: {
        status: 'error',
        count: 0,
        truncated: false,
        error: safeError('INVALID_STRUCTURE', 'runs.json 结构不合法，缺少 runs 数组'),
      },
      records: [],
    };
  }

  const scoped = [];
  for (const run of parsed.data.runs) {
    if (!run || typeof run !== 'object' || typeof run.id !== 'string' || !run.id.trim()) {
      continue;
    }
    const explicitProfileId =
      typeof run.profileId === 'string' && run.profileId.trim() ? run.profileId.trim() : null;
    const effectiveProfileId = explicitProfileId || 'default';
    if (effectiveProfileId !== profile.id) continue;
    scoped.push({ run, attribution: explicitProfileId ? 'explicit_field' : 'legacy_default' });
  }

  scoped.sort((a, b) =>
    String(b.run.updatedAt || b.run.createdAt || '').localeCompare(
      String(a.run.updatedAt || a.run.createdAt || '')
    )
  );
  const truncated = scoped.length > maxRecords;
  const sliced = truncated ? scoped.slice(0, maxRecords) : scoped;

  const records = sliced.map(({ run, attribution }) => {
    const recordKey = `run:${enc(profile.id)}:${enc(run.id)}`;
    const verificationStatus = verificationStatusFromRunVerification(run.verification, run.review);
    const hasAssignment = Boolean(
      run.authorization || run.approvedPlanVersion != null || run.planHandoff
    );
    const checks = Array.isArray(run.verification?.checks) ? run.verification.checks : [];

    return {
      recordKey,
      source: 'run',
      rawId: run.id,
      profileScope: profile.id,
      profileAttribution: attribution,
      title: truncateText(run.goal?.name || run.goal?.description || run.id, 160),
      rawStatus: String(run.status || 'unknown'),
      verificationStatus,
      updatedAt: toIsoOrNull(run.updatedAt || run.createdAt),
      verifiedLinks: [],
      evidenceRefs: {
        assignment: hasAssignment
          ? {
              mode: run.mode || 'unknown',
              approvedPlanVersion: run.approvedPlanVersion ?? null,
              permissionMode: run.authorization?.permissionMode || null,
            }
          : null,
        report: run.completionReport
          ? {
              refType: 'run_completion_report',
              generatedAt: run.completionReport.generatedAt || null,
              status: run.completionReport.status || null,
            }
          : null,
        review:
          run.verification || run.review
            ? {
                refType: run.review ? 'run_manual_review' : 'run_verification',
                verificationStatus: run.verification?.status || null,
                passedChecks: run.verification
                  ? run.verification.passed ?? checks.filter((c) => c.status === 'passed').length
                  : null,
                totalChecks: run.verification ? checks.length : null,
                manualApproved:
                  run.review && typeof run.review.approved === 'boolean'
                    ? run.review.approved
                    : null,
              }
            : null,
      },
      meta: {
        mode: run.mode || 'unknown',
        planState: run.mode === 'plan' ? run.planState || null : null,
        planVersion: run.plan?.version ?? null,
        goalVersion: run.goal?.version ?? null,
        sessionId: run.sessionId || null,
        sourceMessageId: run.sourceMessageId || null,
      },
    };
  });

  return {
    meta: { status: 'ok', count: records.length, truncated, error: null },
    records,
    sourceRuns: scoped.map(({ run }) => run),
  };
}

function readStagedWorkflowsSource({ profile, maxRecords, maxFiles }) {
  const rootInspect = inspectSafePath(profile.stateDir, ['workbench', 'staged-workflows'], {
    allowRootSymlink: profile.isDefault,
    expect: 'dir',
  });
  if (rootInspect.kind === 'missing') {
    return {
      meta: { status: 'not_initialized', count: 0, truncated: false, partial: false, failedFiles: 0, error: null },
      records: [],
    };
  }
  if (rootInspect.kind === 'error') {
    return {
      meta: { status: 'error', count: 0, truncated: false, partial: false, failedFiles: 0, error: rootInspect.error },
      records: [],
    };
  }

  let scopeEntries;
  try {
    scopeEntries = fs.readdirSync(rootInspect.targetPath, { withFileTypes: true });
  } catch (err) {
    return {
      meta: {
        status: 'error',
        count: 0,
        truncated: false,
        partial: false,
        failedFiles: 0,
        error: safeError(err?.code || 'IO_ERROR', '无法遍历 staged-workflows 目录'),
      },
      records: [],
    };
  }

  const records = [];
  let scannedFiles = 0;
  let failedFiles = 0;
  let firstError = null;
  let truncated = false;

  for (const scopeEntry of scopeEntries) {
    if (scopeEntry.name === '.DS_Store') continue;
    if (scannedFiles >= maxFiles || records.length >= maxRecords) {
      truncated = true;
      break;
    }
    const scopeName = scopeEntry.name;
    const scopeCheck = inspectSafePath(
      rootInspect.targetPath,
      [scopeName],
      { allowRootSymlink: false, expect: 'dir' }
    );
    if (scopeCheck.kind === 'error') {
      failedFiles += 1;
      if (!firstError) firstError = scopeCheck.error;
      continue;
    }
    if (scopeCheck.kind !== 'ok') continue;

    let files;
    try {
      files = fs.readdirSync(scopeCheck.targetPath, { withFileTypes: true });
    } catch (err) {
      failedFiles += 1;
      if (!firstError) firstError = safeError(err?.code || 'IO_ERROR', '无法读取工作流作用域目录');
      continue;
    }

    for (const fileEntry of files) {
      if (!fileEntry.name.endsWith('.json')) continue;
      if (scannedFiles >= maxFiles || records.length >= maxRecords) {
        truncated = true;
        break;
      }
      scannedFiles += 1;
      const fileCheck = inspectSafePath(scopeCheck.targetPath, [fileEntry.name], {
        allowRootSymlink: false,
        expect: 'file',
      });
      if (fileCheck.kind === 'error') {
        failedFiles += 1;
        if (!firstError) firstError = fileCheck.error;
        continue;
      }
      if (fileCheck.kind !== 'ok') continue;

      const parsed = readStrictJson(fileCheck.targetPath);
      if (parsed.kind === 'error') {
        failedFiles += 1;
        if (!firstError) firstError = parsed.error;
        continue;
      }
      if (parsed.kind !== 'ok') continue;

      const state = parsed.data;
      if (
        !state ||
        typeof state !== 'object' ||
        Array.isArray(state) ||
        typeof state.workflowId !== 'string' ||
        !state.workflowId.trim() ||
        typeof state.title !== 'string' ||
        typeof state.status !== 'string' ||
        !state.owner ||
        typeof state.owner !== 'object' ||
        typeof state.owner.profileId !== 'string' ||
        !Array.isArray(state.stages)
      ) {
        failedFiles += 1;
        if (!firstError) {
          firstError = safeError('INVALID_STRUCTURE', '工作流记录结构不合法');
        }
        continue;
      }
      if (state.owner.profileId !== profile.id) {
        // Foreign owner record: never expose across Profile boundaries.
        continue;
      }

      const recordKey = `staged_workflow:${enc(profile.id)}:${enc(scopeName)}:${enc(state.workflowId)}`;
      const stages = state.stages;
      let totalTasks = 0;
      let hasAssignment = false;
      let hasReviewEvidence = false;
      for (const stage of stages) {
        const tasks = Array.isArray(stage?.tasks) ? stage.tasks : [];
        totalTasks += tasks.length;
        for (const t of tasks) {
          if (t?.workerProfileId || Number(t?.attempts || 0) > 0) hasAssignment = true;
          if (t?.reviewerProfileId && ['PASSED', 'APPROVED', 'REJECTED', 'FAILED'].includes(String(t?.status || ''))) {
            hasReviewEvidence = true;
          }
        }
      }
      const artifacts = Array.isArray(state.artifacts) ? state.artifacts : [];

      records.push({
        recordKey,
        source: 'staged_workflow',
        rawId: state.workflowId,
        profileScope: profile.id,
        profileAttribution: 'physical_store',
        title: truncateText(state.title || state.workflowId, 160),
        rawStatus: state.status,
        verificationStatus: 'unknown',
        updatedAt: toIsoOrNull(state.updatedAt || state.createdAt),
        verifiedLinks: [],
        evidenceRefs: {
          assignment: hasAssignment
            ? { stageCount: stages.length, taskCount: totalTasks }
            : null,
          report:
            artifacts.length > 0
              ? { refType: 'workflow_artifacts', artifactCount: artifacts.length }
              : null,
          review: hasReviewEvidence
            ? { refType: 'workflow_stage_review', stageCount: stages.length }
            : null,
        },
        meta: {
          scopeHash: scopeName,
          stageCount: stages.length,
          taskCount: totalTasks,
          orphanCheckSkipped: state.status === 'RUNNING',
        },
      });
    }
  }

  records.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));

  const hasErrors = failedFiles > 0;
  return {
    meta: {
      status: hasErrors ? 'error' : 'ok',
      count: records.length,
      truncated,
      partial: hasErrors && records.length > 0,
      failedFiles,
      error: hasErrors
        ? safeError(
            records.length > 0 ? 'PARTIAL_READ_ERROR' : firstError?.code || 'WORKFLOW_READ_ERROR',
            records.length > 0
              ? `工作流目录有 ${failedFiles} 个文件读取或校验失败，已保留健康记录`
              : firstError?.message || '读取工作流目录失败'
          )
        : null,
    },
    records,
  };
}

function readSubagentsSource({ profile, maxRecords, maxFiles }) {
  const dirInspect = inspectSafePath(profile.stateDir, ['subagents'], {
    allowRootSymlink: profile.isDefault,
    expect: 'dir',
  });
  if (dirInspect.kind === 'missing') {
    return {
      meta: { status: 'not_initialized', count: 0, truncated: false, partial: false, failedFiles: 0, error: null },
      records: [],
    };
  }
  if (dirInspect.kind === 'error') {
    return {
      meta: { status: 'error', count: 0, truncated: false, partial: false, failedFiles: 0, error: dirInspect.error },
      records: [],
    };
  }

  let entries;
  try {
    entries = fs.readdirSync(dirInspect.targetPath, { withFileTypes: true });
  } catch (err) {
    return {
      meta: {
        status: 'error',
        count: 0,
        truncated: false,
        partial: false,
        failedFiles: 0,
        error: safeError(err?.code || 'IO_ERROR', '无法遍历 subagents 目录'),
      },
      records: [],
    };
  }

  const records = [];
  let scannedFiles = 0;
  let failedFiles = 0;
  let firstError = null;
  let truncated = false;

  for (const entry of entries) {
    if (!entry.name.endsWith('.json')) continue;
    if (scannedFiles >= maxFiles || records.length >= maxRecords) {
      truncated = true;
      break;
    }
    scannedFiles += 1;

    const fileCheck = inspectSafePath(dirInspect.targetPath, [entry.name], {
      allowRootSymlink: false,
      expect: 'file',
    });
    if (fileCheck.kind === 'error') {
      failedFiles += 1;
      if (!firstError) firstError = fileCheck.error;
      continue;
    }
    if (fileCheck.kind !== 'ok') continue;

    const parsed = readStrictJson(fileCheck.targetPath);
    if (parsed.kind === 'error') {
      failedFiles += 1;
      if (!firstError) firstError = parsed.error;
      continue;
    }
    if (parsed.kind !== 'ok') continue;

    const sessionDoc = parsed.data;
    if (
      !sessionDoc ||
      typeof sessionDoc !== 'object' ||
      Array.isArray(sessionDoc) ||
      !Array.isArray(sessionDoc.agents)
    ) {
      failedFiles += 1;
      if (!firstError) {
        firstError = safeError('INVALID_STRUCTURE', 'Subagent 会话文件缺少 agents 数组');
      }
      continue;
    }

    const sessionFileBase = entry.name.slice(0, -'.json'.length);
    const keyForSub = (subId) => `subagent:${enc(profile.id)}:${enc(sessionFileBase)}:${enc(subId)}`;
    const sessionAgentIds = new Set(
      sessionDoc.agents
        .filter((a) => a && typeof a === 'object' && typeof a.id === 'string' && a.id.trim())
        .map((a) => a.id.trim())
    );

    for (const agent of sessionDoc.agents) {
      if (records.length >= maxRecords) {
        truncated = true;
        break;
      }
      if (!agent || typeof agent !== 'object' || typeof agent.id !== 'string' || !agent.id.trim()) {
        continue;
      }
      if (
        typeof agent.profileId === 'string' &&
        agent.profileId.trim() &&
        agent.profileId.trim() !== profile.id
      ) {
        continue;
      }

      const id = agent.id.trim();
      const verifiedLinks = [];
      if (
        typeof agent.continuedFrom === 'string' &&
        agent.continuedFrom.trim() &&
        agent.continuedFrom.trim() !== id &&
        sessionAgentIds.has(agent.continuedFrom.trim())
      ) {
        verifiedLinks.push({
          relation: 'continued_from',
          targetRecordKey: keyForSub(agent.continuedFrom.trim()),
          evidenceField: 'subagent.continuedFrom',
        });
      }
      if (
        typeof agent.continuedBy === 'string' &&
        agent.continuedBy.trim() &&
        agent.continuedBy.trim() !== id &&
        sessionAgentIds.has(agent.continuedBy.trim())
      ) {
        verifiedLinks.push({
          relation: 'continued_by',
          targetRecordKey: keyForSub(agent.continuedBy.trim()),
          evidenceField: 'subagent.continuedBy',
        });
      }
      if (
        typeof agent.rootId === 'string' &&
        agent.rootId.trim() &&
        agent.rootId.trim() !== id &&
        sessionAgentIds.has(agent.rootId.trim())
      ) {
        verifiedLinks.push({
          relation: 'continuation_root',
          targetRecordKey: keyForSub(agent.rootId.trim()),
          evidenceField: 'subagent.rootId',
        });
      }

      const attemptCount = Array.isArray(agent.rawAttempts) && agent.rawAttempts.length > 0
        ? agent.rawAttempts.length
        : 1;
      const reportText = truncateText(agent.text || '', 300);

      records.push({
        recordKey: keyForSub(id),
        source: 'subagent',
        rawId: id,
        profileScope: profile.id,
        profileAttribution: 'physical_store',
        title: truncateText(agent.task || id, 160),
        rawStatus: String(agent.status || 'unknown'),
        // Subagent self-completion or JSON schema validity is not formal acceptance.
        verificationStatus: 'unknown',
        updatedAt: toIsoOrNull(agent.updatedAt || agent.finishedAt || agent.createdAt),
        verifiedLinks,
        evidenceRefs: {
          assignment: {
            role: agent.role || 'worker',
            sessionKey: sessionFileBase,
            attemptCount,
          },
          report: reportText ? { refType: 'subagent_output', summary: reportText } : null,
          review: null,
        },
        meta: {
          role: agent.role || 'worker',
          sessionKey: sessionFileBase,
          schemaValid: typeof agent.schemaValid === 'boolean' ? agent.schemaValid : null,
        },
      });
    }
  }

  records.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));

  const hasErrors = failedFiles > 0;
  return {
    meta: {
      status: hasErrors ? 'error' : 'ok',
      count: records.length,
      truncated,
      partial: hasErrors && records.length > 0,
      failedFiles,
      error: hasErrors
        ? safeError(
            records.length > 0 ? 'PARTIAL_READ_ERROR' : firstError?.code || 'SUBAGENT_READ_ERROR',
            records.length > 0
              ? `Subagent 目录有 ${failedFiles} 个会话文件读取或校验失败，已保留健康记录`
              : firstError?.message || '读取 Subagent 目录失败'
          )
        : null,
    },
    records,
  };
}

function readHandoffsSource({ profile, cortexDir, maxRecords, visibleRuns, sourceRuns }) {
  const inspected = inspectSafePath(cortexDir, ['handoffs', 'mailbox.json'], {
    allowRootSymlink: true,
    expect: 'file',
  });
  if (inspected.kind === 'missing') {
    return {
      meta: { status: 'not_initialized', count: 0, truncated: false, error: null },
      records: [],
    };
  }
  if (inspected.kind === 'error') {
    return {
      meta: { status: 'error', count: 0, truncated: false, error: inspected.error },
      records: [],
    };
  }

  const parsed = readStrictJson(inspected.targetPath);
  if (parsed.kind === 'missing') {
    return {
      meta: { status: 'not_initialized', count: 0, truncated: false, error: null },
      records: [],
    };
  }
  if (parsed.kind === 'error') {
    return {
      meta: { status: 'error', count: 0, truncated: false, error: parsed.error },
      records: [],
    };
  }
  if (
    !parsed.data ||
    typeof parsed.data !== 'object' ||
    Array.isArray(parsed.data) ||
    !Array.isArray(parsed.data.handoffs)
  ) {
    return {
      meta: {
        status: 'error',
        count: 0,
        truncated: false,
        error: safeError('INVALID_STRUCTURE', 'mailbox.json 结构不合法，缺少 handoffs 数组'),
      },
      records: [],
    };
  }

  const scoped = parsed.data.handoffs.filter(
    (item) =>
      item &&
      typeof item === 'object' &&
      typeof item.id === 'string' &&
      item.id.trim() &&
      (item.fromProfileId === profile.id || item.toProfileId === profile.id)
  );
  scoped.sort((a, b) =>
    String(b.updatedAt || b.createdAt || '').localeCompare(
      String(a.updatedAt || a.createdAt || '')
    )
  );
  const truncated = scoped.length > maxRecords;
  const sliced = truncated ? scoped.slice(0, maxRecords) : scoped;

  const records = sliced.map((item) => {
    const id = item.id.trim();
    // Shared identity: identical recordKey whether queried by sender or receiver.
    const recordKey = `handoff:shared:${enc(id)}`;
    const direction = item.fromProfileId === profile.id ? 'outbound' : 'inbound';
    const matchingRuns = (sourceRuns || []).filter((run) => run.id === item.sourceRunId);
    const sourceRun = matchingRuns.length === 1 ? matchingRuns[0] : null;
    const visibleRun = direction === 'outbound' && (visibleRuns || []).find((run) => run.rawId === item.sourceRunId);
    const verifiedSource = Boolean(visibleRun && handoffHasRunProvenance(item, sourceRun));

    const currentAttempt = typeof item.attemptId === 'string' && item.attemptId ? item.attemptId : null;
    const attemptRelation = (evidence) => {
      if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return null;
      if (currentAttempt && evidence.attemptId === currentAttempt) return 'current';
      if (evidence.attemptId && currentAttempt && evidence.attemptId !== currentAttempt) return 'stale';
      // Historical records without attempt identifiers cannot be scoped to a newer attempt.
      if (!currentAttempt && !evidence.attemptId) return 'legacy_unscoped';
      return 'unscoped';
    };
    const reportRelation = attemptRelation(item.report);
    const reviewRelation = attemptRelation(item.review);
    const reviewApplies = reviewRelation === 'current' || reviewRelation === 'legacy_unscoped';
    const verdict = item.review && Object.hasOwn(item.review, 'verdict')
      ? item.review.verdict
      : item.review?.approved === true ? 'PASS' : item.review?.approved === false ? 'FAIL' : null;
    let verificationStatus = 'not_reviewed';
    if (reviewRelation === 'stale') verificationStatus = 'stale_review';
    else if (item.review && (!reviewApplies || (reportRelation && reportRelation !== 'current' && reviewRelation === 'current'))) verificationStatus = 'unknown';
    else if (reviewApplies && verdict === 'PASS') verificationStatus = 'passed';
    else if (reviewApplies && verdict === 'FAIL') verificationStatus = 'failed';
    else if (reviewApplies && verdict === 'PARTIAL') verificationStatus = 'partial';
    else if (item.review) verificationStatus = 'unknown';
    else if (item.status === 'in_review') verificationStatus = 'awaiting_manual_review';

    return {
      recordKey,
      source: 'handoff',
      rawId: id,
      profileScope: profile.id,
      profileAttribution: 'shared_mailbox_participant',
      title: truncateText(item.title || id, 160),
      rawStatus: String(item.status || 'unknown'),
      verificationStatus,
      updatedAt: toIsoOrNull(item.updatedAt || item.createdAt),
      verifiedLinks: verifiedSource ? [{ relation: 'originates_from_run', targetRecordKey: visibleRun.recordKey, evidenceField: 'runProvenance' }] : [],
      evidenceRefs: {
        assignment: {
          fromProfileId: item.fromProfileId,
          toProfileId: item.toProfileId,
          attemptId: currentAttempt,
          attemptCount: Number(item.attemptCount || 1),
          ...(direction === 'outbound' ? {
            sourceSessionId: item.sourceSessionId || null,
            declaredSourceRunId: item.sourceRunId || null,
            sourceRunRelation: verifiedSource ? 'verified' : item.sourceRunId ? 'unverified' : 'absent',
            deliveredAttemptId: item.resultDelivery?.deliveredAttemptId || null,
            deliverySessionId: item.resultDelivery?.targetSessionId || null,
            deliveredAt: item.resultDelivery?.deliveredAt || null,
          } : {}),
        },
        report:
          item.report && typeof item.report === 'object'
            ? {
                refType: 'handoff_report',
                attemptId: item.report.attemptId || null,
                attemptRelation: reportRelation,
                status: item.report.status || null,
                summary: truncateText(item.report.summary || '', 300),
              }
            : null,
        review:
          item.review && typeof item.review === 'object'
            ? {
                refType: 'handoff_review',
                verdict: verdict || null,
                attemptId: item.review.attemptId || null,
                attemptRelation: reviewRelation,
                by: item.review.reviewerProfileId || item.review.by || null,
              }
            : null,
      },
      meta: {
        fromProfileId: item.fromProfileId,
        toProfileId: item.toProfileId,
        direction,
      },
    };
  });

  return {
    meta: { status: 'ok', count: records.length, truncated, error: null },
    records,
  };
}

/**
 * Query a Profile-scoped, side-effect-free unified read-only task view across
 * Kanban, Runs, Staged Workflows, Subagents, and Profile Handoffs.
 */
export function queryUnifiedTasks({
  profile,
  cortexDir,
  mountedKanbanStore = null,
  includeArchived = false,
  limits = {},
} = {}) {
  if (!profile || typeof profile.id !== 'string' || typeof profile.stateDir !== 'string') {
    throw new Error('queryUnifiedTasks requires a resolved ProfileContext');
  }
  const resolvedCortexDir = path.resolve(
    cortexDir || (profile.isDefault ? profile.home : path.dirname(path.dirname(profile.home)))
  );
  const maxRecordsPerSource = clampPositiveInt(
    limits.maxRecordsPerSource,
    DEFAULT_MAX_RECORDS_PER_SOURCE,
    1,
    1000
  );
  const maxFilesPerSource = clampPositiveInt(
    limits.maxFilesPerSource,
    DEFAULT_MAX_FILES_PER_SOURCE,
    1,
    1000
  );
  const maxTotal = clampPositiveInt(limits.limit, DEFAULT_MAX_TOTAL_RECORDS, 1, 2000);

  const kanbanRes = readKanbanSource({
    profile,
    mountedKanbanStore,
    maxRecords: maxRecordsPerSource,
    includeArchived: Boolean(includeArchived),
  });
  const runsRes = readRunsSource({
    profile,
    cortexDir: resolvedCortexDir,
    maxRecords: maxRecordsPerSource,
  });
  const workflowsRes = readStagedWorkflowsSource({
    profile,
    maxRecords: maxRecordsPerSource,
    maxFiles: maxFilesPerSource,
  });
  const subagentsRes = readSubagentsSource({
    profile,
    maxRecords: maxRecordsPerSource,
    maxFiles: maxFilesPerSource,
  });
  const handoffsRes = readHandoffsSource({
    profile,
    cortexDir: resolvedCortexDir,
    maxRecords: maxRecordsPerSource,
    visibleRuns: runsRes.records,
    sourceRuns: runsRes.sourceRuns,
  });

  for (const handoff of handoffsRes.records) {
    const link = handoff.verifiedLinks.find((entry) => entry.relation === 'originates_from_run');
    const run = link && runsRes.records.find((entry) => entry.recordKey === link.targetRecordKey);
    if (run) run.verifiedLinks.push({ relation: 'delegated_to_handoff', targetRecordKey: handoff.recordKey, evidenceField: 'reverse:runProvenance' });
  }

  // Explicit cross-source verification for Kanban Goal Card <-> Run ONLY when
  // goal_run_id, goal_run_profile === profile.id, AND target Run exists in this Profile.
  const runByRawId = new Map(runsRes.records.map((r) => [r.rawId, r]));
  const cardByKey = new Map(kanbanRes.records.map((c) => [c.recordKey, c]));
  for (const [cardKey, binding] of kanbanRes.goalLinksByCardKey.entries()) {
    if (!binding || binding.goalRunProfile !== profile.id) continue;
    const targetRun = runByRawId.get(binding.goalRunId);
    const sourceCard = cardByKey.get(cardKey);
    if (!targetRun || !sourceCard) continue;
    sourceCard.verifiedLinks.push({
      relation: 'drives_goal_run',
      targetRecordKey: targetRun.recordKey,
      evidenceField: 'tasks.goal_run_id',
    });
    targetRun.verifiedLinks.push({
      relation: 'driven_by_kanban_card',
      targetRecordKey: sourceCard.recordKey,
      evidenceField: 'reverse:tasks.goal_run_id',
    });
  }

  const combined = [
    ...kanbanRes.records,
    ...runsRes.records,
    ...workflowsRes.records,
    ...subagentsRes.records,
    ...handoffsRes.records,
  ];
  combined.sort((a, b) => {
    const tDiff = String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    return tDiff !== 0 ? tDiff : a.recordKey.localeCompare(b.recordKey);
  });

  const totalTruncated = combined.length > maxTotal;
  const records = totalTruncated ? combined.slice(0, maxTotal) : combined;
  const returnedKeys = new Set(records.map((record) => record.recordKey));
  for (const record of records) {
    const hadRunLink = record.verifiedLinks.some((link) => link.relation === 'originates_from_run');
    record.verifiedLinks = record.verifiedLinks.filter((link) =>
      !['originates_from_run', 'delegated_to_handoff'].includes(link.relation) || returnedKeys.has(link.targetRecordKey));
    if (hadRunLink && !record.verifiedLinks.some((link) => link.relation === 'originates_from_run')) {
      record.evidenceRefs.assignment.sourceRunRelation = 'unverified';
    }
  }

  // Keep per-source count strictly aligned with records actually returned.
  const returnedCountBySource = {
    kanban: 0,
    run: 0,
    staged_workflow: 0,
    subagent: 0,
    handoff: 0,
  };
  for (const r of records) {
    if (Object.prototype.hasOwnProperty.call(returnedCountBySource, r.source)) {
      returnedCountBySource[r.source] += 1;
    }
  }

  return {
    schemaVersion: UNIFIED_TASK_VIEW_SCHEMA_VERSION,
    readOnly: true,
    snapshotSemantics: 'best_effort_non_atomic',
    profileScope: profile.id,
    generatedAt: new Date().toISOString(),
    truncated:
      totalTruncated ||
      kanbanRes.meta.truncated ||
      runsRes.meta.truncated ||
      workflowsRes.meta.truncated ||
      subagentsRes.meta.truncated ||
      handoffsRes.meta.truncated,
    totalReturned: records.length,
    sources: {
      kanban: { ...kanbanRes.meta, count: returnedCountBySource.kanban },
      runs: { ...runsRes.meta, count: returnedCountBySource.run },
      stagedWorkflows: { ...workflowsRes.meta, count: returnedCountBySource.staged_workflow },
      subagents: { ...subagentsRes.meta, count: returnedCountBySource.subagent },
      handoffs: { ...handoffsRes.meta, count: returnedCountBySource.handoff },
    },
    records,
  };
}
