/**
 * Cortex Kanban store — per-profile SQLite task board.
 *
 * Adapted from Hermes Agent's Kanban kernel (`hermes_cli/kanban_db.py`, MIT):
 * the SQL schema shape, status/block/workspace constants, CAS claim algorithm,
 * dependency gating, block recency accounting and event names are copied and
 * trimmed. The Python implementation is NOT copied; this is a Node 26
 * `node:sqlite` rewrite with explicit `BEGIN IMMEDIATE` transactions.
 *
 * Scope:
 * - One store instance per profile, backed by `<stateDir>/kanban.db`.
 * - The store owns the board state machine only. It never spawns processes and
 *   never touches git: worktrees are metadata, the worker/core creates them.
 * - All timestamps are epoch milliseconds. Hermes constants are converted at
 *   the API edge (`*_SECONDS * 1000`), never mixed.
 *
 * Canonical statuses and transitions:
 *
 *   triage  -> todo, ready, archived
 *   todo    -> triage, ready, blocked, archived
 *   ready   -> triage, todo, running, blocked, review, done, archived
 *   running -> triage, todo, ready, blocked, review, done, archived
 *   blocked -> triage, todo, ready, review, done, archived
 *   review  -> triage, todo, ready, done, archived
 *   done    -> triage, todo, ready, archived
 *   archived-> triage, todo, ready
 *
 * `scheduled` is intentionally not implemented: Cortex already has scheduled
 * tasks, and the master plan names eight board statuses. The dispatcher claims
 * only `ready` (implementation lane) and `review` (review lane); `running` is
 * only reachable through `claim`/`claimReview` or recovery.
 *
 * Dependencies: a child is claimable only when every parent is `done` or
 * `archived`. Links are rejected while the child is running/claimed, and
 * cycles are rejected at link time. Linking a `ready` child to an open parent
 * demotes it to `todo` and emits `dependency_wait`.
 *
 * Claiming uses a compare-and-swap under a single-writer transaction:
 * `status='ready' AND claim_lock IS NULL` (plus the expected assignee). A
 * second claim returns `null`; it can never produce two owners.
 *
 * Ownership: every mutating method uses the synchronous connection, so one
 * process is the writer. Two dispatchers on one DB still cannot double-claim
 * because the CAS lives in SQLite. Use one dispatcher per board.
 *
 * License: the adapted Hermes material is MIT; this file keeps that notice.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export const KANBAN_SCHEMA_VERSION = 4;

export const STATUSES = Object.freeze([
  'triage',
  'todo',
  'ready',
  'running',
  'blocked',
  'review',
  'done',
  'archived',
]);

/** Statuses a card may be created in. `running` is only reachable via claim. */
export const INITIAL_STATUSES = Object.freeze(['triage', 'todo', 'ready', 'blocked']);

/**
 * Goal-Run state machine values stored in `tasks.goal_state`. The board status
 * is a coarse projection of this precise Run state; only `finalizeGoal` may
 * turn a goal card into `done`.
 */
export const GOAL_STATES = Object.freeze([
  'planning',
  'pending_approval',
  'running',
  'verifying',
  'awaiting_review',
  'blocked',
  'paused',
  'cancelled',
  'failed',
  'completed',
  'reopened',
  'invalid_completion',
]);

/** Board statuses the goal coordinator may project. `done` is finalize-only. */
const GOAL_STATUSES = Object.freeze([
  'ready',
  'todo',
  'running',
  'blocked',
  'review',
  'archived',
]);

export const VALID_BLOCK_KINDS = Object.freeze([
  'dependency',
  'needs_input',
  'capability',
  'transient',
]);

export const VALID_WORKSPACE_KINDS = Object.freeze(['scratch', 'dir', 'worktree']);

/** Parents in these statuses no longer gate their children. */
export const TERMINAL_PARENT_STATUSES = Object.freeze(['done', 'archived']);

/** Manual board moves (UI drag / operator). `moveTask` enforces this matrix. */
export const MANUAL_TRANSITIONS = Object.freeze({
  triage: Object.freeze(['todo', 'ready', 'archived']),
  todo: Object.freeze(['triage', 'ready', 'blocked', 'archived']),
  ready: Object.freeze(['triage', 'todo', 'blocked', 'review', 'done', 'archived']),
  running: Object.freeze(['triage', 'todo', 'ready', 'blocked', 'review', 'done', 'archived']),
  blocked: Object.freeze(['triage', 'todo', 'ready', 'review', 'done', 'archived']),
  review: Object.freeze(['triage', 'todo', 'ready', 'done', 'archived']),
  done: Object.freeze(['triage', 'todo', 'ready', 'archived']),
  archived: Object.freeze(['triage', 'todo', 'ready']),
});

/** Hermes `DEFAULT_CLAIM_TTL_SECONDS` (15 min) in Cortex milliseconds. */
export const DEFAULT_CLAIM_TTL_MS = 15 * 60 * 1000;

/** Hermes `DEFAULT_FAILURE_LIMIT`: consecutive non-successes before auto-block. */
export const DEFAULT_FAILURE_LIMIT = 2;

/** Hermes `BLOCK_RECURRENCE_LIMIT`: same-kind re-block escalates to triage. */
export const BLOCK_RECURRENCE_LIMIT = 2;

/** Run-row statuses. `running` is the only open state. */
export const RUN_STATUSES = Object.freeze([
  'running',
  'done',
  'review',
  'changes_requested',
  'blocked',
  'released',
  'reclaimed',
  'crashed',
  'failed',
]);

