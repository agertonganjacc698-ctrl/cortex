/**
 * Durable subagent registry.
 *
 * JSON on disk (no dependencies), one file per parent session under
 * `<stateDir>/subagents/`. Keeping one file per session means two engine
 * processes for different sessions never overwrite each other, and a crashed
 * parent cannot leave its children looking alive: `recover()` rewrites
 * queued/running records owned by a dead process to `interrupted`.
 *
 * Statuses: queued -> running -> completed | failed | interrupted.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SUBAGENT_STATUSES = Object.freeze([
  'queued',
  'running',
  'completed',
  'failed',
  'interrupted',
]);

export const TERMINAL_SUBAGENT_STATUSES = Object.freeze([
  'completed',
  'failed',
  'interrupted',
]);

/** Results are kept for a week by default so a later turn can deliver them. */
export const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const STATUS_SET = new Set(SUBAGENT_STATUSES);
const TERMINAL_SET = new Set(TERMINAL_SUBAGENT_STATUSES);
const TRANSITIONS = Object.freeze({
  queued: new Set(['running', 'completed', 'failed', 'interrupted']),
  running: new Set(['completed', 'failed', 'interrupted']),
  completed: new Set(),
  failed: new Set(),
  interrupted: new Set(),
});

function iso(now = Date.now()) {
  return new Date(now).toISOString();
}

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function asTime(value) {
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

function assertStatus(status) {
  if (!STATUS_SET.has(status)) {
    throw new Error(`Unknown subagent status: ${String(status)}`);
  }
}

/** Stable, filesystem-safe key for a parent session. */
export function sessionFileKey(sessionId) {
  const raw = String(sessionId || 'unknown');
  const safe = raw.replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 64) || 'unknown';
  const digest = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12);
  return `${safe}-${digest}`;
}

/** Default location shared with the rest of Cortex's server state. */
export function defaultSubagentStateDir() {
  return (
    process.env.CORTEX_SUBAGENT_STATE_DIR ||
    process.env.CORTEX_STATE_DIR ||
    path.join(os.homedir(), '.cortex')
  );
}

