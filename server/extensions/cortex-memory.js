/**
 * Cortex memory tool extension.
 *
 * Exposes one `memory` tool (add / patch / remove / batch, or read when no
 * action is given) backed by server/memory-store.mjs. The store file is
 * profile-scoped: the engine environment sets CORTEX_MEMORY_DIR, falling back
 * to ~/.cortex/memories.
 *
 * Staging (optional, off by default): set CORTEX_MEMORY_APPROVAL=1 and
 * destructive writes (patch/remove, including inside a batch) are written as
 * JSON under <memoryDir>/pending instead of being applied. The core/UI can call
 * listPendingWrites() / applyPendingWrite() / discardPendingWrite() as the
 * approval hook. Pending records pin the full matched entry, so applyStaged()
 * refuses if the entry changed after review.
 *
 * Behavior and constants adapted from Hermes Agent's memory tool (MIT).
 * Node reimplementation; no Python code copied.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Type } from 'typebox';

export const TOOL_NAME = 'memory';
export const PENDING_DIRNAME = 'pending';

const TOOL_DESCRIPTION =
  'Save durable facts to persistent memory that survives across sessions. Memory is injected ' +
  'into every future turn, so keep entries compact and high-signal. Actions: add, patch, remove, ' +
  "or batch (one 'operations' array, applied atomically against the final character budget). " +
  "Call with no action to read current entries and usage.\n\n" +
  "MATCHING: patch and remove use old_text, a short unique substring of one entry. An exact " +
  'whole-entry match wins over substring matches; 0 or multiple matches are rejected with the ' +
  'current entries so you can retry. patch replaces only the old_text span and keeps the rest of ' +
  'the entry.\n\n' +
  'TARGETS: memory = your notes (environment, conventions, lessons); user = who the user is ' +
  '(name, role, preferences, style).\n\n' +
  'IF FULL: an add is rejected with current usage. Reissue as ONE batch that removes or shortens ' +
  'stale entries AND adds the new one; the cap is checked only on the final result. Memory is ' +
  'never truncated automatically. Destructive writes may be staged for user approval (the result ' +
  'then has staged: true and pending_id, and nothing is applied yet).\n\n' +
  'SKIP: trivial or easily re-discovered facts, raw data dumps, task progress, temporary TODO ' +
  'state, and reusable procedures (use a skill for those).';

const storeModules = new Map();

export function resolveMemoryDir(env = process.env) {
  const configured = env.CORTEX_MEMORY_DIR;
  if (configured && String(configured).trim()) return path.resolve(String(configured).trim());
  const home = env.HOME || env.USERPROFILE || os.homedir();
  return path.join(home, '.cortex', 'memories');
}

export function isApprovalEnabled(env = process.env) {
  const raw = String(env.CORTEX_MEMORY_APPROVAL ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

async function loadStoreModule(env = process.env) {
  const extensionDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [];
  if (env.CORTEX_MEMORY_STORE_PATH && String(env.CORTEX_MEMORY_STORE_PATH).trim()) {
    candidates.push(path.resolve(String(env.CORTEX_MEMORY_STORE_PATH).trim()));
  }
  // Repo layout: server/extensions/cortex-memory.js -> server/memory-store.mjs.
  // Installed layout: <agentDir>/extensions/cortex-memory.js ->
  // <agentDir>/memory-store.mjs (copied there by the core installer).
  candidates.push(path.resolve(extensionDir, '..', 'memory-store.mjs'));
  candidates.push(path.resolve(extensionDir, 'memory-store.mjs'));

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    if (storeModules.has(candidate)) return storeModules.get(candidate);
    try {
      const module = await import(pathToFileURL(candidate).href);
      if (module && typeof module.createMemoryStore === 'function') {
        storeModules.set(candidate, module);
        return module;
      }
    } catch {
      // Try the next candidate; the final throw explains how to fix it.
    }
  }

  throw new Error(
    'Cortex memory store module not found. Set CORTEX_MEMORY_STORE_PATH to server/memory-store.mjs, ' +
      'or copy memory-store.mjs next to the agent extensions directory.'
  );
}

async function createStoreFor(memoryDir, limits, env = process.env) {
  const module = await loadStoreModule(env);
  return module.createMemoryStore({ memoryDir, ...(limits ? { limits } : {}) });
}

// ---------------------------------------------------------------------------
// Pending (staging) store
// ---------------------------------------------------------------------------

function assertMemoryDir(memoryDir) {
  if (typeof memoryDir !== 'string' || !memoryDir.trim()) {
    throw new TypeError('memoryDir must be a non-empty path.');
  }
  return path.resolve(memoryDir);
}

function pendingDir(memoryDir) {
  return path.join(assertMemoryDir(memoryDir), PENDING_DIRNAME);
}

function pendingId(value) {
  const id = String(value ?? '');
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(id)) {
    throw new Error(`Invalid pending memory write id '${id}'.`);
  }
  return id;
}

function pendingPath(memoryDir, id) {
  return path.join(pendingDir(memoryDir), `${pendingId(id)}.json`);
}

function writeJsonAtomic(filePath, value) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  );
  let fd;
  try {
    fd = fs.openSync(tmpPath, 'wx', 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {}
    throw error;
  }
}

export function stagePendingWrite(memoryDir, payload) {
  const dir = assertMemoryDir(memoryDir);
  const id =
    payload && payload.id
      ? pendingId(payload.id)
      : `mem-${Date.now().toString(36)}-${randomBytes(6).toString('hex')}`;
  const record = {
    ...(payload && typeof payload === 'object' ? payload : {}),
    id,
    createdAt: new Date().toISOString(),
  };
  writeJsonAtomic(pendingPath(dir, id), record);
  return record;
}

/** List staged writes. Malformed files are reported, not silently dropped. */
export function listPendingWrites(memoryDir) {
  const dir = pendingDir(memoryDir);
  const records = [];
  const errors = [];
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return { records, errors };
    return { records, errors: [{ file: dir, error: error.message }] };
  }

  for (const name of names.filter((entry) => entry.endsWith('.json')).sort()) {
    const file = path.join(dir, name);
    try {
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!record || typeof record !== 'object' || Array.isArray(record)) {
        errors.push({ file, error: 'Pending record is not a JSON object.' });
        continue;
      }
      records.push({ ...record, file });
    } catch (error) {
      errors.push({ file, error: error.message });
    }
  }
  records.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  return { records, errors };
}