export class KanbanError extends Error {
  constructor(message, code = 'KANBAN_ERROR', details = undefined) {
    super(message);
    this.name = 'KanbanError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

// ---------------------------------------------------------------------------
// Constants / helpers
// ---------------------------------------------------------------------------

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS tasks (
    id                   TEXT PRIMARY KEY,
    title                TEXT NOT NULL,
    body                 TEXT,
    assignee             TEXT,
    status               TEXT NOT NULL DEFAULT 'ready',
    priority             INTEGER NOT NULL DEFAULT 0,
    created_by           TEXT,
    created_at           INTEGER NOT NULL,
    updated_at           INTEGER NOT NULL,
    started_at           INTEGER,
    completed_at         INTEGER,
    workspace_kind       TEXT NOT NULL DEFAULT 'scratch',
    workspace_path       TEXT,
    -- v3: explicit source Git top-level and optional base ref for ordinary
    -- worktree cards. The dispatcher binds a managed worktree from these.
    workspace_repo_root  TEXT,
    workspace_base_ref   TEXT,
    branch               TEXT,
    run_id               TEXT,
    goal_mode            INTEGER NOT NULL DEFAULT 0,
    goal_max_turns       INTEGER,
    -- Goal-Run binding. The acceptance array is user-owned JSON and is never
    -- writable by agents; goal_generation increments on every new binding.
    goal_run_id          TEXT,
    goal_run_profile     TEXT,
    goal_workspace_path  TEXT,
    goal_acceptance      TEXT,
    goal_state           TEXT,
    goal_plan_version    INTEGER,
    goal_verification    TEXT,
    goal_generation      INTEGER NOT NULL DEFAULT 0,
    claim_lock           TEXT,
    claim_expires        INTEGER,
    worker_pid           INTEGER,
    -- Restart-stable fingerprint supplied by the spawner ("boot:start" or a
    -- caller-defined token). Kept even after the run ends so crash recovery can
    -- distinguish our worker from a recycled PID.
    worker_started_at    TEXT,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    max_retries          INTEGER,
    max_runtime_seconds  INTEGER,
    last_failure_error   TEXT,
    last_heartbeat_at    INTEGER,
    current_run_id       INTEGER,
    idempotency_key      TEXT,
    result               TEXT,
    block_kind           TEXT,
    block_recurrences    INTEGER NOT NULL DEFAULT 0,
    -- 1 = only an explicit unblock may leave 'blocked' (typed human block or a
    -- tripped failure breaker). 0 = machine-recoverable.
    block_sticky         INTEGER NOT NULL DEFAULT 0,
    -- Phase to resume after an explicit unblock ('ready' or 'review').
    blocked_from         TEXT,
    execution_scope      TEXT
);

CREATE TABLE IF NOT EXISTS task_links (
    parent_id  TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    child_id   TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (parent_id, child_id)
);

CREATE TABLE IF NOT EXISTS task_comments (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id    TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    author     TEXT NOT NULL,
    body       TEXT NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS task_events (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id    TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    run_id     INTEGER,
    kind       TEXT NOT NULL,
    payload    TEXT,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS task_runs (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id             TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    profile             TEXT,
    status              TEXT NOT NULL,
    -- Lane the run was claimed from: ready | review.
    claimed_from        TEXT,
    -- External run-engine id (string-safe), written by recordSpawn.
    run_id              TEXT,
    claim_lock          TEXT,
    claim_expires       INTEGER,
    worker_pid          INTEGER,
    worker_started_at   TEXT,
    max_runtime_seconds INTEGER,
    last_heartbeat_at   INTEGER,
    started_at          INTEGER NOT NULL,
    ended_at            INTEGER,
    outcome             TEXT,
    summary             TEXT,
    error               TEXT,
    metadata            TEXT
);

CREATE INDEX IF NOT EXISTS idx_tasks_status      ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_lane        ON tasks(status, priority, created_at);
CREATE INDEX IF NOT EXISTS idx_tasks_assignee    ON tasks(assignee, status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_idem
    ON tasks(idempotency_key)
    WHERE idempotency_key IS NOT NULL AND status != 'archived';
CREATE INDEX IF NOT EXISTS idx_links_child       ON task_links(child_id);
CREATE INDEX IF NOT EXISTS idx_links_parent      ON task_links(parent_id);
CREATE INDEX IF NOT EXISTS idx_comments_task     ON task_comments(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_events_task       ON task_events(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_runs_task         ON task_runs(task_id, started_at);
CREATE INDEX IF NOT EXISTS idx_runs_status       ON task_runs(status);
`;

/**
 * Goal columns added in schema v2. Existing boards are migrated additively:
 * only columns absent from `PRAGMA table_info(tasks)` are ALTERed in.
 */
const GOAL_COLUMN_MIGRATIONS = Object.freeze([
  ['goal_run_id', 'TEXT'],
  ['goal_run_profile', 'TEXT'],
  ['goal_workspace_path', 'TEXT'],
  ['goal_acceptance', 'TEXT'],
  ['goal_state', 'TEXT'],
  ['goal_plan_version', 'INTEGER'],
  ['goal_verification', 'TEXT'],
  ['goal_generation', 'INTEGER NOT NULL DEFAULT 0'],
]);

/**
 * Workspace-binding columns added in schema v3. Existing boards are migrated
 * additively through the same PRAGMA-driven path as the goal columns.
 */
const WORKSPACE_COLUMN_MIGRATIONS = Object.freeze([
  ['workspace_repo_root', 'TEXT'],
  ['workspace_base_ref', 'TEXT'],
]);

function requireNonEmptyString(value, field) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new KanbanError(`${field} is required`, 'invalid_input', { field });
  }
  return value.trim();
}

function optionalString(value, field) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new KanbanError(`${field} must be a string`, 'invalid_input', { field });
  }
  return value.trim() || null;
}

function optionalInteger(value, field, { min = null, max = null } = {}) {
  if (value === undefined || value === null) return null;
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number) || !Number.isInteger(number)) {
    throw new KanbanError(`${field} must be an integer`, 'invalid_input', { field });
  }
  if (min !== null && number < min) {
    throw new KanbanError(`${field} must be >= ${min}`, 'invalid_input', { field });
  }
  if (max !== null && number > max) {
    throw new KanbanError(`${field} must be <= ${max}`, 'invalid_input', { field });
  }
  return number;
}

function positiveIntegerOption(value, field) {
  const number = optionalInteger(value, field, { min: 1 });
  if (number === null) {
    throw new KanbanError(`${field} must be a positive integer`, 'invalid_input', { field });
  }
  return number;
}

/** Mirrors server/worktree-binding.mjs limits; the helper stays authoritative. */
const MAX_WORKSPACE_BASE_REF_LENGTH = 1024;
const WORKSPACE_BASE_REF_WHITESPACE_PATTERN = /\s/;
const WORKSPACE_BASE_REF_CONTROL_PATTERN = /[\0\r\n]/;

/**
 * Validate the shape of an explicit source Git top-level for a worktree card.
 * Whether the path really is a Git top-level is decided by
 * server/worktree-binding.mjs at dispatch time; the store never runs git.
 */
function validateWorkspaceRepoRoot(value, field) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.includes('\0') ||
    !path.isAbsolute(value)
  ) {
    throw new KanbanError(
      `${field} must be an absolute path to the source Git top-level`,
      'invalid_workspace_repo_root',
      { field }
    );
  }
  return path.resolve(value);
}

/**
 * Mirror the helper's base-ref shape validation. The helper remains the final
 * authority: this only rejects inputs that can never be a valid Git revision.
 */
function validateWorkspaceBaseRef(value, field) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_WORKSPACE_BASE_REF_LENGTH ||
    value.trim() !== value ||
    WORKSPACE_BASE_REF_WHITESPACE_PATTERN.test(value) ||
    WORKSPACE_BASE_REF_CONTROL_PATTERN.test(value) ||
    value.startsWith('-')
  ) {
    throw new KanbanError(
      `${field} must be a trimmed, non-empty Git revision without whitespace or a leading dash`,
      'invalid_workspace_base_ref',
      { field }
    );
  }
  return value;
}

function jsonOrNull(value) {
  if (value === undefined || value === null) return null;
  return JSON.stringify(value);
}

function parseJsonOrNull(value) {
  if (value === undefined || value === null) return null;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** Acceptance is always exposed as an array; malformed storage degrades to []. */
function parseGoalAcceptance(value) {
  if (value === undefined || value === null) return [];
  const parsed = parseJsonOrNull(value);
  return Array.isArray(parsed) ? parsed : [];
}

function assertGoalState(value, field = 'state') {
  if (!GOAL_STATES.includes(value)) {
    throw new KanbanError(
      `${field} must be one of ${GOAL_STATES.join(', ')}`,
      'invalid_input',
      { field, state: value }
    );
  }
  return value;
}

/** Canonicalize absolute paths for identity checks; compare others verbatim. */
function sameWorkspacePath(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  if (path.isAbsolute(left) && path.isAbsolute(right)) {
    return path.resolve(left) === path.resolve(right);
  }
  return left === right;
}

/** Structural JSON equality used to keep `updateGoalRunState` idempotent. */
function jsonValueEquals(left, right) {
  if (left === right) return true;
  if (left === null || right === null) return false;
  if (typeof left !== typeof right) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    return left.every((value, index) => jsonValueEquals(value, right[index]));
  }
  if (typeof left === 'object') {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(right, key) &&
        jsonValueEquals(left[key], right[key])
    );
  }
  return false;
}

/** A check only counts as passed when it explicitly passed. */
function classifyVerificationCheck(check) {
  if (check && typeof check === 'object') {
    if (check.status === 'manual' || check.manual === true) return 'manual';
    if (
      check.status === 'failed' ||
      check.failed === true ||
      check.passed === false ||
      check.ok === false
    ) {
      return 'failed';
    }
    if (check.status === 'passed' || check.passed === true || check.ok === true) {
      return 'passed';
    }
  }
  return 'failed';
}

function summarizeVerification(verification) {
  if (!verification || typeof verification !== 'object' || Array.isArray(verification)) {
    return null;
  }
  const checks = Array.isArray(verification.checks) ? verification.checks : [];
  let passed = 0;
  let failed = 0;
  let manual = 0;
  for (const check of checks) {
    const outcome = classifyVerificationCheck(check);
    if (outcome === 'passed') passed += 1;
    else if (outcome === 'manual') manual += 1;
    else failed += 1;
  }
  return {
    status: typeof verification.status === 'string' ? verification.status : null,
    passed,
    failed,
    manual,
  };
}

/**
 * A goal may only be completed on evidence that is explicitly passed, has at
 * least one check, and contains no failed or manual checks.
 */
function evaluateGoalVerification(verification) {
  const summary = summarizeVerification(verification) ?? {
    status: null,
    passed: 0,
    failed: 0,
    manual: 0,
  };
  const checks =
    verification && typeof verification === 'object' && Array.isArray(verification.checks)
      ? verification.checks
      : [];
  const ok =
    Boolean(verification) &&
    typeof verification === 'object' &&
    !Array.isArray(verification) &&
    verification.status === 'passed' &&
    checks.length > 0 &&
    summary.failed === 0 &&
    summary.manual === 0;
  return { ok, summary, checks: checks.length };
}

function truncate(value, limit) {
  if (value === undefined || value === null) return null;
  const text = String(value);
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function assertStatus(status, field = 'status') {
  if (!STATUSES.includes(status)) {
    throw new KanbanError(
      `${field} must be one of ${STATUSES.join(', ')}`,
      'invalid_status',
      { field, status }
    );
  }
  return status;
}

/** `t_` + 4 hex bytes, matching Hermes' collision rationale. */
export function newTaskId() {
  return `t_${randomBytes(4).toString('hex')}`;
}

/** Unique claim owner token. Persisted in `claim_lock`, never reused by accident. */
export function makeOwnerToken(prefix = 'cortex') {
  let host = 'unknown';
  try {
    host = os.hostname() || host;
  } catch {
    // hostname is best-effort only; the token still has pid+random entropy.
  }
  return `${prefix}:${host}:${process.pid}:${randomBytes(4).toString('hex')}`;
}

/**
 * Default liveness probe for a recorded worker PID. `EPERM` means the process
 * exists but belongs to someone else, which still counts as alive.
 * A fingerprint-aware caller can inject its own `isWorkerAlive(pid, fingerprint)`
 * to also detect PID reuse after a reboot.
 */
export function defaultIsWorkerAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error && error.code === 'EPERM';
  }
}

// ---------------------------------------------------------------------------
// Store factory
// ---------------------------------------------------------------------------

/**
 * @param {object} options
 * @param {string} [options.dbPath]   Explicit DB path; normally `<stateDir>/kanban.db`.
 * @param {string} [options.stateDir] Profile state dir; derives dbPath and workspace root.
 * @param {() => number} [options.now] Clock injection (epoch ms). Defaults to Date.now.
 */
export function createKanbanStore(options = {}) {
  const { dbPath: rawDbPath, stateDir: rawStateDir, now: nowFn } = options;
  if (!rawDbPath && !rawStateDir) {
    throw new KanbanError('createKanbanStore requires dbPath or stateDir', 'invalid_input');
  }

  const dbPath = rawDbPath
    ? rawDbPath === ':memory:'
      ? ':memory:'
      : path.resolve(rawDbPath)
    : path.join(path.resolve(rawStateDir), 'kanban.db');

  const stateDir = rawStateDir
    ? path.resolve(rawStateDir)
    : dbPath === ':memory:'
      ? path.join(os.tmpdir(), `cortex-kanban-mem-${process.pid}-${randomBytes(4).toString('hex')}`)
      : path.dirname(dbPath);

  const now = typeof nowFn === 'function' ? nowFn : () => Date.now();
  const workspaceRoot = path.join(stateDir, 'kanban', 'workspaces');
  const worktreeRoot = path.join(stateDir, 'kanban', 'worktrees');

  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec('PRAGMA foreign_keys = ON');
    const versionRow = db.prepare('PRAGMA user_version').get();
    const version = Number(versionRow?.user_version ?? 0);
    if (version > KANBAN_SCHEMA_VERSION) {
      throw new KanbanError(
        `kanban DB schema version ${version} is newer than this build (${KANBAN_SCHEMA_VERSION})`,
        'schema_too_new',
        { version }
      );
    }
    db.exec(SCHEMA_SQL);
    // Additive v2/v3 migration. ALTER TABLE is not idempotent, so ask SQLite
    // which columns already exist and only add the missing ones. Ordinary
    // cards keep their values and read back NULL/0 for new fields.
    const taskColumns = new Set(
      db.prepare('PRAGMA table_info(tasks)').all().map((column) => column.name)
    );
    for (const [name, definition] of [
      ...GOAL_COLUMN_MIGRATIONS,
      ...WORKSPACE_COLUMN_MIGRATIONS,
      ['execution_scope', 'TEXT'],
    ]) {
      if (!taskColumns.has(name)) {
        db.exec(`ALTER TABLE tasks ADD COLUMN ${name} ${definition}`);
      }
    }
    if (version < KANBAN_SCHEMA_VERSION) {
      db.exec(`PRAGMA user_version = ${KANBAN_SCHEMA_VERSION}`);
    }
  } catch (error) {
    try {
      db.close();
    } catch {
      // Preserve the original open/migration error.
    }
    throw error;
  }

  let txnDepth = 0;
  let closed = false;

  function tx(fn) {
    if (txnDepth > 0) return fn();
    db.exec('BEGIN IMMEDIATE');
    txnDepth += 1;
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Keep the original failure; rollback noise must not mask it.
      }
      throw error;
    } finally {
      txnDepth -= 1;
    }
  }

  function insertRow(table, values) {
    const columns = Object.keys(values);
    const sql = `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns
      .map(() => '?')
      .join(', ')})`;
    return db.prepare(sql).run(...columns.map((column) => {
      const value = values[column];
      return value === undefined ? null : value;
    }));
  }

  function rawTaskRow(taskId) {
    return db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) ?? null;
  }

  function requireTaskRow(taskId) {
    const row = rawTaskRow(taskId);
    if (!row) {
      throw new KanbanError(`unknown task ${taskId}`, 'unknown_task', { taskId });
    }
    return row;
  }

  function requireGoalTaskRow(taskId) {
    const row = requireTaskRow(taskId);
    if (!row.goal_mode) {
      throw new KanbanError(`task ${taskId} is not a goal card`, 'not_goal_card', { taskId });
    }
    return row;
  }

  function linkedIds(taskId, want, where) {
    return db
      .prepare(`SELECT ${want} AS linked FROM task_links WHERE ${where} = ? ORDER BY ${want}`)
      .all(taskId)
      .map((row) => row.linked);
  }

  /** Normalize goal/workspace columns so every task object exposes one shape. */
  function decorateGoalFields(task) {
    task.goal_mode = task.goal_mode ? 1 : 0;
    task.goal_run_id = task.goal_run_id === undefined ? null : task.goal_run_id;
    task.goal_run_profile =
      task.goal_run_profile === undefined ? null : task.goal_run_profile;
    task.goal_workspace_path =
      task.goal_workspace_path === undefined ? null : task.goal_workspace_path;
    task.goal_acceptance = parseGoalAcceptance(task.goal_acceptance);
    task.goal_state = task.goal_state === undefined ? null : task.goal_state;
    task.goal_plan_version =
      task.goal_plan_version === undefined || task.goal_plan_version === null
        ? null
        : Number(task.goal_plan_version);
    task.goal_verification = parseJsonOrNull(task.goal_verification);
    task.goal_generation = Number(task.goal_generation ?? 0);
    // v3 workspace-binding fields. Legacy rows read back NULL.
    task.workspace_repo_root =
      task.workspace_repo_root === undefined ? null : task.workspace_repo_root;
    task.workspace_base_ref =
      task.workspace_base_ref === undefined ? null : task.workspace_base_ref;
    return task;
  }

  function decorateTask(row) {
    if (!row) return null;
    const task = decorateGoalFields({ ...row });
    task.execution_scope = parseJsonOrNull(task.execution_scope);
    task.block_sticky = task.block_sticky ? 1 : 0;
    task.parents = linkedIds(task.id, 'parent_id', 'child_id');
    task.children = linkedIds(task.id, 'child_id', 'parent_id');
    return task;
  }

  function getTask(taskId) {
    if (typeof taskId !== 'string' || !taskId) return null;
    return decorateTask(rawTaskRow(taskId));
  }

  function appendEventTx(taskId, kind, payload, runId = null, at = now()) {
    const info = insertRow('task_events', {
      task_id: taskId,
      run_id: runId === undefined ? null : runId,
      kind,
      payload: jsonOrNull(payload),
      created_at: at,
    });
    return Number(info.lastInsertRowid);
  }

  function eventRowToObject(row) {
    return {
      id: Number(row.id),
      taskId: row.task_id,
      runId: row.run_id === null || row.run_id === undefined ? null : Number(row.run_id),
      kind: row.kind,
      payload: parseJsonOrNull(row.payload),
      createdAt: Number(row.created_at),
    };
  }

  function runRowToObject(row) {
    return {
      ...row,
      id: Number(row.id),
      metadata: parseJsonOrNull(row.metadata),
    };
  }

  function parentsSatisfied(taskId) {
    return (
      db
        .prepare(
          `SELECT 1 FROM task_links l
             JOIN tasks p ON p.id = l.parent_id
            WHERE l.child_id = ?
              AND p.status NOT IN ('done', 'archived')
            LIMIT 1`
        )
        .get(taskId) === undefined
    );
  }

  function unsatisfiedParents(taskId) {
    return db
      .prepare(
        `SELECT p.id, p.status FROM task_links l
           JOIN tasks p ON p.id = l.parent_id
          WHERE l.child_id = ?
            AND p.status NOT IN ('done', 'archived')
          ORDER BY p.id`
      )
      .all(taskId)
      .map((row) => ({ id: row.id, status: row.status }));
  }

  function retryStatusForTask(taskId, currentRunId = null) {
    let runRow = null;
    if (currentRunId !== null && currentRunId !== undefined) {
      runRow = db.prepare('SELECT claimed_from FROM task_runs WHERE id = ? AND task_id = ?').get(
        Number(currentRunId),
        taskId
      );
    }
    if (!runRow) {
      runRow = db
        .prepare(
          "SELECT claimed_from FROM task_runs WHERE task_id = ? AND status = 'running' ORDER BY id DESC LIMIT 1"
        )
        .get(taskId);
    }
    return runRow?.claimed_from === 'review' ? 'review' : 'ready';
  }

  function effectiveFailureLimit(taskRow, failureLimit) {
    if (taskRow.max_retries !== null && taskRow.max_retries !== undefined) {
      return { limit: Number(taskRow.max_retries), source: 'task' };
    }
    return { limit: Number(failureLimit ?? DEFAULT_FAILURE_LIMIT), source: 'dispatcher' };
  }

  /** End the currently open run row (if any). Caller clears current_run_id. */
  function endRunRow(taskRow, { outcome, status, summary = null, error = null, metadata = null, at = now() }) {
    let runId = taskRow?.current_run_id ?? null;
    if (runId === null || runId === undefined) {
      const row = db
        .prepare(
          "SELECT id FROM task_runs WHERE task_id = ? AND status = 'running' ORDER BY id DESC LIMIT 1"
        )
        .get(taskRow.id);
      runId = row?.id ?? null;
    }
    if (runId === null || runId === undefined) return null;
    db.prepare(
      `UPDATE task_runs
          SET status = ?, outcome = ?, ended_at = ?,
              summary = COALESCE(?, summary),
              error = COALESCE(?, error),
              metadata = COALESCE(?, metadata)
        WHERE id = ? AND status = 'running'`
    ).run(status, outcome, at, summary, error, jsonOrNull(metadata), Number(runId));
    return Number(runId);
  }

  /** End the active run, or synthesize an ended run for a never-claimed card. */
  function finishRun(taskRow, opts) {
    const ended = endRunRow(taskRow, opts);
    if (ended !== null) return ended;
    if (!opts.synthesize) return null;
    const info = insertRow('task_runs', {
      task_id: taskRow.id,
      profile: opts.profile ?? taskRow.assignee ?? null,
      status: opts.status,
      claimed_from: opts.claimedFrom ?? null,
      run_id: opts.runId ?? taskRow.run_id ?? null,
      claim_lock: null,
      claim_expires: null,
      worker_pid: null,
      worker_started_at: null,
      max_runtime_seconds: taskRow.max_runtime_seconds ?? null,
      last_heartbeat_at: taskRow.last_heartbeat_at ?? null,
      started_at: taskRow.started_at ?? opts.at ?? now(),
      ended_at: opts.at ?? now(),
      outcome: opts.outcome,
      summary: opts.summary ?? null,
      error: opts.error ?? null,
      metadata: jsonOrNull(opts.metadata),
    });
    return Number(info.lastInsertRowid);
  }

  /** Shared failure bookkeeping. Caller must hold the transaction. */
  function applyFailureTx(taskRow, {
    error,
    triggerOutcome,
    outcome,
    failureLimit,
    releaseClaim,
    retryStatus,
    at = now(),
    runId = null,
  }) {
    const { limit, source } = effectiveFailureLimit(taskRow, failureLimit);
    const failures = Number(taskRow.consecutive_failures ?? 0) + 1;
    const message = truncate(error || triggerOutcome, 500);
    const blocked = failures >= limit;
    const finalStatus = blocked ? 'blocked' : retryStatus;
    db.prepare(
      `UPDATE tasks
          SET status = ?, consecutive_failures = ?, last_failure_error = ?,
              claim_lock = NULL, claim_expires = NULL,
              worker_pid = NULL, worker_started_at = NULL,
              current_run_id = NULL, updated_at = ?
        WHERE id = ?`
    ).run(finalStatus, failures, message, at, taskRow.id);
    if (blocked) {
      db.prepare(
        "UPDATE tasks SET block_kind = NULL, block_sticky = 1, blocked_from = ? WHERE id = ?"
      ).run(retryStatus, taskRow.id);
    }
    const payload = {
      failures,
      effective_limit: limit,
      limit_source: source,
      error: message,
      trigger_outcome: triggerOutcome,
      retry_status: retryStatus,
      blocked,
    };
    if (releaseClaim) {
      const endedRunId = finishRun(taskRow, {
        outcome: blocked ? 'gave_up' : outcome,
        status: blocked || outcome === 'spawn_failed' ? 'failed' : outcome,
        error: message,
        metadata: payload,
        at,
        synthesize: false,
      });
      if (blocked) {
        appendEventTx(taskRow.id, 'gave_up', payload, endedRunId, at);
      } else {
        appendEventTx(taskRow.id, outcome, payload, endedRunId, at);
      }
      return { blocked, failures, limit, limitSource: source, retryStatus, runId: endedRunId };
    }
    if (blocked) {
      appendEventTx(taskRow.id, 'gave_up', payload, runId, at);
    }
    return { blocked, failures, limit, limitSource: source, retryStatus, runId };
  }

  function recomputeReadyTx(failureLimit) {
    let promoted = 0;
    const rows = db
      .prepare(
        "SELECT id, status, consecutive_failures, max_retries, block_sticky, blocked_from FROM tasks WHERE status IN ('todo', 'blocked')"
      )
      .all();
    for (const row of rows) {
      if (row.status === 'blocked') {
        if (Number(row.block_sticky ?? 0) === 1) continue;
        const { limit } = effectiveFailureLimit(row, failureLimit);
        if (Number(row.consecutive_failures ?? 0) >= limit) continue;
      }
      if (!parentsSatisfied(row.id)) continue;
      const resume = row.blocked_from === 'review' ? 'review' : 'ready';
      const target = row.status === 'blocked' ? resume : 'ready';
      const changed = db
        .prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ? AND status = ?')
        .run(target, now(), row.id, row.status);
      if (Number(changed.changes) === 1) {
        appendEventTx(row.id, 'promoted', { status: target, from: row.status }, null, now());
        promoted += 1;
      }
    }
    return promoted;
  }

  function wouldCycle(parentId, childId) {
    const seen = new Set();
    const stack = [childId];
    while (stack.length > 0) {
      const node = stack.pop();
      if (node === parentId) return true;
      if (seen.has(node)) continue;
      seen.add(node);
      const rows = db.prepare('SELECT child_id FROM task_links WHERE parent_id = ?').all(node);
      for (const row of rows) stack.push(row.child_id);
    }
    return false;
  }

  function cleanupScratchWorkspace(taskId, at) {
    const row = rawTaskRow(taskId);
    if (!row || row.workspace_kind !== 'scratch') return false;
    const target = path.join(workspaceRoot, taskId);
    const resolvedRoot = path.resolve(workspaceRoot);
    const resolvedTarget = path.resolve(target);
    if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`)) {
      appendEventTx(taskId, 'workspace_cleanup_failed', {
        reason: 'outside_scratch_root',
        path: resolvedTarget,
      }, null, at);
      return false;
    }
    try {
      fs.rmSync(resolvedTarget, { recursive: true, force: true });
      appendEventTx(taskId, 'workspace_cleaned', { path: resolvedTarget }, null, at);
      return true;
    } catch (error) {
      appendEventTx(taskId, 'workspace_cleanup_failed', {
        reason: 'remove_failed',
        path: resolvedTarget,
        error: truncate(error?.message || String(error), 300),
      }, null, at);
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // Task creation / reads
  // -------------------------------------------------------------------------

  function createTask(input = {}) {
    const title = requireNonEmptyString(input.title, 'title');
    const body = optionalString(input.body, 'body');
    const assignee = optionalString(input.assignee, 'assignee');
    const createdBy = optionalString(input.created_by ?? input.createdBy, 'created_by');
    const priority = optionalInteger(input.priority, 'priority') ?? 0;
    const idempotencyKey = optionalString(
      input.idempotency_key ?? input.idempotencyKey,
      'idempotency_key'
    );
    const maxRetries = optionalInteger(input.max_retries ?? input.maxRetries, 'max_retries', { min: 0 });
    const maxRuntimeSeconds = optionalInteger(
      input.max_runtime_seconds ?? input.maxRuntimeSeconds,
      'max_runtime_seconds',
      { min: 1 }
    );
    const goalMode = Boolean(input.goal_mode ?? input.goalMode);
    const goalMaxTurns = optionalInteger(
      input.goal_max_turns ?? input.goalMaxTurns,
      'goal_max_turns',
      { min: 1 }
    );

    // Goal cards are user-owned contracts: the acceptance array is required,
    // stored as JSON verbatim (deep-copied) and never mutated by agents. The
    // executing Profile must be explicit so identity checks stay meaningful.
    let goalAcceptance = null;
    let goalAcceptanceValues = null;
    if (goalMode) {
      const supplied =
        input.goal_acceptance ??
        input.goalAcceptance ??
        input.successCriteria ??
        input.success_criteria;
      if (!Array.isArray(supplied) || supplied.length === 0) {
        throw new KanbanError(
          'goal cards require a non-empty goal_acceptance array',
          'invalid_goal_acceptance',
          { field: 'goal_acceptance' }
        );
      }
      try {
        goalAcceptance = JSON.stringify(supplied);
      } catch {
        throw new KanbanError(
          'goal_acceptance must be JSON-serializable',
          'invalid_goal_acceptance',
          { field: 'goal_acceptance' }
        );
      }
      goalAcceptanceValues = JSON.parse(goalAcceptance);
      if (!assignee) {
        throw new KanbanError(
          'goal cards require an explicit assignee (executing Profile)',
          'invalid_input',
          { field: 'assignee' }
        );
      }
    }

    const workspaceKind = input.workspace_kind ?? input.workspaceKind ?? 'scratch';
    if (!VALID_WORKSPACE_KINDS.includes(workspaceKind)) {
      throw new KanbanError(
        `workspace_kind must be one of ${VALID_WORKSPACE_KINDS.join(', ')}`,
        'invalid_workspace_kind',
        { workspaceKind }
      );
    }

    const suppliedRepoRoot =
      input.workspace_repo_root ?? input.workspaceRepoRoot ?? null;
    const suppliedBaseRef =
      input.workspace_base_ref ?? input.workspaceBaseRef ?? null;
    if (workspaceKind !== 'worktree') {
      // These fields name the source repository of a managed worktree. They
      // must never silently apply to a scratch or shared-dir card.
      if (suppliedRepoRoot !== null) {
        throw new KanbanError(
          'workspace_repo_root is only valid for worktree workspaces',
          'invalid_workspace_repo_root',
          { field: 'workspace_repo_root' }
        );
      }
      if (suppliedBaseRef !== null) {
        throw new KanbanError(
          'workspace_base_ref is only valid for worktree workspaces',
          'invalid_workspace_base_ref',
          { field: 'workspace_base_ref' }
        );
      }
    }

    let workspacePath = null;
    let workspaceRepoRoot = null;
    let workspaceBaseRef = null;
    if (workspaceKind === 'scratch') {
      if (input.workspace_path || input.workspacePath) {
        throw new KanbanError(
          'scratch workspaces are allocated by the store; workspace_path is not allowed',
          'invalid_workspace_path'
        );
      }
    } else if (workspaceKind === 'dir') {
      const supplied = input.workspace_path ?? input.workspacePath;
      if (typeof supplied !== 'string' || !supplied.trim()) {
        throw new KanbanError('dir workspaces require workspace_path', 'invalid_workspace_path');
      }
      if (!path.isAbsolute(supplied)) {
        throw new KanbanError('dir workspace_path must be absolute', 'invalid_workspace_path', {
          workspacePath: supplied,
        });
      }
      workspacePath = path.resolve(supplied);
    } else {
      const supplied = input.workspace_path ?? input.workspacePath;
      if (supplied !== undefined && supplied !== null) {
        if (typeof supplied !== 'string' || !path.isAbsolute(supplied)) {
          throw new KanbanError(
            'worktree workspace_path must be absolute when supplied',
            'invalid_workspace_path'
          );
        }
        workspacePath = path.resolve(supplied);
      }
      if (suppliedRepoRoot !== null) {
        workspaceRepoRoot = validateWorkspaceRepoRoot(
          suppliedRepoRoot,
          'workspace_repo_root'
        );
      }
      if (suppliedBaseRef !== null) {
        workspaceBaseRef = validateWorkspaceBaseRef(
          suppliedBaseRef,
          'workspace_base_ref'
        );
      }
    }

    let branch = optionalString(input.branch, 'branch');
    if (branch && workspaceKind !== 'worktree') {
      throw new KanbanError('branch is only valid for worktree workspaces', 'invalid_branch');
    }

    const parents = [...new Set((input.parents || []).filter(Boolean))];
    for (const parentId of parents) {
      if (typeof parentId !== 'string') {
        throw new KanbanError('parents must be task ids', 'invalid_input');
      }
    }

    let requestedStatus = input.status ?? null;
    if (requestedStatus !== null) {
      if (!INITIAL_STATUSES.includes(requestedStatus)) {
        throw new KanbanError(
          `initial status must be one of ${INITIAL_STATUSES.join(', ')}`,
          'invalid_status',
          { status: requestedStatus }
        );
      }
    } else if (input.triage) {
      requestedStatus = 'triage';
    }

    const at = now();

    return tx(() => {
      if (idempotencyKey) {
        const existing = db
          .prepare(
            `SELECT id FROM tasks
              WHERE idempotency_key = ? AND status != 'archived'
              ORDER BY created_at DESC, rowid DESC LIMIT 1`
          )
          .get(idempotencyKey);
        if (existing) return getTask(existing.id);
      }

      const missing = parents.filter((parentId) => !rawTaskRow(parentId));
      if (missing.length > 0) {
        throw new KanbanError(`unknown parent task(s): ${missing.join(', ')}`, 'unknown_task', {
          taskIds: missing,
        });
      }

      const openParents = parents.filter((parentId) => {
        const row = rawTaskRow(parentId);
        return row && !TERMINAL_PARENT_STATUSES.includes(row.status);
      });
      let status;
      if (requestedStatus !== null) {
        status = requestedStatus;
        if (status === 'ready' && openParents.length > 0) status = 'todo';
      } else {
        status = openParents.length > 0 ? 'todo' : 'ready';
      }
      const taskId = newTaskId();
      if (workspaceKind === 'worktree' && !branch) branch = `wt/${taskId}`;

      insertRow('tasks', {
        id: taskId,
        title,
        body,
        assignee,
        status,
        priority,
        created_by: createdBy,
        created_at: at,
        updated_at: at,
        workspace_kind: workspaceKind,
        workspace_path: workspacePath,
        workspace_repo_root: workspaceRepoRoot,
        workspace_base_ref: workspaceBaseRef,
        branch,
        goal_mode: goalMode ? 1 : 0,
        goal_max_turns: goalMaxTurns,
        goal_acceptance: goalAcceptance,
        goal_generation: 0,
        consecutive_failures: 0,
        max_retries: maxRetries,
        max_runtime_seconds: maxRuntimeSeconds,
        idempotency_key: idempotencyKey,
        block_recurrences: 0,
        block_sticky: status === 'blocked' ? 1 : 0,
        blocked_from: status === 'blocked' ? 'todo' : null,
        execution_scope: jsonOrNull(input.execution_scope),
      });

      for (const parentId of parents) {
        insertRow('task_links', { parent_id: parentId, child_id: taskId, created_at: at });
      }

      appendEventTx(
        taskId,
        'created',
        {
          assignee,
          status,
          parents,
          workspace_kind: workspaceKind,
          workspace_path: workspacePath,
          workspace_repo_root: workspaceRepoRoot,
          workspace_base_ref: workspaceBaseRef,
          branch,
          goal_mode: goalMode || undefined,
          goal_max_turns: goalMaxTurns,
          goal_acceptance: goalAcceptanceValues ?? undefined,
        },
        null,
        at
      );
      if (status === 'todo' && openParents.length > 0) {
        appendEventTx(
          taskId,
          'dependency_wait',
          { reason: 'parent_not_done', parent: openParents[0] },
          null,
          at
        );
      }
      if (status === 'blocked') {
        appendEventTx(
          taskId,
          'blocked',
          { reason: 'initial_status', status: 'blocked', actor: createdBy || 'user' },
          null,
          at
        );
      }
      return getTask(taskId);
    });
  }

  function listTasks(filter = {}) {
    if (filter === null || typeof filter !== 'object') filter = {};
    const where = [];
    const params = [];
    const status = filter.status;
    if (Array.isArray(status)) {
      if (status.length === 0) return [];
      where.push(`status IN (${status.map(() => '?').join(', ')})`);
      params.push(...status.map((value) => assertStatus(value)));
    } else if (typeof status === 'string') {
      where.push('status = ?');
      params.push(assertStatus(status));
    } else if (!filter.includeArchived) {
      where.push("status != 'archived'");
    }
    if (filter.assignee !== undefined && filter.assignee !== null) {
      where.push('assignee = ?');
      params.push(filter.assignee);
    }
    if (filter.workspaceKind) {
      where.push('workspace_kind = ?');
      params.push(filter.workspaceKind);
    }
    if (filter.parentId) {
      where.push('id IN (SELECT child_id FROM task_links WHERE parent_id = ?)');
      params.push(filter.parentId);
    }
    let sql = `SELECT * FROM tasks${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`;
    sql += ' ORDER BY priority DESC, created_at ASC, rowid ASC';
    if (filter.limit !== undefined && filter.limit !== null) {
      sql += ' LIMIT ?';
      params.push(positiveIntegerOption(filter.limit, 'limit'));
    }
    const rows = db.prepare(sql).all(...params);
    const withLinks = filter.withLinks !== false;
    return rows.map((row) =>
      withLinks ? decorateTask(row) : decorateGoalFields({ ...row })
    );
  }

  function listLinks(filter = {}) {
    const where = [];
    const params = [];
    if (filter.parentId) {
      where.push('parent_id = ?');
      params.push(filter.parentId);
    }
    if (filter.childId) {
      where.push('child_id = ?');
      params.push(filter.childId);
    }
    const sql = `SELECT * FROM task_links${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY parent_id, child_id`;
    return db.prepare(sql).all(...params).map((row) => ({ ...row }));
  }

  function listReady({ limit = null, assignee = null } = {}) {
    const params = [];
    let sql = `
      SELECT t.* FROM tasks t
       WHERE t.status = 'ready'
         AND t.claim_lock IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM task_links l
             JOIN tasks p ON p.id = l.parent_id
            WHERE l.child_id = t.id
              AND p.status NOT IN ('done', 'archived')
         )`;
    if (assignee !== null && assignee !== undefined) {
      sql += ' AND t.assignee = ?';
      params.push(assignee);
    }
    sql += ' ORDER BY t.priority DESC, t.created_at ASC, t.rowid ASC';
    if (limit !== null && limit !== undefined) {
      sql += ' LIMIT ?';
      params.push(positiveIntegerOption(limit, 'limit'));
    }
    return db.prepare(sql).all(...params).map(decorateTask);
  }

  function listReview({ limit = null, assignee = null } = {}) {
    const params = [];
    let sql = `
      SELECT t.* FROM tasks t
       WHERE t.status = 'review'
         AND t.claim_lock IS NULL
         -- Goal cards enter review only for Run manual acceptance; the Run
         -- review endpoint closes them. The ordinary review lane must not
         -- claim, respawn or complete a goal card.
         AND t.goal_mode = 0
         AND NOT EXISTS (
           SELECT 1 FROM task_links l
             JOIN tasks p ON p.id = l.parent_id
            WHERE l.child_id = t.id
              AND p.status NOT IN ('done', 'archived')
         )`;
    if (assignee !== null && assignee !== undefined) {
      sql += ' AND t.assignee = ?';
      params.push(assignee);
    }
    sql += ' ORDER BY t.priority DESC, t.created_at ASC, t.rowid ASC';
    if (limit !== null && limit !== undefined) {
      sql += ' LIMIT ?';
      params.push(positiveIntegerOption(limit, 'limit'));
    }
    return db.prepare(sql).all(...params).map(decorateTask);
  }

  function listRuns(taskId, { limit = null } = {}) {
    const params = [taskId];
    let sql = 'SELECT * FROM task_runs WHERE task_id = ? ORDER BY id ASC';
    if (limit !== null && limit !== undefined) {
      sql += ' LIMIT ?';
      params.push(positiveIntegerOption(limit, 'limit'));
    }
    return db.prepare(sql).all(...params).map(runRowToObject);
  }

  // -------------------------------------------------------------------------
  // Links
  // -------------------------------------------------------------------------

  function link(parentId, childId) {
    if (parentId === childId) {
      throw new KanbanError('a task cannot depend on itself', 'self_link');
    }
    const at = now();
    return tx(() => {
      requireTaskRow(parentId);
      const child = requireTaskRow(childId);
      if (child.status === 'running' || child.claim_lock) {
        throw new KanbanError(
          `cannot link ${parentId} -> ${childId}: child is already running or claimed`,
          'child_running',
          { parentId, childId }
        );
      }
      if (wouldCycle(parentId, childId)) {
        throw new KanbanError(
          `linking ${parentId} -> ${childId} would create a cycle`,
          'cycle',
          { parentId, childId }
        );
      }
      const inserted = db
        .prepare(
          'INSERT OR IGNORE INTO task_links (parent_id, child_id, created_at) VALUES (?, ?, ?)'
        )
        .run(parentId, childId, at);
      const linked = Number(inserted.changes) === 1;
      let gated = false;
      const parent = requireTaskRow(parentId);
      if (!TERMINAL_PARENT_STATUSES.includes(parent.status)) {
        const demoted = db
          .prepare("UPDATE tasks SET status = 'todo', updated_at = ? WHERE id = ? AND status = 'ready'")
          .run(at, childId);
        gated = Number(demoted.changes) === 1;
        if (gated) {
          appendEventTx(
            childId,
            'dependency_wait',
            { reason: 'parent_not_done', demoted: true, parent: parentId },
            null,
            at
          );
        }
      }
      if (linked) {
        appendEventTx(childId, 'linked', { parent: parentId, child: childId }, null, at);
      }
      return { linked, gated, child: getTask(childId) };
    });
  }

  function unlink(parentId, childId) {
    const at = now();
    return tx(() => {
      const removed = db
        .prepare('DELETE FROM task_links WHERE parent_id = ? AND child_id = ?')
        .run(parentId, childId);
      const changed = Number(removed.changes) === 1;
      if (changed) {
        appendEventTx(childId, 'unlinked', { parent: parentId, child: childId }, null, at);
        recomputeReadyTx(DEFAULT_FAILURE_LIMIT);
      }
      return changed;
    });
  }

  // -------------------------------------------------------------------------
  // Comments / events
  // -------------------------------------------------------------------------

  function comment(taskId, input = {}) {
    const author = requireNonEmptyString(input.author ?? 'user', 'author');
    const body = requireNonEmptyString(input.body, 'body');
    const at = now();
    return tx(() => {
      requireTaskRow(taskId);
      const info = insertRow('task_comments', {
        task_id: taskId,
        author,
        body,
        created_at: at,
      });
      appendEventTx(taskId, 'commented', { author, len: body.length }, null, at);
      return {
        id: Number(info.lastInsertRowid),
        task_id: taskId,
        author,
        body,
        created_at: at,
      };
    });
  }

  function listComments(taskId, { afterId = 0, limit = 500 } = {}) {
    const after = optionalInteger(afterId, 'afterId', { min: 0 }) ?? 0;
    const max = positiveIntegerOption(limit, 'limit');
    return db
      .prepare(
        `SELECT * FROM task_comments
          WHERE task_id = ? AND id > ?
          ORDER BY id ASC LIMIT ?`
      )
      .all(taskId, after, max)
      .map((row) => ({
        id: Number(row.id),
        task_id: row.task_id,
        author: row.author,
        body: row.body,
        created_at: Number(row.created_at),
      }));
  }

  function events(taskId = null, options = {}) {
    let filterTask = taskId;
    let opts = options;
    if (filterTask !== null && typeof filterTask === 'object') {
      opts = filterTask;
      filterTask = null;
    }
    const after = optionalInteger(opts.afterId, 'afterId', { min: 0 }) ?? 0;
    const limit = positiveIntegerOption(opts.limit ?? 1000, 'limit');
    const rows = filterTask
      ? db
          .prepare('SELECT * FROM task_events WHERE task_id = ? AND id > ? ORDER BY id ASC LIMIT ?')
          .all(filterTask, after, limit)
      : db
          .prepare('SELECT * FROM task_events WHERE id > ? ORDER BY id ASC LIMIT ?')
          .all(after, limit);
    return rows.map(eventRowToObject);
  }

  /** Explicit append for dispatcher/notifier events. Append-only by contract. */
  function appendEvent(taskId, kind, payload = null, runId = null) {
    const type = requireNonEmptyString(kind, 'kind');
    return tx(() => {
      requireTaskRow(taskId);
      const id = appendEventTx(taskId, type, payload, runId, now());
      return eventRowToObject(
        db.prepare('SELECT * FROM task_events WHERE id = ?').get(id)
      );
    });
  }

  // -------------------------------------------------------------------------
  // Claim / heartbeat
  // -------------------------------------------------------------------------

  function openRunTx(task, sourceStatus, owner, expires, at) {
    const info = insertRow('task_runs', {
      task_id: task.id,
      profile: task.assignee ?? null,
      status: 'running',
      claimed_from: sourceStatus,
      run_id: null,
      claim_lock: owner,
      claim_expires: expires,
      worker_pid: null,
      worker_started_at: null,
      max_runtime_seconds: task.max_runtime_seconds ?? null,
      last_heartbeat_at: at,
      started_at: at,
    });
    const runId = Number(info.lastInsertRowid);
    db.prepare('UPDATE tasks SET current_run_id = ? WHERE id = ?').run(runId, task.id);
    return runId;
  }

  function claim(taskId, { ttlMs = DEFAULT_CLAIM_TTL_MS, owner = null, expectAssignee = null } = {}) {
    const ttl = positiveIntegerOption(ttlMs, 'ttlMs');
    const claimOwner = typeof owner === 'string' && owner.trim() ? owner.trim() : makeOwnerToken('claim');
    const at = now();
    const expires = at + ttl;
    return tx(() => {
      const task = rawTaskRow(taskId);
      if (!task) return null;
      if (!parentsSatisfied(taskId)) {
        if (task.status === 'ready') {
          db.prepare("UPDATE tasks SET status = 'todo', updated_at = ? WHERE id = ? AND status = 'ready'").run(
            at,
            taskId
          );
        }
        appendEventTx(taskId, 'claim_rejected', { reason: 'parents_not_done' }, null, at);
        return null;
      }
      let sql = `
        UPDATE tasks
           SET status = 'running',
               claim_lock = ?,
               claim_expires = ?,
               started_at = COALESCE(started_at, ?),
               last_heartbeat_at = ?,
               updated_at = ?,
               worker_pid = NULL,
               worker_started_at = NULL,
               run_id = NULL,
               current_run_id = NULL
         WHERE id = ?
           AND status = 'ready'
           AND claim_lock IS NULL`;
      const params = [claimOwner, expires, at, at, at, taskId];
      if (expectAssignee !== null && expectAssignee !== undefined) {
        sql += ' AND assignee = ?';
        params.push(expectAssignee);
      }
      const changed = db.prepare(sql).run(...params);
      if (Number(changed.changes) !== 1) {
        appendEventTx(taskId, 'claim_rejected', { reason: 'already_claimed_or_not_ready' }, null, at);
        return null;
      }
      const claimedRow = rawTaskRow(taskId);
      const runId = openRunTx(claimedRow, 'ready', claimOwner, expires, at);
      appendEventTx(
        taskId,
        'claimed',
        { lock: claimOwner, expires, run_id: runId, source_status: 'ready', ttl_ms: ttl },
        runId,
        at
      );
      // Surfaced to the spawner so it can tell an implementation run from a
      // review run without an extra query.
      return { ...getTask(taskId), claimed_from: 'ready' };
    });
  }

  function claimReview(taskId, { ttlMs = DEFAULT_CLAIM_TTL_MS, owner = null, expectAssignee = null } = {}) {
    const ttl = positiveIntegerOption(ttlMs, 'ttlMs');
    const claimOwner = typeof owner === 'string' && owner.trim() ? owner.trim() : makeOwnerToken('review');
    const at = now();
    const expires = at + ttl;
    return tx(() => {
      const task = rawTaskRow(taskId);
      if (!task) return null;
      if (!parentsSatisfied(taskId)) {
        const demoted = db
          .prepare(
            "UPDATE tasks SET status = 'todo', updated_at = ? WHERE id = ? AND status = 'review' AND claim_lock IS NULL"
          )
          .run(at, taskId);
        appendEventTx(
          taskId,
          'dependency_wait',
          {
            reason: 'parent_reopened',
            source_status: 'review',
            demoted: Number(demoted.changes) === 1,
          },
          null,
          at
        );
        return null;
      }
      let sql = `
        UPDATE tasks
           SET status = 'running',
               claim_lock = ?,
               claim_expires = ?,
               started_at = COALESCE(started_at, ?),
               last_heartbeat_at = ?,
               updated_at = ?,
               worker_pid = NULL,
               worker_started_at = NULL,
               run_id = NULL,
               current_run_id = NULL
         WHERE id = ?
           AND status = 'review'
           AND claim_lock IS NULL`;
      const params = [claimOwner, expires, at, at, at, taskId];
      if (expectAssignee !== null && expectAssignee !== undefined) {
        sql += ' AND assignee = ?';
        params.push(expectAssignee);
      }
      const changed = db.prepare(sql).run(...params);
      if (Number(changed.changes) !== 1) {
        appendEventTx(taskId, 'claim_rejected', { reason: 'not_reviewable_or_claimed' }, null, at);
        return null;
      }
      const claimedRow = rawTaskRow(taskId);
      const runId = openRunTx(claimedRow, 'review', claimOwner, expires, at);
      appendEventTx(
        taskId,
        'claimed',
        {
          lock: claimOwner,
          expires,
          run_id: runId,
          source_status: 'review',
          ttl_ms: ttl,
        },
        runId,
        at
      );
      return { ...getTask(taskId), claimed_from: 'review' };
    });
  }

  function heartbeat(taskId, { ttlMs = DEFAULT_CLAIM_TTL_MS, owner = null } = {}) {
    const ttl = positiveIntegerOption(ttlMs, 'ttlMs');
    const at = now();
    const expires = at + ttl;
    return tx(() => {
      const task = rawTaskRow(taskId);
      if (!task || task.status !== 'running') return false;
      const claimOwner = owner ?? task.claim_lock;
      if (!claimOwner || task.claim_lock !== claimOwner) return false;
      const changed = db
        .prepare(
          `UPDATE tasks
              SET claim_expires = ?, last_heartbeat_at = ?, updated_at = ?
            WHERE id = ? AND status = 'running' AND claim_lock = ?`
        )
        .run(expires, at, at, taskId, claimOwner);
      if (Number(changed.changes) !== 1) return false;
      if (task.current_run_id !== null && task.current_run_id !== undefined) {
        db.prepare(
          `UPDATE task_runs
              SET claim_expires = ?, last_heartbeat_at = ?
            WHERE id = ? AND status = 'running'`
        ).run(expires, at, Number(task.current_run_id));
      }
      return true;
    });
  }

  // -------------------------------------------------------------------------
  // Spawn recording / failure
  // -------------------------------------------------------------------------

  function recordSpawn(taskId, {
    owner = null,
    pid = null,
    workerStartedAt = null,
    startedAt = null,
    fingerprint = null,
    runId = null,
    workspacePath = null,
  } = {}) {
    const at = now();
    const workerPid = optionalInteger(pid, 'pid', { min: 1 });
    return tx(() => {
      const task = rawTaskRow(taskId);
      if (!task || task.status !== 'running') return null;
      if (owner !== null && owner !== undefined && task.claim_lock !== owner) return null;
      const fingerprintValue = workerStartedAt ?? startedAt ?? fingerprint;
      const fingerprint =
        fingerprintValue === undefined || fingerprintValue === null
          ? null
          : String(fingerprintValue);
      const externalRunId = runId === undefined || runId === null ? null : String(runId);
      db.prepare(
        `UPDATE tasks
            SET worker_pid = ?, worker_started_at = ?, run_id = COALESCE(?, run_id),
                workspace_path = COALESCE(?, workspace_path),
                last_heartbeat_at = ?, updated_at = ?
          WHERE id = ? AND status = 'running'`
      ).run(workerPid, fingerprint, externalRunId, workspacePath, at, at, taskId);
      if (task.current_run_id !== null && task.current_run_id !== undefined) {
        db.prepare(
          `UPDATE task_runs
              SET run_id = COALESCE(?, run_id),
                  worker_pid = ?, worker_started_at = ?, last_heartbeat_at = ?
            WHERE id = ? AND status = 'running'`
        ).run(externalRunId, workerPid, fingerprint, at, Number(task.current_run_id));
      }
      appendEventTx(
        taskId,
        'spawned',
        {
          pid: workerPid,
          run_id: externalRunId,
          workspace_path: workspacePath,
          fingerprint: fingerprint ? true : false,
        },
        task.current_run_id ?? null,
        at
      );
      return getTask(taskId);
    });
  }

  function setRunId(taskId, runId, { owner = null } = {}) {
    const at = now();
    const externalRunId = runId === undefined || runId === null ? null : String(runId);
    return tx(() => {
      const task = rawTaskRow(taskId);
      if (!task || task.status !== 'running') return null;
      if (owner !== null && owner !== undefined && task.claim_lock !== owner) return null;
      db.prepare('UPDATE tasks SET run_id = ?, updated_at = ? WHERE id = ?').run(
        externalRunId,
        at,
        taskId
      );
      if (task.current_run_id !== null && task.current_run_id !== undefined) {
        db.prepare('UPDATE task_runs SET run_id = ? WHERE id = ?').run(
          externalRunId,
          Number(task.current_run_id)
        );
      }
      return getTask(taskId);
    });
  }

  function recordSpawnFailure(taskId, {
    owner = null,
    error = 'spawn failed',
    failureLimit = DEFAULT_FAILURE_LIMIT,
    outcome = 'spawn_failed',
  } = {}) {
    const at = now();
    return tx(() => {
      const task = rawTaskRow(taskId);
      if (!task || task.status !== 'running') return null;
      if (owner !== null && owner !== undefined && task.claim_lock !== owner) return null;
      const retryStatus = retryStatusForTask(taskId, task.current_run_id);
      const result = applyFailureTx(task, {
        error,
        triggerOutcome: outcome,
        outcome,
        failureLimit,
        releaseClaim: true,
        retryStatus,
        at,
      });
      return { ...result, task: getTask(taskId) };
    });
  }

  // -------------------------------------------------------------------------
  // Completion / block / review
  // -------------------------------------------------------------------------

  function complete(taskId, {
    summary = null,
    result = null,
    owner = null,
    force = false,
    runId = null,
  } = {}) {
    const at = now();
    const completed = tx(() => {
      const task = rawTaskRow(taskId);
      if (!task) return { ok: false, reason: 'unknown_task' };
      if (task.goal_mode) {
        throw new KanbanError(
          'goal cards can only be completed by the Run evaluation',
          'goal_requires_evaluation',
          { taskId }
        );
      }
      if (!parentsSatisfied(taskId)) {
        appendEventTx(
          taskId,
          'completion_rejected',
          { reason: 'parents_not_done', parents: unsatisfiedParents(taskId) },
          null,
          at
        );
        return { ok: false, reason: 'parents_not_done' };
      }
      if (!['running', 'ready', 'blocked', 'review'].includes(task.status)) {
        return { ok: false, reason: 'invalid_status' };
      }
      if (
        task.status === 'running' &&
        task.claim_lock &&
        !force &&
        owner !== null &&
        owner !== undefined &&
        owner !== task.claim_lock
      ) {
        appendEventTx(taskId, 'completion_rejected', { reason: 'owner_mismatch' }, null, at);
        return { ok: false, reason: 'owner_mismatch' };
      }
      const resultText = result ?? task.result ?? null;
      const handoffSummary = summary ?? resultText;
      const priorStatus = task.status;
      const runEnded = finishRun(task, {
        outcome: 'completed',
        status: 'done',
        summary: handoffSummary,
        metadata: { source_status: priorStatus },
        runId,
        synthesize:
          Boolean(handoffSummary || resultText || priorStatus === 'review'),
        at,
      });
      db.prepare(
        `UPDATE tasks
            SET status = 'done', result = ?, completed_at = ?, updated_at = ?,
                claim_lock = NULL, claim_expires = NULL,
                worker_pid = NULL, worker_started_at = NULL,
                current_run_id = NULL, block_kind = NULL,
                block_recurrences = 0, block_sticky = 0, blocked_from = NULL,
                consecutive_failures = 0, last_failure_error = NULL
          WHERE id = ?`
      ).run(resultText, at, at, taskId);
      appendEventTx(
        taskId,
        'completed',
        {
          result: truncate(resultText, 1000),
          summary: truncate(handoffSummary, 1000),
          source_status: priorStatus,
          run_id: runEnded,
        },
        runEnded,
        at
      );
      recomputeReadyTx(DEFAULT_FAILURE_LIMIT);
      return { ok: true, taskId, runId: runEnded };
    });

    if (completed.ok) {
      cleanupScratchWorkspace(taskId, at);
    }
    return completed.ok ? getTask(taskId) : null;
  }

  function block(taskId, { reason = null, kind = null, owner = null, force = false } = {}) {
    if (kind !== null && kind !== undefined && !VALID_BLOCK_KINDS.includes(kind)) {
      throw new KanbanError(
        `block kind must be one of ${VALID_BLOCK_KINDS.join(', ')}`,
        'invalid_block_kind',
        { kind }
      );
    }
    const at = now();
    return tx(() => {
      const task = rawTaskRow(taskId);
      if (!task) return null;
      if (!['running', 'ready'].includes(task.status)) return null;
      if (
        task.status === 'running' &&
        task.claim_lock &&
        !force &&
        owner !== null &&
        owner !== undefined &&
        owner !== task.claim_lock
      ) {
        return null;
      }
      const requestedKind = kind ?? null;
      let routedKind = requestedKind;
      let rekindReason = null;
      if (kind === 'dependency' && parentsSatisfied(taskId)) {
        routedKind = 'needs_input';
        rekindReason = 'no_open_parent';
      }
      const sourceStatus = task.status === 'running' ? retryStatusForTask(taskId, task.current_run_id) : 'ready';
      const previousKind = task.block_kind ?? null;
      const recurrences = previousKind === routedKind
        ? Number(task.block_recurrences ?? 0) + 1
        : 1;

      let newStatus;
      let eventKind;
      let sticky;
      if (routedKind === 'dependency') {
        newStatus = 'todo';
        eventKind = 'dependency_wait';
        sticky = 0;
      } else if (recurrences >= BLOCK_RECURRENCE_LIMIT) {
        newStatus = 'triage';
        eventKind = 'block_loop_detected';
        sticky = 1;
      } else {
        newStatus = 'blocked';
        eventKind = 'blocked';
        sticky = 1;
      }

      const runId = finishRun(task, {
        outcome: 'blocked',
        status: 'blocked',
        summary: reason,
        synthesize: Boolean(reason),
        at,
      });
      db.prepare(
        `UPDATE tasks
            SET status = ?, updated_at = ?,
                claim_lock = NULL, claim_expires = NULL,
                worker_pid = NULL, worker_started_at = NULL,
                current_run_id = NULL,
                consecutive_failures = consecutive_failures,
                block_kind = ?, block_recurrences = ?, block_sticky = ?,
                blocked_from = ?
          WHERE id = ?`
      ).run(newStatus, at, routedKind, recurrences, sticky, sourceStatus, taskId);
      appendEventTx(
        taskId,
        eventKind,
        {
          reason,
          kind: routedKind,
          requested_kind: rekindReason ? requestedKind : undefined,
          rekind_reason: rekindReason || undefined,
          recurrences,
          source_status: sourceStatus,
          ...(recurrences >= BLOCK_RECURRENCE_LIMIT ? { limit: BLOCK_RECURRENCE_LIMIT } : {}),
        },
        runId,
        at
      );
      return getTask(taskId);
    });
  }

  function setExecutionScope(taskId, scope) {
    if (!scope || typeof scope !== 'object' || !['ask', 'smart', 'full'].includes(scope.permissionMode) ||
        typeof scope.profileId !== 'string' || !scope.boundary || typeof scope.boundary !== 'object') {
      throw new KanbanError('invalid task execution scope', 'invalid_input');
    }
    return tx(() => {
      const task = requireTaskRow(taskId);
      if (task.status === 'running' || task.claim_lock) throw new KanbanError('task is running or claimed', 'child_running');
      if (scope.profileId !== (task.assignee || scope.profileId)) throw new KanbanError('task assignee changed', 'goal_profile_mismatch');
      db.prepare('UPDATE tasks SET execution_scope = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(scope), now(), taskId);
      appendEventTx(taskId, 'execution_authorized', { profileId: scope.profileId, permissionMode: scope.permissionMode });
      return getTask(taskId);
    });
  }

  function unblock(taskId) {
    const at = now();
    return tx(() => {
      const task = rawTaskRow(taskId);
      if (!task || task.status !== 'blocked') return null;
      const resume = task.blocked_from === 'review' ? 'review' : 'ready';
      const landing = parentsSatisfied(taskId) ? resume : 'todo';
      db.prepare(
        `UPDATE tasks
            SET status = ?, updated_at = ?,
                blocked_from = NULL, block_sticky = 0,
                consecutive_failures = 0, last_failure_error = NULL,
                claim_lock = NULL, claim_expires = NULL,
                worker_pid = NULL, worker_started_at = NULL,
                current_run_id = NULL
          WHERE id = ? AND status = 'blocked'`
      ).run(landing, at, taskId);
      appendEventTx(
        taskId,
        'unblocked',
        { status: landing, resume_status: resume },
        null,
        at
      );
      return getTask(taskId);
    });
  }

  function requestReview(taskId, {
    summary = null,
    metadata = null,
    reviewer = null,
    owner = null,
    force = false,
  } = {}) {
    const at = now();
    return tx(() => {
      const task = rawTaskRow(taskId);
      if (!task) return null;
      if (task.goal_mode) {
        throw new KanbanError(
          'goal cards can only be moved to review by the Run coordinator',
          'goal_requires_evaluation',
          { taskId }
        );
      }
      if (!['running', 'ready'].includes(task.status)) return null;
      if (!parentsSatisfied(taskId)) {
        appendEventTx(
          taskId,
          'review_rejected',
          { reason: 'parents_not_done', parents: unsatisfiedParents(taskId) },
          null,
          at
        );
        return null;
      }
      if (
        task.status === 'running' &&
        task.claim_lock &&
        !force &&
        owner !== null &&
        owner !== undefined &&
        owner !== task.claim_lock
      ) {
        return null;
      }
      const normalizedReviewer = optionalString(reviewer, 'reviewer');
      let implementer = null;
      if (task.current_run_id !== null && task.current_run_id !== undefined) {
        const runRow = db.prepare('SELECT profile FROM task_runs WHERE id = ?').get(
          Number(task.current_run_id)
        );
        implementer = runRow?.profile ?? null;
      }
      if (!implementer && task.assignee !== normalizedReviewer) {
        implementer = task.assignee ?? null;
      }
      const runId = finishRun(task, {
        outcome: 'review_requested',
        status: 'review',
        summary,
        metadata,
        profile: implementer,
        synthesize: Boolean(summary || metadata),
        at,
      });
      db.prepare(
        `UPDATE tasks
            SET status = 'review', updated_at = ?,
                execution_scope = CASE WHEN ? IS NOT NULL AND ? IS NOT assignee THEN NULL ELSE execution_scope END,
                assignee = COALESCE(?, assignee),
                claim_lock = NULL, claim_expires = NULL,
                worker_pid = NULL, worker_started_at = NULL,
                current_run_id = NULL
          WHERE id = ?`
      ).run(at, normalizedReviewer, normalizedReviewer, normalizedReviewer, taskId);
      appendEventTx(
        taskId,
        'review_requested',
        {
          summary: truncate(summary, 1000),
          implementer,
          reviewer: normalizedReviewer ?? task.assignee ?? null,
        },
        runId,
        at
      );
      return getTask(taskId);
    });
  }

  function requestChanges(taskId, { reason, owner = null } = {}) {
    const text = requireNonEmptyString(reason, 'reason');
    const at = now();
    return tx(() => {
      const task = rawTaskRow(taskId);
      if (!task) return null;
      if (task.goal_mode) {
        throw new KanbanError(
          'goal cards can only be sent back by the Run coordinator',
          'goal_requires_evaluation',
          { taskId }
        );
      }
      if (task.status !== 'running' || task.current_run_id === null) return null;
      if (owner !== null && owner !== undefined && task.claim_lock !== owner) return null;
      const runRow = db
        .prepare('SELECT claimed_from, profile FROM task_runs WHERE id = ? AND task_id = ?')
        .get(Number(task.current_run_id), taskId);
      if (!runRow || runRow.claimed_from !== 'review') return null;
      const requested = db
        .prepare(
          "SELECT payload FROM task_events WHERE task_id = ? AND kind = 'review_requested' ORDER BY id DESC LIMIT 1"
        )
        .get(taskId);
      const payload = parseJsonOrNull(requested?.payload);
      const implementer =
        payload && typeof payload === 'object' && typeof payload.implementer === 'string'
          ? payload.implementer
          : null;
      if (!implementer) return null;
      const landing = parentsSatisfied(taskId) ? 'ready' : 'todo';
      const reviewer = task.assignee ?? runRow.profile ?? null;
      const runId = finishRun(task, {
        outcome: 'changes_requested',
        status: 'changes_requested',
        summary: text,
        metadata: { implementer, reviewer },
        at,
      });
      db.prepare(
        `UPDATE tasks
            SET status = ?, execution_scope = CASE WHEN ? IS NOT assignee THEN NULL ELSE execution_scope END,
                assignee = ?, updated_at = ?,
                claim_lock = NULL, claim_expires = NULL,
                worker_pid = NULL, worker_started_at = NULL,
                current_run_id = NULL
          WHERE id = ? AND status = 'running'`
      ).run(landing, implementer, implementer, at, taskId);
      appendEventTx(
        taskId,
        'changes_requested',
        { reason: truncate(text, 1000), implementer, reviewer, status: landing },
        runId,
        at
      );
      return { task: getTask(taskId), implementer, runId };
    });
  }

  // -------------------------------------------------------------------------
  // Goal Runs: link, state projection, finalization, reopen
  // -------------------------------------------------------------------------

  /**
   * Bind a goal card to its evaluation Run. The binding is sticky: the same
   * run is reused (idempotent), a different run is rejected unless the card
   * was explicitly reopened and the caller allows terminal replacement.
   * This method never changes the card's board status.
   */
  function linkGoalRun(taskId, {
    runId,
    profile,
    workspacePath,
    owner = null,
    state = 'planning',
    replaceTerminal = false,
  } = {}) {
    const goalRunId = requireNonEmptyString(runId, 'runId');
    const goalProfile = requireNonEmptyString(profile, 'profile');
    const goalWorkspace = requireNonEmptyString(workspacePath, 'workspacePath');
    const goalState =
      state === undefined || state === null ? 'planning' : assertGoalState(state);
    const normalizedOwner = optionalString(owner, 'owner');
    const at = now();

    return tx(() => {
      const task = requireGoalTaskRow(taskId);
      if (goalProfile !== task.assignee) {
        throw new KanbanError(
          `goal run profile ${goalProfile} does not match card assignee ${task.assignee ?? 'none'}`,
          'goal_profile_mismatch',
          { taskId, profile: goalProfile, assignee: task.assignee ?? null }
        );
      }
      if (
        normalizedOwner !== null &&
        normalizedOwner !== (task.claim_lock ?? null)
      ) {
        throw new KanbanError(
          'goal card is claimed by a different owner',
          'owner_mismatch',
          { taskId, owner: normalizedOwner, claimLock: task.claim_lock }
        );
      }

      const existingRunId = task.goal_run_id ?? null;

      if (existingRunId !== null && String(existingRunId) === goalRunId) {
        // Idempotent re-link: repair only missing identity fields, never emit
        // another event or bump the generation.
        const fillProfile =
          task.goal_run_profile === null || task.goal_run_profile === undefined;
        const fillWorkspace =
          task.goal_workspace_path === null || task.goal_workspace_path === undefined;
        if (fillProfile || fillWorkspace) {
          db.prepare(
            `UPDATE tasks
                SET goal_run_profile = COALESCE(goal_run_profile, ?),
                    goal_workspace_path = COALESCE(goal_workspace_path, ?),
                    updated_at = ?
              WHERE id = ?`
          ).run(goalProfile, goalWorkspace, at, taskId);
        }
        return {
          task: getTask(taskId),
          linked: false,
          reused: true,
          replaced: false,
          previousRunId: existingRunId,
        };
      }

      if (existingRunId !== null) {
        const mayReplace =
          replaceTerminal === true &&
          (task.status === 'ready' || task.status === 'running') &&
          task.goal_state === 'reopened';
        if (!mayReplace) {
          throw new KanbanError(
            `goal card is already linked to run ${existingRunId}`,
            'goal_run_conflict',
            { taskId, runId: goalRunId, existingRunId }
          );
        }
        const generation = Number(task.goal_generation ?? 0) + 1;
        db.prepare(
          `UPDATE tasks
              SET goal_run_id = ?, goal_run_profile = ?, goal_workspace_path = ?,
                  goal_state = ?, goal_generation = ?, updated_at = ?
            WHERE id = ?`
        ).run(goalRunId, goalProfile, goalWorkspace, goalState, generation, at, taskId);
        appendEventTx(
          taskId,
          'goal_run_replaced',
          {
            previous_run_id: existingRunId,
            run_id: goalRunId,
            profile: goalProfile,
            workspace_path: goalWorkspace,
            generation,
          },
          null,
          at
        );
        return {
          task: getTask(taskId),
          linked: true,
          reused: false,
          replaced: true,
          previousRunId: existingRunId,
        };
      }

      const generation = Number(task.goal_generation ?? 0) + 1;
      db.prepare(
        `UPDATE tasks
            SET goal_run_id = ?, goal_run_profile = ?, goal_workspace_path = ?,
                goal_state = ?, goal_generation = ?, updated_at = ?
          WHERE id = ?`
      ).run(goalRunId, goalProfile, goalWorkspace, goalState, generation, at, taskId);
      appendEventTx(
        taskId,
        'goal_run_linked',
        {
          run_id: goalRunId,
          profile: goalProfile,
          workspace_path: goalWorkspace,
          generation,
        },
        null,
        at
      );
      return {
        task: getTask(taskId),
        linked: true,
        reused: false,
        replaced: false,
        previousRunId: null,
      };
    });
  }

  /**
   * Project a Run state onto the card. Status transitions are coordinator
   * owned (they bypass MANUAL_TRANSITIONS) but may never produce `done`.
   * Heartbeat-only calls refresh the claim lease without emitting events.
   */
  function updateGoalRunState(taskId, patch = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new KanbanError('goal patch must be an object', 'invalid_input', {
        field: 'patch',
      });
    }
    const goalRunId = requireNonEmptyString(patch.runId, 'runId');
    const {
      runStatus = null,
      state = null,
      status = null,
      blockKind = undefined,
      blockSticky = undefined,
      blockedFrom = undefined,
      owner = null,
      claimOwner = null,
      claimTtlMs = DEFAULT_CLAIM_TTL_MS,
      planVersion = undefined,
      verification = undefined,
      error = undefined,
      eventKind = 'goal_state_changed',
      eventPayload = undefined,
    } = patch;

    const targetStatus = status === undefined || status === null ? null : status;
    if (targetStatus !== null) {
      if (targetStatus === 'done') {
        throw new KanbanError(
          'goal cards can only be completed by the Run evaluation',
          'goal_requires_evaluation',
          { taskId }
        );
      }
      if (!GOAL_STATUSES.includes(targetStatus)) {
        throw new KanbanError(
          `goal status must be one of ${GOAL_STATUSES.join(', ')}`,
          'invalid_status',
          { status: targetStatus }
        );
      }
    }
    const goalState = state === undefined || state === null ? null : assertGoalState(state);
    const normalizedOwner = optionalString(owner, 'owner');
    const normalizedClaimOwner = optionalString(claimOwner, 'claimOwner');
    const ttl = positiveIntegerOption(
      claimTtlMs === null || claimTtlMs === undefined ? DEFAULT_CLAIM_TTL_MS : claimTtlMs,
      'claimTtlMs'
    );

    let normalizedBlockKind;
    if (blockKind !== undefined) {
      if (blockKind === null) {
        normalizedBlockKind = null;
      } else {
        if (!VALID_BLOCK_KINDS.includes(blockKind)) {
          throw new KanbanError(
            `block kind must be one of ${VALID_BLOCK_KINDS.join(', ')}`,
            'invalid_block_kind',
            { kind: blockKind }
          );
        }
        normalizedBlockKind = blockKind;
      }
    }
    const normalizedBlockSticky =
      blockSticky === undefined ? undefined : blockSticky ? 1 : 0;
    let normalizedBlockedFrom;
    if (blockedFrom !== undefined) {
      normalizedBlockedFrom =
        blockedFrom === null ? null : requireNonEmptyString(blockedFrom, 'blockedFrom');
    }
    let normalizedPlanVersion;
    if (planVersion !== undefined) {
      normalizedPlanVersion =
        planVersion === null ? null : positiveIntegerOption(planVersion, 'planVersion');
    }
    let verificationJson;
    if (verification !== undefined) {
      if (verification === null) {
        verificationJson = null;
      } else {
        try {
          verificationJson = JSON.stringify(verification);
        } catch {
          throw new KanbanError(
            'verification must be JSON-serializable',
            'invalid_input',
            { field: 'verification' }
          );
        }
      }
    }
    const normalizedError = error === undefined ? undefined : error === null ? null : truncate(error, 500);
    const normalizedEventKind = requireNonEmptyString(eventKind, 'eventKind');
    const at = now();

    return tx(() => {
      const task = requireGoalTaskRow(taskId);
      if (String(task.goal_run_id ?? '') !== goalRunId) {
        throw new KanbanError(
          'goal card is linked to a different evaluation run',
          'goal_run_conflict',
          { taskId, runId: goalRunId, existingRunId: task.goal_run_id ?? null }
        );
      }
      if (
        task.status === 'running' &&
        task.claim_lock &&
        normalizedOwner !== null &&
        normalizedOwner !== task.claim_lock
      ) {
        throw new KanbanError(
          'goal card is claimed by a different owner',
          'owner_mismatch',
          { taskId, owner: normalizedOwner, claimLock: task.claim_lock }
        );
      }

      const statusChanged = targetStatus !== null && targetStatus !== task.status;
      const stateChanged =
        goalState !== null && goalState !== (task.goal_state ?? null);
      const blockKindChanged =
        normalizedBlockKind !== undefined &&
        normalizedBlockKind !== (task.block_kind ?? null);
      const blockStickyChanged =
        normalizedBlockSticky !== undefined &&
        normalizedBlockSticky !== Number(task.block_sticky ?? 0);
      const blockedFromChanged =
        normalizedBlockedFrom !== undefined &&
        normalizedBlockedFrom !== (task.blocked_from ?? null);
      const currentPlanVersion =
        task.goal_plan_version === null || task.goal_plan_version === undefined
          ? null
          : Number(task.goal_plan_version);
      const planVersionChanged =
        normalizedPlanVersion !== undefined &&
        normalizedPlanVersion !== currentPlanVersion;
      const verificationChanged =
        verification !== undefined &&
        !jsonValueEquals(verification, parseJsonOrNull(task.goal_verification));
      const errorChanged =
        normalizedError !== undefined &&
        normalizedError !== (task.last_failure_error ?? null);
      const claimLock =
        normalizedClaimOwner || task.claim_lock || `goal:${goalRunId}`;
      const claimChanged =
        targetStatus === 'running' && claimLock !== (task.claim_lock ?? null);

      const meaningfulChange =
        statusChanged ||
        stateChanged ||
        blockKindChanged ||
        blockStickyChanged ||
        blockedFromChanged ||
        planVersionChanged ||
        verificationChanged ||
        errorChanged ||
        claimChanged;

      if (!meaningfulChange) {
        if (targetStatus === 'running') {
          db.prepare(
            `UPDATE tasks
                SET claim_lock = ?, claim_expires = ?, last_heartbeat_at = ?, updated_at = ?
              WHERE id = ?`
          ).run(claimLock, at + ttl, at, at, taskId);
        }
        return getTask(taskId);
      }

      // Leaving a lane ends the active run row. Goal transitions are owned by
      // the coordinator, so the row status comes from the Run when valid.
      if (statusChanged && (task.status === 'running' || task.status === 'review')) {
        const derivedRunStatus = RUN_STATUSES.includes(runStatus) ? runStatus : 'released';
        finishRun(task, {
          outcome: `goal_${runStatus || goalState || targetStatus}`,
          status: derivedRunStatus,
          metadata: {
            goal_state: goalState ?? task.goal_state ?? null,
            goal_run_id: task.goal_run_id ?? goalRunId,
          },
          synthesize: false,
          at,
        });
      }

      const sets = [];
      const params = [];
      const set = (column, value) => {
        sets.push(`${column} = ?`);
        params.push(value);
      };

      if (statusChanged) set('status', targetStatus);
      if (stateChanged) set('goal_state', goalState);
      if (blockKindChanged) set('block_kind', normalizedBlockKind);
      if (blockStickyChanged) set('block_sticky', normalizedBlockSticky);
      if (blockedFromChanged) set('blocked_from', normalizedBlockedFrom);
      if (planVersionChanged) set('goal_plan_version', normalizedPlanVersion);
      if (verificationChanged) set('goal_verification', verificationJson ?? null);
      if (errorChanged) set('last_failure_error', normalizedError);

      if (targetStatus === 'running') {
        set('claim_lock', claimLock);
        set('claim_expires', at + ttl);
        set('last_heartbeat_at', at);
        set('worker_pid', null);
        set('worker_started_at', null);
      } else if (statusChanged) {
        set('claim_lock', null);
        set('claim_expires', null);
        set('worker_pid', null);
        set('worker_started_at', null);
        set('current_run_id', null);
      }
      set('updated_at', at);

      db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...params, taskId);

      const nextVerification = verificationChanged
        ? verification
        : parseJsonOrNull(task.goal_verification);
      const payload = {
        run_id: goalRunId,
        run_status: runStatus ?? null,
        goal_state: stateChanged ? goalState : task.goal_state ?? null,
        status: statusChanged ? targetStatus : task.status,
        plan_version: planVersionChanged ? normalizedPlanVersion : currentPlanVersion,
        verification: summarizeVerification(nextVerification),
      };
      if (error !== undefined) payload.error = normalizedError;
      if (eventPayload && typeof eventPayload === 'object' && !Array.isArray(eventPayload)) {
        Object.assign(payload, eventPayload);
      } else if (eventPayload !== undefined && eventPayload !== null) {
        payload.detail = eventPayload;
      }
      appendEventTx(taskId, normalizedEventKind, payload, null, at);
      return getTask(taskId);
    });
  }

  /**
   * The only path that may set a goal card to `done`. Requires the exact
   * Run identity plus completed, passed, non-manual acceptance evidence.
   */
  function finalizeGoal(taskId, {
    runId,
    profile,
    workspacePath,
    planVersion,
    verification,
    owner = null,
    summary = null,
    result = null,
    eventPayload = null,
  } = {}) {
    const goalRunId = requireNonEmptyString(runId, 'runId');
    const goalProfile = requireNonEmptyString(profile, 'profile');
    const goalWorkspace = requireNonEmptyString(workspacePath, 'workspacePath');
    const goalPlanVersion = positiveIntegerOption(planVersion, 'planVersion');
    const evaluation = evaluateGoalVerification(verification);
    if (!evaluation.ok) {
      throw new KanbanError(
        'goal evaluation has not passed all acceptance checks',
        'goal_evaluation_incomplete',
        {
          status: evaluation.summary.status,
          checks: evaluation.checks,
          passed: evaluation.summary.passed,
          failed: evaluation.summary.failed,
          manual: evaluation.summary.manual,
        }
      );
    }
    let verificationJson;
    try {
      verificationJson = JSON.stringify(verification);
    } catch {
      throw new KanbanError('verification must be JSON-serializable', 'invalid_input', {
        field: 'verification',
      });
    }
    const normalizedOwner = optionalString(owner, 'owner');
    const at = now();

    const outcome = tx(() => {
      const task = requireGoalTaskRow(taskId);
      if (String(task.goal_run_id ?? '') !== goalRunId) {
        throw new KanbanError(
          'goal card is linked to a different evaluation run',
          'goal_identity_mismatch',
          {
            taskId,
            field: 'runId',
            expected: task.goal_run_id ?? null,
            actual: goalRunId,
          }
        );
      }
      if (String(task.goal_run_profile ?? '') !== goalProfile) {
        throw new KanbanError(
          'goal run profile does not match the linked identity',
          'goal_identity_mismatch',
          {
            taskId,
            field: 'profile',
            expected: task.goal_run_profile ?? null,
            actual: goalProfile,
          }
        );
      }
      if (!sameWorkspacePath(task.goal_workspace_path, goalWorkspace)) {
        throw new KanbanError(
          'goal run workspace does not match the linked identity',
          'goal_identity_mismatch',
          {
            taskId,
            field: 'workspacePath',
            expected: task.goal_workspace_path ?? null,
            actual: goalWorkspace,
          }
        );
      }
      if (task.status === 'done') {
        return { finalized: false };
      }
      if (
        task.status === 'running' &&
        task.claim_lock &&
        normalizedOwner !== task.claim_lock
      ) {
        throw new KanbanError(
          'goal card is claimed by a different owner',
          'owner_mismatch',
          { taskId, owner: normalizedOwner, claimLock: task.claim_lock }
        );
      }

      finishRun(task, {
        outcome: 'completed',
        status: 'done',
        summary,
        metadata: { goal_state: 'completed', goal_run_id: goalRunId },
        synthesize: false,
        at,
      });
      db.prepare(
        `UPDATE tasks
            SET status = 'done',
                goal_state = 'completed',
                completed_at = ?,
                result = ?,
                goal_plan_version = ?,
                goal_verification = ?,
                claim_lock = NULL, claim_expires = NULL,
                worker_pid = NULL, worker_started_at = NULL,
                current_run_id = NULL,
                block_kind = NULL, block_recurrences = 0,
                block_sticky = 0, blocked_from = NULL,
                consecutive_failures = 0, last_failure_error = NULL,
                updated_at = ?
          WHERE id = ?`
      ).run(at, result, goalPlanVersion, verificationJson, at, taskId);

      const payload = {
        run_id: goalRunId,
        profile: goalProfile,
        workspace_path: goalWorkspace,
        plan_version: goalPlanVersion,
        verification: evaluation.summary,
        summary,
      };
      if (eventPayload && typeof eventPayload === 'object' && !Array.isArray(eventPayload)) {
        Object.assign(payload, eventPayload);
      } else if (eventPayload !== undefined && eventPayload !== null) {
        payload.detail = eventPayload;
      }
      appendEventTx(taskId, 'goal_completed', payload, null, at);
      recomputeReadyTx(DEFAULT_FAILURE_LIMIT);
      return { finalized: true };
    });

    if (outcome.finalized) {
      cleanupScratchWorkspace(taskId, at);
    }
    return { task: getTask(taskId), finalized: outcome.finalized };
  }

  /**
   * Explicit user reopen. The old Run binding is retained so the coordinator
   * can either reuse a non-terminal Run or replace a terminal one.
   */
  function reopenGoal(taskId, { actor = 'user', reason = null } = {}) {
    const actorValue = requireNonEmptyString(actor ?? 'user', 'actor');
    const reasonValue = optionalString(reason, 'reason');
    const at = now();
    return tx(() => {
      const task = requireGoalTaskRow(taskId);
      if (task.status === 'ready' && task.goal_state === 'reopened') {
        return {
          task: getTask(taskId),
          reopened: false,
          previousRunId: task.goal_run_id ?? null,
        };
      }
      const allowed =
        task.status === 'done' ||
        task.goal_state === 'completed' ||
        task.goal_state === 'cancelled' ||
        task.goal_state === 'invalid_completion';
      if (!allowed) {
        throw new KanbanError(
          `goal card cannot be reopened from status ${task.status}/${task.goal_state ?? 'none'}`,
          'invalid_goal_state',
          { taskId, status: task.status, goalState: task.goal_state ?? null }
        );
      }
      const previousRunId = task.goal_run_id ?? null;
      const generation = Number(task.goal_generation ?? 0) + 1;
      const landing = parentsSatisfied(taskId) ? 'ready' : 'todo';
      db.prepare(
        `UPDATE tasks
            SET status = ?,
                goal_state = 'reopened',
                completed_at = NULL,
                result = NULL,
                claim_lock = NULL, claim_expires = NULL,
                worker_pid = NULL, worker_started_at = NULL,
                current_run_id = NULL,
                block_kind = NULL, block_recurrences = 0,
                block_sticky = 0, blocked_from = NULL,
                consecutive_failures = 0,
                goal_generation = ?,
                goal_verification = NULL,
                updated_at = ?
          WHERE id = ?`
      ).run(landing, generation, at, taskId);
      appendEventTx(
        taskId,
        'goal_reopened',
        {
          previous_run_id: previousRunId,
          generation,
          actor: actorValue,
          reason: reasonValue,
        },
        null,
        at
      );
      return { task: getTask(taskId), reopened: true, previousRunId };
    });
  }

  // -------------------------------------------------------------------------
  // Manual board move (UI drag / operator)
  // -------------------------------------------------------------------------

  function moveTask(taskId, targetStatus, { actor = 'user', reason = null, force = false } = {}) {
    assertStatus(targetStatus, 'targetStatus');
    const at = now();
    return tx(() => {
      const task = rawTaskRow(taskId);
      if (!task) return null;
      if (task.goal_mode) {
        // Only the Run coordinator may project success/review onto the board.
        // Archiving stays a manual operator action; everything else is managed.
        if (targetStatus === 'done' || targetStatus === 'review') {
          throw new KanbanError(
            'goal cards can only be completed or reviewed by the Run evaluation',
            'goal_requires_evaluation',
            { taskId, targetStatus }
          );
        }
        if (targetStatus !== 'archived') {
          throw new KanbanError(
            'goal card status is managed by the Run coordinator',
            'goal_managed',
            { taskId, targetStatus }
          );
        }
      }
      if (task.status === targetStatus) return getTask(taskId);
      if (targetStatus === 'running') {
        throw new KanbanError('use claim() to start a task', 'must_claim');
      }
      if (
        !force &&
        !(MANUAL_TRANSITIONS[task.status] || []).includes(targetStatus)
      ) {
        throw new KanbanError(
          `cannot move ${task.status} -> ${targetStatus}`,
          'invalid_transition',
          { from: task.status, to: targetStatus }
        );
      }
      if (targetStatus === 'done') {
        return complete(taskId, { summary: reason, force: true });
      }
      if (targetStatus === 'review') {
        return requestReview(taskId, { summary: reason, force: true });
      }
      if (targetStatus === 'blocked') {
        if (task.status === 'running' || task.status === 'ready') {
          return block(taskId, { reason, kind: null, force: true });
        }
        db.prepare(
          `UPDATE tasks
              SET status = 'blocked', block_sticky = 1, blocked_from = ?,
                  claim_lock = NULL, claim_expires = NULL,
                  worker_pid = NULL, worker_started_at = NULL,
                  current_run_id = NULL, updated_at = ?
            WHERE id = ?`
        ).run(task.status, at, taskId);
        appendEventTx(taskId, 'blocked', { reason, source_status: task.status }, null, at);
        return getTask(taskId);
      }
      if (targetStatus === 'ready' && !parentsSatisfied(taskId)) {
        throw new KanbanError(
          'parents are not done; the card cannot move to ready',
          'parents_not_done',
          { parents: unsatisfiedParents(taskId) }
        );
      }
      let releasedRunId = null;
      if (task.status === 'running' || task.status === 'review') {
        releasedRunId = finishRun(task, {
          outcome: 'released',
          status: 'released',
          summary: reason,
          synthesize: false,
          at,
        });
      }
      db.prepare(
        `UPDATE tasks
            SET status = ?, updated_at = ?,
                claim_lock = NULL, claim_expires = NULL,
                worker_pid = NULL, worker_started_at = NULL,
                current_run_id = NULL,
                block_sticky = 0, blocked_from = NULL,
                completed_at = NULL
          WHERE id = ?`
      ).run(targetStatus, at, taskId);
      appendEventTx(
        taskId,
        'moved',
        { from: task.status, to: targetStatus, actor, reason, released_run_id: releasedRunId },
        releasedRunId,
        at
      );
      if (targetStatus === 'done' || targetStatus === 'archived') {
        recomputeReadyTx(DEFAULT_FAILURE_LIMIT);
      }
      return getTask(taskId);
    });
  }

  // -------------------------------------------------------------------------
  // Recovery / promotion
  // -------------------------------------------------------------------------

  function recoverStale({
    now: nowOverride = null,
    failureLimit = DEFAULT_FAILURE_LIMIT,
    ttlMs = DEFAULT_CLAIM_TTL_MS,
    isWorkerAlive = null,
    crashGraceMs = 0,
  } = {}) {
    const at = nowOverride === null || nowOverride === undefined ? now() : Number(nowOverride);
    const ttl = positiveIntegerOption(ttlMs, 'ttlMs');
    const grace = optionalInteger(crashGraceMs, 'crashGraceMs', { min: 0 }) ?? 0;
    const aliveFn = typeof isWorkerAlive === 'function' ? isWorkerAlive : defaultIsWorkerAlive;
    const outcomes = [];
    const running = db.prepare("SELECT * FROM tasks WHERE status = 'running'").all();

    for (const snapshot of running) {
      const outcome = tx(() => {
        const task = rawTaskRow(snapshot.id);
        if (!task || task.status !== 'running') return null;
        const retryStatus = retryStatusForTask(task.id, task.current_run_id);
        const expired =
          task.claim_expires !== null &&
          task.claim_expires !== undefined &&
          Number(task.claim_expires) <= at;
        const orphaned = task.claim_lock === null || task.claim_expires === null;
        const hasFingerprint =
          task.worker_pid !== null &&
          task.worker_pid !== undefined &&
          task.worker_started_at !== null &&
          task.worker_started_at !== undefined;
        const alive =
          task.worker_pid !== null && task.worker_pid !== undefined
            ? Boolean(aliveFn(Number(task.worker_pid), task.worker_started_at ?? null))
            : false;
        const heartbeatAt = task.last_heartbeat_at ?? task.updated_at ?? task.started_at ?? at;
        const withinCrashGrace = grace > 0 && at - Number(heartbeatAt) < grace;

        let reason = null;
        if (orphaned) {
          reason = 'orphaned_claim';
        } else if (hasFingerprint && !alive && !withinCrashGrace) {
          reason = 'crashed';
        } else if (expired) {
          if (alive && task.worker_pid !== null && task.worker_pid !== undefined) {
            const expires = at + ttl;
            const extended = db
              .prepare(
                `UPDATE tasks SET claim_expires = ?, last_heartbeat_at = ?, updated_at = ?
                  WHERE id = ? AND status = 'running' AND claim_lock IS ?`
              )
              .run(expires, at, at, task.id, task.claim_lock);
            if (Number(extended.changes) === 1) {
              if (task.current_run_id !== null && task.current_run_id !== undefined) {
                db.prepare(
                  `UPDATE task_runs SET claim_expires = ?, last_heartbeat_at = ?
                    WHERE id = ? AND status = 'running'`
                ).run(expires, at, Number(task.current_run_id));
              }
              appendEventTx(
                task.id,
                'claim_extended',
                {
                  reason: 'pid_alive',
                  worker_pid: Number(task.worker_pid),
                  claim_expires_was: Number(task.claim_expires),
                  claim_expires_now: expires,
                },
                task.current_run_id ?? null,
                at
              );
              return {
                taskId: task.id,
                action: 'extended',
                reason: 'pid_alive',
                workerPid: Number(task.worker_pid),
              };
            }
            return null;
          }
          reason = 'claim_expired';
        }
        if (!reason) return null;

        const { limit, source } = effectiveFailureLimit(task, failureLimit);
        const failures = Number(task.consecutive_failures ?? 0) + 1;
        const blocked = failures >= limit;
        const finalStatus = blocked ? 'blocked' : retryStatus;
        const errorText = `worker ${reason} (run ${task.current_run_id ?? 'none'})`;
        const runId = finishRun(task, {
          outcome: reason === 'crashed' ? 'crashed' : 'reclaimed',
          status: reason === 'crashed' ? 'crashed' : 'reclaimed',
          error: errorText,
          metadata: {
            reason,
            worker_pid: task.worker_pid ?? null,
            claim_lock: task.claim_lock ?? null,
          },
          at,
        });
        db.prepare(
          `UPDATE tasks
              SET status = ?, updated_at = ?,
                  claim_lock = NULL, claim_expires = NULL,
                  worker_pid = NULL, worker_started_at = NULL,
                  current_run_id = NULL,
                  consecutive_failures = ?, last_failure_error = ?,
                  block_kind = CASE WHEN ? THEN NULL ELSE block_kind END,
                  block_sticky = CASE WHEN ? THEN 1 ELSE block_sticky END,
                  blocked_from = CASE WHEN ? THEN ? ELSE blocked_from END
            WHERE id = ? AND status = 'running'
              AND claim_lock IS ? AND worker_pid IS ?`
        ).run(
          finalStatus,
          at,
          failures,
          truncate(errorText, 500),
          blocked ? 1 : 0,
          blocked ? 1 : 0,
          blocked ? 1 : 0,
          retryStatus,
          task.id,
          task.claim_lock,
          task.worker_pid
        );
        appendEventTx(
          task.id,
          reason === 'crashed' ? 'crashed' : 'reclaimed',
          {
            reason,
            worker_pid: task.worker_pid ?? null,
            claim_lock: task.claim_lock ?? null,
            claim_expires: task.claim_expires ?? null,
            last_heartbeat_at: task.last_heartbeat_at ?? null,
            retry_status: retryStatus,
            failures,
          },
          runId,
          at
        );
        if (blocked) {
          appendEventTx(
            task.id,
            'gave_up',
            {
              failures,
              effective_limit: limit,
              limit_source: source,
              error: errorText,
              trigger_outcome: reason,
              retry_status: retryStatus,
              blocked: true,
            },
            runId,
            at
          );
        }
        return {
          taskId: task.id,
          action: 'reclaimed',
          reason,
          retryStatus,
          failures,
          blocked,
          runId,
        };
      });
      if (outcome) outcomes.push(outcome);
    }
    return outcomes;
  }

  function recomputeReady({ failureLimit = DEFAULT_FAILURE_LIMIT } = {}) {
    return tx(() => recomputeReadyTx(failureLimit));
  }

  // -------------------------------------------------------------------------
  // Workspaces
  // -------------------------------------------------------------------------

  /**
   * Resolve the workspace a worker should run in. Scratch dirs are created
   * here; dir paths are validated but never created. Worktree results expose
   * the legacy raw/provisional path plus the explicit binding inputs; the
   * dispatcher binds a managed worktree before spawning. This never runs git.
   */
  function resolveWorkspace(taskOrId) {
    const task = typeof taskOrId === 'string' ? rawTaskRow(taskOrId) : taskOrId;
    if (!task) {
      throw new KanbanError('unknown task for workspace resolution', 'unknown_task');
    }
    if (task.workspace_kind === 'scratch') {
      const target = path.join(workspaceRoot, task.id);
      fs.mkdirSync(target, { recursive: true });
      return { kind: 'scratch', path: target, branch: null, managed: true };
    }
    if (task.workspace_kind === 'dir') {
      if (!task.workspace_path || !path.isAbsolute(task.workspace_path)) {
        throw new KanbanError(
          `dir workspace for ${task.id} has no absolute path`,
          'invalid_workspace_path',
          { taskId: task.id }
        );
      }
      return {
        kind: 'dir',
        path: path.resolve(task.workspace_path),
        branch: null,
        managed: false,
      };
    }
    if (task.workspace_kind === 'worktree') {
      const target = task.workspace_path
        ? path.resolve(task.workspace_path)
        : path.join(worktreeRoot, task.id);
      // Legacy raw/provisional path is preserved for old cards. New cards are
      // bound by the dispatcher from `repoRoot`/`baseRef` before any spawn;
      // this store method never runs git and never creates a worktree.
      return {
        kind: 'worktree',
        path: target,
        branch: task.branch || `wt/${task.id}`,
        managed: false,
        repoRoot: task.workspace_repo_root ?? null,
        baseRef: task.workspace_base_ref ?? null,
        bindingRequired: true,
        note: 'worktree creation is owned by the worker/core',
      };
    }
    throw new KanbanError(
      `unknown workspace_kind ${task.workspace_kind}`,
      'invalid_workspace_kind'
    );
  }

  function cleanupWorkspace(taskId) {
    return tx(() => cleanupScratchWorkspace(taskId, now()));
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  function close() {
    if (closed) return;
    closed = true;
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      // A checkpoint is best-effort; close must still succeed.
    }
    db.close();
  }

  return {
    // identity / paths
    dbPath,
    stateDir,
    workspaceRoot,
    worktreeRoot,
    now,
    // tasks
    createTask,
    setExecutionScope,
    getTask,
    listTasks,
    listLinks,
    listReady,
    listReview,
    listRuns,
    // goal runs
    linkGoalRun,
    updateGoalRunState,
    finalizeGoal,
    reopenGoal,
    // graph
    link,
    unlink,
    // handoff
    comment,
    listComments,
    events,
    appendEvent,
    // lifecycle
    claim,
    claimReview,
    heartbeat,
    recordSpawn,
    setRunId,
    recordSpawnFailure,
    complete,
    block,
    unblock,
    requestReview,
    requestChanges,
    moveTask,
    // recovery / promotion
    recoverStale,
    recomputeReady,
    // workspace
    resolveWorkspace,
    cleanupWorkspace,
    // lifecycle
    close,
  };
}

export default createKanbanStore;