function defaultIsAlive(pid) {
  const value = Number(pid);
  if (!Number.isInteger(value) || value <= 0) return false;
  try {
    process.kill(value, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user.
    return error?.code === 'EPERM';
  }
}

function emptySession(sessionId) {
  return {
    version: 1,
    sessionId: String(sessionId || 'unknown'),
    agents: [],
    updatedAt: iso(),
  };
}

/**
 * Create a store rooted at `baseDir`. All methods are synchronous; callers in
 * this repo already do synchronous store I/O for runs/tasks.
 */
export function createSubagentStore(baseDir = defaultSubagentStateDir()) {
  const rootDir = path.resolve(baseDir);
  const storeDir = path.join(rootDir, 'subagents');

  function fileFor(sessionId) {
    return path.join(storeDir, `${sessionFileKey(sessionId)}.json`);
  }

  function load(sessionId) {
    const file = fileFor(sessionId);
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return emptySession(sessionId);
      throw new Error(`Failed to read subagent store ${file}: ${error.message}`);
    }
    try {
      const data = JSON.parse(text);
      return {
        version: 1,
        sessionId: String(data.sessionId || sessionId || 'unknown'),
        agents: Array.isArray(data.agents) ? data.agents : [],
        updatedAt: data.updatedAt || iso(),
      };
    } catch (error) {
      throw new Error(`Subagent store is corrupt (${file}): ${error.message}`);
    }
  }

  function save(sessionId, data) {
    fs.mkdirSync(storeDir, { recursive: true });
    data.updatedAt = iso();
    const file = fileFor(sessionId);
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
  }

  function normalizeRecord(record = {}) {
    const now = iso();
    const sessionId = String(record.sessionId || record.parentSession || 'unknown');
    const status = record.status || 'queued';
    assertStatus(status);
    return {
      ...record,
      id:
        record.id ||
        `sub_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`,
      sessionId,
      role: record.role || 'worker',
      requestedRole: record.requestedRole || record.role || 'worker',
      task: String(record.task || ''),
      context: typeof record.context === 'string' ? record.context : '',
      group: record.group || null,
      status,
      isolation: record.isolation || 'shared',
      isolationNote: record.isolationNote || null,
      outputSchema: record.outputSchema ?? null,
      raw: record.raw ?? null,
      text: record.text ?? null,
      error: record.error ?? null,
      stderr: record.stderr ?? '',
      schemaValid: record.schemaValid ?? null,
      schemaErrors: Array.isArray(record.schemaErrors) ? clone(record.schemaErrors) : [],
      correctionUsed: record.correctionUsed === true,
      rawAttempts: Array.isArray(record.rawAttempts) ? clone(record.rawAttempts) : [],
      pendingSteer: Array.isArray(record.pendingSteer) ? clone(record.pendingSteer) : [],
      steers: Array.isArray(record.steers) ? clone(record.steers) : [],
      worktree: record.worktree ?? null,
      depth: Number.isFinite(record.depth) ? record.depth : null,
      tools: Array.isArray(record.tools) ? [...record.tools] : null,
      ownerPid: Number.isInteger(record.ownerPid) ? record.ownerPid : process.pid,
      continuedFrom: record.continuedFrom || null,
      continuedBy: record.continuedBy || null,
      rootId: record.rootId || null,
      sessionReused: record.sessionReused === true,
      deliveredAt: record.deliveredAt || null,
      deliveryGroup: record.deliveryGroup || null,
      createdAt: record.createdAt || now,
      updatedAt: record.updatedAt || now,
      startedAt: record.startedAt || null,
      finishedAt: record.finishedAt || null,
      recoveredAt: record.recoveredAt || null,
      recoveryNote: record.recoveryNote || null,
    };
  }

  function create(record = {}) {
    const entry = normalizeRecord(record);
    const data = load(entry.sessionId);
    if (data.agents.some((agent) => agent.id === entry.id)) {
      throw new Error(`Subagent ${entry.id} already exists in session ${entry.sessionId}`);
    }
    data.agents.push(entry);
    save(entry.sessionId, data);
    return clone(entry);
  }

  function get(sessionId, id) {
    const record = load(sessionId).agents.find((agent) => agent.id === id);
    return record ? clone(record) : null;
  }

  function list(sessionId, filter = {}) {
    return load(sessionId)
      .agents.filter((agent) => {
        if (filter.status && agent.status !== filter.status) return false;
        if (filter.group !== undefined && filter.group !== null && agent.group !== filter.group) {
          return false;
        }
        return true;
      })
      .sort((a, b) => {
        const left = `${a.createdAt || ''}:${a.id}`;
        const right = `${b.createdAt || ''}:${b.id}`;
        return left.localeCompare(right);
      })
      .map((agent) => clone(agent));
  }

  function update(sessionId, id, patch = {}) {
    const data = load(sessionId);
    const index = data.agents.findIndex((agent) => agent.id === id);
    if (index < 0) return null;
    const current = data.agents[index];
    const next = { ...current, ...patch, updatedAt: iso() };
    if (patch.status && patch.status !== current.status) {
      assertStatus(patch.status);
      if (!TRANSITIONS[current.status]?.has(patch.status)) {
        throw new Error(
          `Invalid subagent status transition: ${current.status} -> ${patch.status}`
        );
      }
      if (patch.status === 'running' && !next.startedAt) next.startedAt = next.updatedAt;
      if (TERMINAL_SET.has(patch.status)) {
        next.finishedAt = patch.finishedAt || next.finishedAt || next.updatedAt;
      }
    }
    next.id = current.id;
    next.sessionId = current.sessionId;
    next.createdAt = current.createdAt;
    data.agents[index] = next;
    save(sessionId, data);
    return clone(next);
  }

  /**
   * Mark results delivered. Safe to call repeatedly: only the first call for a
   * record sets `deliveredAt`, so a result is never injected twice.
   */
  function markDelivered(sessionId, ids, options = {}) {
    const wanted = Array.isArray(ids) ? ids.map(String) : [String(ids)];
    const data = load(sessionId);
    const delivered = [];
    const alreadyDelivered = [];
    const missing = [];
    const at = options.deliveredAt || iso();
    const seen = new Set();
    for (const id of wanted) {
      if (seen.has(id)) continue;
      seen.add(id);
      const record = data.agents.find((agent) => agent.id === id);
      if (!record) {
        missing.push(id);
        continue;
      }
      if (record.deliveredAt) {
        alreadyDelivered.push(id);
        continue;
      }
      record.deliveredAt = at;
      record.deliveryGroup =
        options.deliveryGroup || record.group || record.id;
      record.updatedAt = at;
      delivered.push(id);
    }
    if (delivered.length > 0) save(sessionId, data);
    return {
      delivered,
      alreadyDelivered,
      missing,
      records: data.agents
        .filter((agent) => wanted.includes(agent.id))
        .map((agent) => clone(agent)),
    };
  }

  function listUndelivered(sessionId) {
    return load(sessionId)
      .agents.filter(
        (agent) => TERMINAL_SET.has(agent.status) && !agent.deliveredAt
      )
      .map((agent) => clone(agent));
  }

  /**
   * Rewrite records that cannot still be running because their owning process
   * died (queued was never started, running was in flight). `isAlive` is
   * injectable for tests.
   */
  function recover(sessionId, options = {}) {
    const isAlive = options.isAlive || defaultIsAlive;
    const now = options.now || Date.now();
    const recoveredAt = iso(now);
    const data = load(sessionId);
    const recovered = [];
    for (const record of data.agents) {
      if (record.status !== 'queued' && record.status !== 'running') continue;
      const ownerAlive =
        Number.isInteger(record.ownerPid) && isAlive(record.ownerPid);
      if (ownerAlive && !options.force) continue;
      const previousStatus = record.status;
      record.status = 'interrupted';
      record.recoveredAt = recoveredAt;
      record.finishedAt = record.finishedAt || recoveredAt;
      record.updatedAt = recoveredAt;
      record.recoveryNote =
        options.note ||
        `Recovered after parent ${previousStatus === 'running' ? 'restart' : 'startup'}; ` +
          'the child process is no longer running.';
      if (!record.error) record.error = record.recoveryNote;
      recovered.push(clone(record));
    }
    if (recovered.length > 0) save(sessionId, data);
    return { recovered, count: recovered.length };
  }

  /**
   * Remove old terminal, already-delivered records. Undelivered results are
   * kept regardless of age so they can still reach the parent.
   */
  function cleanup(sessionId, options = {}) {
    const ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : DEFAULT_TTL_MS;
    if (!(ttlMs > 0)) return { removed: [] };
    const now = options.now || Date.now();
    const data = load(sessionId);
    const removed = [];
    data.agents = data.agents.filter((record) => {
      if (!TERMINAL_SET.has(record.status) || !record.deliveredAt) return true;
      const age = now - (asTime(record.updatedAt) || asTime(record.finishedAt));
      if (age <= ttlMs) return true;
      removed.push(record.id);
      return false;
    });
    if (removed.length > 0) save(sessionId, data);
    return { removed };
  }

  return {
    baseDir: rootDir,
    storeDir,
    fileFor,
    create,
    get,
    list,
    update,
    markDelivered,
    listUndelivered,
    recover,
    cleanup,
  };
}