/**
 * Replay a staged write. On success the pending file is removed; on failure it
 * is kept for retry or discard.
 */
export async function applyPendingWrite(memoryDir, id, options = {}) {
  const dir = assertMemoryDir(memoryDir);
  let file;
  try {
    file = pendingPath(dir, id);
  } catch (error) {
    return { success: false, error: error.message };
  }

  let record;
  try {
    record = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    return {
      success: false,
      error: `Pending memory write '${id}' could not be read: ${error.message}`,
    };
  }

  let store = options.store;
  if (!store) {
    try {
      store = await createStoreFor(options.memoryDir || dir, options.limits, options.env || process.env);
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  const result = store.applyStaged(record);
  if (!result.success) return result;

  try {
    fs.rmSync(file, { force: true });
    return { ...result, pending_deleted: true };
  } catch (error) {
    return {
      ...result,
      pending_deleted: false,
      warning: `Write applied but the pending record could not be removed: ${error.message}`,
    };
  }
}

export function discardPendingWrite(memoryDir, id) {
  let file;
  try {
    file = pendingPath(memoryDir, id);
  } catch (error) {
    return { success: false, error: error.message };
  }
  try {
    fs.rmSync(file);
    return { success: true, discarded: true };
  } catch (error) {
    if (error.code === 'ENOENT') {
      return { success: false, error: `Pending memory write '${id}' was not found.` };
    }
    return { success: false, error: `Could not discard pending memory write: ${error.message}` };
  }
}

// ---------------------------------------------------------------------------
// Tool handler
// ---------------------------------------------------------------------------

function readPayload(store, target) {
  let read;
  try {
    read = store.read(target);
  } catch (error) {
    return {
      success: false,
      error: `Could not read ${target} memory: ${error.message}`,
      entries: [],
    };
  }
  if (read.error) return { success: false, error: read.error, entries: read.entries || [] };
  return {
    success: true,
    target,
    entries: read.entries,
    usage: { used: read.usage, limit: read.limit },
    usage_text: `${read.usage}/${read.limit}`,
  };
}

function invalidTargetError(target) {
  return {
    success: false,
    error: `Invalid target '${String(target)}'. Use 'memory' or 'user'.`,
    entries: [],
  };
}

function destructiveOperation(action, operations) {
  if (action === 'patch' || action === 'remove') return true;
  if (action !== 'batch' || !Array.isArray(operations)) return false;
  return operations.some(
    (operation) =>
      operation && (operation.action === 'patch' || operation.action === 'remove')
  );
}

function safeUsage(store, target) {
  try {
    const read = store.read(target);
    return { used: read.usage, limit: read.limit };
  } catch {
    return undefined;
  }
}

function safeEntries(store, target) {
  try {
    return store.read(target).entries;
  } catch {
    return [];
  }
}

function stageResult(store, memoryDir, target, action, content, oldText, operations) {
  const build = store.buildEntry(
    target,
    action === 'batch' ? { action: 'batch', operations } : { action, content, old_text: oldText }
  );

  if (build.error) {
    const result = {
      success: false,
      error: build.error,
      entries: build.entries,
      usage: build.usage,
    };
    if (build.findings) result.findings = build.findings;
    return result;
  }

  let payload;
  if (action === 'batch') {
    const stagedOperations = operations.map((operation, index) => {
      const copy =
        operation && typeof operation === 'object' ? { ...operation } : operation;
      if (
        copy &&
        typeof copy === 'object' &&
        Array.isArray(build.matchedEntries) &&
        typeof build.matchedEntries[index] === 'string'
      ) {
        copy.matched_entry = build.matchedEntries[index];
      }
      return copy;
    });
    payload = {
      target,
      action: 'batch',
      operations: stagedOperations,
      summary: build.summary,
      detail: build.detail,
    };
  } else {
    payload = {
      target,
      action,
      content: content ?? null,
      old_text: oldText ?? null,
      matched_entry: build.matchedEntry,
      summary: build.summary,
      detail: build.detail,
    };
  }

  let record;
  try {
    record = stagePendingWrite(memoryDir, payload);
  } catch (error) {
    return {
      success: false,
      error: `Could not stage the memory write: ${error.message}`,
      entries: build.entries,
      usage: build.usage,
    };
  }

  return {
    success: true,
    staged: true,
    pending_id: record.id,
    pendingId: record.id,
    message:
      'Memory write staged for approval. Nothing has been written; apply it with the pending ' +
      'approval hook or discard it.',
    summary: build.summary,
    detail: build.detail,
    usage: build.usage,
    entries: build.entries,
  };
}

/**
 * Execute the memory tool. Returns the tool result object (the registered tool
 * serializes it to JSON).
 *
 * @param {object} params Tool parameters.
 * @param {object} [options]
 * @param {string} [options.memoryDir] Override CORTEX_MEMORY_DIR.
 * @param {boolean} [options.approval] Override CORTEX_MEMORY_APPROVAL.
 * @param {object} [options.env] Environment source (default process.env).
 * @param {object} [options.limits] Store limits override.
 * @param {object} [options.store] Existing store instance.
 */
export async function executeMemoryTool(params = {}, options = {}) {
  const env = options.env || process.env;
  const memoryDir = path.resolve(
    options.memoryDir || (options.store && options.store.memoryDir) || resolveMemoryDir(env)
  );
  const approval =
    options.approval !== undefined ? Boolean(options.approval) : isApprovalEnabled(env);

  let store = options.store;
  if (!store) {
    try {
      store = await createStoreFor(
        (options.store && options.store.memoryDir) || memoryDir,
        options.limits,
        env
      );
    } catch (error) {
      return { success: false, error: error.message, entries: [] };
    }
  }

  let action = params.action;
  if (!action && Array.isArray(params.operations)) action = 'batch';

  // Read when no action is given.
  if (action === undefined || action === null || action === '') {
    const target = params.target;
    if (target === undefined || target === null || target === '') {
      const memory = readPayload(store, 'memory');
      const user = readPayload(store, 'user');
      return {
        success: true,
        memory,
        user,
        note: 'Memory is a frozen snapshot for the current session; writes apply next session.',
      };
    }
    if (target !== 'memory' && target !== 'user') return invalidTargetError(target);
    return readPayload(store, target);
  }

  if (action === 'read') {
    const target = params.target;
    if (target === undefined || target === null || target === '') {
      return {
        success: true,
        memory: readPayload(store, 'memory'),
        user: readPayload(store, 'user'),
        note: 'Memory is a frozen snapshot for the current session; writes apply next session.',
      };
    }
    if (target !== 'memory' && target !== 'user') return invalidTargetError(target);
    return readPayload(store, target);
  }

  if (action !== 'add' && action !== 'patch' && action !== 'remove' && action !== 'batch') {
    if (action === 'replace') {
      return {
        success: false,
        error:
          "'replace' is not available; use 'patch'. old_text is the exact span to change and content " +
          'is its new text; the rest of the entry is kept.',
        entries: [],
      };
    }
    return {
      success: false,
      error: `Unknown action '${String(action)}'. Use: add, patch, remove, batch; omit action to read.`,
      entries: [],
    };
  }

  const target = params.target;
  if (target === undefined || target === null || target === '') {
    return {
      success: false,
      error:
        "Missing required target. Retry with target='memory' or target='user'. Nothing was written.",
      entries: [],
    };
  }
  if (target !== 'memory' && target !== 'user') return invalidTargetError(target);

  const content = params.content ?? params.new_text;
  const oldText = params.old_text;
  const operations = params.operations;

  if (action === 'batch') {
    if (!Array.isArray(operations) || operations.length === 0) {
      return {
        success: false,
        error:
          "batch needs 'operations': a non-empty list of {action: add/patch/remove, content?, old_text?}. " +
          'A single change is a one-item list. Nothing was written.',
        entries: safeEntries(store, target),
        usage: safeUsage(store, target),
      };
    }
  }

  if (approval && destructiveOperation(action, operations)) {
    return stageResult(store, memoryDir, target, action, content, oldText, operations);
  }

  if (action === 'add') return store.add(target, content);
  if (action === 'patch') return store.patch(target, oldText, content);
  if (action === 'remove') return store.remove(target, oldText);
  return store.batch(target, operations);
}

function memoryWriteDetails(params, result) {
  const action =
    params.action || (Array.isArray(params.operations) ? 'batch' : 'read');
  let size = typeof params.content === 'string' ? params.content.length : 0;
  if (Array.isArray(params.operations)) {
    size = params.operations.reduce(
      (total, operation) =>
        total +
        (operation && typeof operation.content === 'string' ? operation.content.length : 0),
      0
    );
  }
  return {
    target: params.target ?? null,
    action,
    size,
    success: !result || result.success !== false,
    staged: Boolean(result && result.staged),
    pendingId:
      (result && (result.pendingId || result.pending_id)) || null,
  };
}

export const memoryToolSchema = Type.Object(
  {
    action: Type.Optional(
      Type.Union(
        [
          Type.Literal('add'),
          Type.Literal('patch'),
          Type.Literal('remove'),
          Type.Literal('batch'),
        ],
        {
          description:
            'add, patch, remove, or batch. Omit to read current entries and usage.',
        }
      )
    ),
    target: Type.Optional(
      Type.Union([Type.Literal('memory'), Type.Literal('user')], {
        description:
          "'memory' for agent notes, 'user' for the user profile. Required for writes; optional for reads.",
      })
    ),
    content: Type.Optional(
      Type.String({
        description:
          "Required for 'add' (the new entry) and 'patch' (the text replacing old_text; the rest of the entry is kept).",
      })
    ),
    old_text: Type.Optional(
      Type.String({
        description:
          "Required for 'patch' and 'remove': a short unique substring of one entry. 'patch' replaces exactly this span; 'remove' deletes the whole entry.",
      })
    ),
    operations: Type.Optional(
      Type.Array(
        Type.Object(
          {
            action: Type.Union([Type.Literal('add'), Type.Literal('patch'), Type.Literal('remove')]),
            content: Type.Optional(
              Type.String({
                description:
                  "Required for 'add' and 'patch'. For 'patch', the replacement for old_text.",
              })
            ),
            old_text: Type.Optional(
              Type.String({
                description:
                  "Required for 'patch' and 'remove': a short unique substring of one entry.",
              })
            ),
            new_text: Type.Optional(
              Type.String({ description: "Alias for content (accepted for compatibility)." })
            ),
          },
          { additionalProperties: false }
        ),
        {
          description:
            'Changes applied atomically in one call against the final character budget; a single change is a one-item list.',
        }
      )
    ),
  },
  { additionalProperties: false }
);

export function createMemoryExtension() {
  return function memoryExtension(bridge) {
    // Child agents are leaf toolsets; memory writes go through the parent.
    if (process.env.CORTEX_SUBAGENT === '1') return;

    bridge.registerTool({
      name: TOOL_NAME,
      label: 'Memory',
      description: TOOL_DESCRIPTION,
      parameters: memoryToolSchema,
      async execute(toolCallId, params) {
        const result = await executeMemoryTool(params);
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          details: {
            memory_write: memoryWriteDetails(params, result),
            result,
          },
        };
      },
    });
  };
}

export default createMemoryExtension();
