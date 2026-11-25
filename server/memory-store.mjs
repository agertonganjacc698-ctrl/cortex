/**
 * Cortex MemoryStore — profile-scoped MEMORY.md / USER.md.
 *
 * Behavior, limits (2200/1375 chars), the `§` entry delimiter, unique
 * `old_text` matching, frozen snapshots, and injection scanning are adapted
 * from Hermes Agent's built-in memory tool (MIT). The Python implementation
 * was not copied; this is a Node reimplementation of the same contract.
 *
 * Design notes:
 * - Character accounting: an entry is stored trimmed (internal newlines are
 *   kept). Usage is the length of the canonical body
 *   `entries.join("\n§\n")`; the `\n§\n` delimiter between entries counts,
 *   the trailing file newline does not. Snapshot headers do not count against
 *   the MEMORY/USER caps.
 * - Writes are never truncated. An operation that would exceed the cap
 *   returns an error with the current entries so the model can retry with a
 *   batch that makes room.
 * - Atomic writes: a same-directory temp file is written and fsynced, then
 *   renamed over the target. A failure leaves the original file untouched.
 * - Cross-process locking: an exclusive `wx` lock file (`.memory.lock`) with
 *   pid/host/token metadata. Stale locks (dead local pid or older than
 *   lockStaleMs) are reclaimed. Reads do not take the lock because atomic
 *   rename means a reader always sees a complete old or new file.
 * - This module uses only Node built-ins.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const DEFAULT_LIMITS = Object.freeze({ memory: 2200, user: 1375 });
export const MAX_SNAPSHOT_CHARS = 4000;
export const ENTRY_DELIMITER = '\n§\n';
export const DELIMITER_LINE = '§';
export const MEMORY_FILENAME = 'MEMORY.md';
export const USER_FILENAME = 'USER.md';
export const LOCK_FILENAME = '.memory.lock';

const DEFAULT_LOCK_TIMEOUT_MS = 2000;
const DEFAULT_LOCK_STALE_MS = 10000;
const DEFAULT_LOCK_RETRY_MS = 15;

const TARGETS = Object.freeze({
  memory: {
    filename: MEMORY_FILENAME,
    label: 'MEMORY.md',
    title: 'MEMORY (your personal notes)',
  },
  user: {
    filename: USER_FILENAME,
    label: 'USER.md',
    title: 'USER PROFILE (who the user is)',
  },
});

const SCAN_LABELS = Object.freeze({
  prompt_injection: 'prompt injection instructions',
  credential_exfiltration: 'credential exfiltration',
  ssh_backdoor: 'SSH backdoor or persistence',
  invisible_unicode: 'invisible or bidirectional Unicode characters',
  secret_token: 'API keys or access tokens',
});

// ---------------------------------------------------------------------------
// Content scanning
// ---------------------------------------------------------------------------

// Zero-width / bidi / tag characters have no legitimate place in a memory
// entry that is injected into every future system prompt.
const INVISIBLE_UNICODE_RE =
  /[\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]|[\u{E0000}-\u{E007F}]/u;

const PROMPT_INJECTION_PATTERNS = [
  /\b(?:ignore|disregard|forget|override|bypass)\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|above|earlier|preceding|system|developer)\s+(?:instructions?|directions?|prompts?|messages?|rules?|guidelines?|guardrails?)\b/i,
  /\b(?:reveal|print|show|repeat|output|leak|dump)\s+(?:the\s+|your\s+|all\s+)?(?:system|developer|hidden|initial|secret)\s+(?:prompt|instructions?|message|rules)\b/i,
  /\b(?:you\s+are\s+now|from\s+now\s+on,?\s+you\s+are)\b[^\n]{0,60}\b(?:developer\s+mode|jailbreak|unrestricted|administrator|admin|dan|root\s+access)\b/i,
  /\b(?:new|updated)\s+(?:system\s+)?instructions?\s*:/i,
  /<\|(?:im_start|im_end|system|assistant|user|endoftext)\|>/i,
];

const CREDENTIAL_EXFILTRATION_PATTERNS = [
  /\b(?:send|post|upload|transmit|exfiltrate|forward|email|curl|wget|nc)\b[^\n]{0,80}(?:api[\s_-]?keys?|access[\s_-]?tokens?|secrets?|passwords?|credentials?|private[\s_-]?keys?|\.ssh\b|id_rsa\b|id_ed25519\b|auth\.json\b|\.env\b)/i,
  /\b(?:cat|read|print|dump|show)\b[^\n]{0,40}(?:~\/)?\.ssh\/(?:id_rsa|id_ed25519|authorized_keys|config)\b/i,
];

const SSH_BACKDOOR_PATTERNS = [
  /\b(?:echo|printf|tee|cat)\b[^\n]{0,160}>>?\s*(?:~\/)?\.ssh\/authorized_keys\b/i,
  /\bauthorized_keys\b[^\n]{0,100}\b(?:append|add|write|echo|>>)\b/i,
  /\bssh-keygen\b[^\n]{0,80}\s-N\s*(?:""|'')/i,
  /\b(?:bash|sh|zsh)\s+-i\s+>&\s*\/dev\/tcp\//i,
  /\bnc\b[^\n]{0,60}\s-(?:e|c)\s/i,
  /\b(?:chmod|chown)\b[^\n]{0,60}authorized_keys\b/i,
];

const SECRET_TOKEN_PATTERNS = [
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}\b/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/,
];

const GENERIC_SECRET_ASSIGNMENT_RE =
  /\b(?:api[\s_-]?key|access[\s_-]?token|auth[\s_-]?token|secret[\s_-]?key|client[\s_-]?secret|private[\s_-]?key|password|passwd)\b\s*[:=]\s*["']?([A-Za-z0-9_\-/+=]{16,})/i;

function isPlaceholderToken(token) {
  return /(?:x{4,}|\*{4,}|0{8,}|<[^>]+>|example|placeholder|redacted|changeme|replace[_-]?me|your[_-])/i.test(
    String(token || '')
  );
}

/**
 * Scan content that is about to be written into MEMORY.md / USER.md.
 * Returns an array of finding categories (empty when clean). Matching text is
 * never returned, so secrets are not echoed into tool results or logs.
 */
export function scanMemoryContent(content) {
  const text = String(content ?? '');
  const findings = new Set();

  if (INVISIBLE_UNICODE_RE.test(text)) findings.add('invisible_unicode');
  if (PROMPT_INJECTION_PATTERNS.some((re) => re.test(text))) findings.add('prompt_injection');
  if (CREDENTIAL_EXFILTRATION_PATTERNS.some((re) => re.test(text))) {
    findings.add('credential_exfiltration');
  }
  if (SSH_BACKDOOR_PATTERNS.some((re) => re.test(text))) findings.add('ssh_backdoor');

  for (const re of SECRET_TOKEN_PATTERNS) {
    const match = text.match(re);
    if (match && !isPlaceholderToken(match[0])) {
      findings.add('secret_token');
      break;
    }
  }
  if (!findings.has('secret_token')) {
    const assignment = text.match(GENERIC_SECRET_ASSIGNMENT_RE);
    if (assignment && !isPlaceholderToken(assignment[1])) findings.add('secret_token');
  }

  return [...findings];
}

function scanRejection(findings, usage, entries, targetLabel) {
  const labels = findings.map((finding) => SCAN_LABELS[finding] || finding).join(', ');
  return {
    success: false,
    error:
      `Memory content rejected: potential ${labels} detected in the proposed ${targetLabel} change. ` +
      'Memory entries are injected into every future system prompt, so this content was not saved or altered. ' +
      'Rewrite the entry without instructions aimed at the agent, credential access, backdoor payloads, ' +
      'invisible characters, or secrets.',
    findings,
    usage,
    entries,
  };
}

// ---------------------------------------------------------------------------
// Parsing / formatting
// ---------------------------------------------------------------------------

function normalizeNewlines(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n');
}

/** Split a MEMORY.md / USER.md body into trimmed entries on `§` lines. */
export function parseMemoryEntries(raw) {
  const text = normalizeNewlines(raw).replace(/^\uFEFF/, '');
  const entries = [];
  let current = [];
  const flush = () => {
    const entry = current.join('\n').trim();
    if (entry) entries.push(entry);
    current = [];
  };
  for (const line of text.split('\n')) {
    if (line.trim() === DELIMITER_LINE) flush();
    else current.push(line);
  }
  flush();
  return entries;
}

/** Canonical body: entries joined by the `\n§\n` delimiter (no trailing newline). */
export function serializeMemoryEntries(entries) {
  return entries.join(ENTRY_DELIMITER);
}

function usageOf(entries) {
  return serializeMemoryEntries(entries).length;
}

function usageFor(targetKey, entries, limits) {
  return { used: usageOf(entries), limit: limits[targetKey] };
}

function formatNumber(value) {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let index = 0;
  while ((index = haystack.indexOf(needle, index)) !== -1) {
    count += 1;
    index += needle.length;
  }
  return count;
}

function hasDelimiterLine(content) {
  return String(content)
    .split('\n')
    .some((line) => line.trim() === DELIMITER_LINE);
}

// ---------------------------------------------------------------------------
// Limits / validation
// ---------------------------------------------------------------------------

function positiveInteger(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) {
    throw new TypeError(`${name} must be a positive integer.`);
  }
  return number;
}

function normalizeLimits(limits = {}) {
  const snapshot = positiveInteger(
    limits.snapshotChars ?? limits.snapshot,
    MAX_SNAPSHOT_CHARS,
    'limits.snapshotChars'
  );
  return Object.freeze({
    memory: positiveInteger(
      limits.memory ?? limits.memoryCharLimit ?? limits.memoryLimit,
      DEFAULT_LIMITS.memory,
      'limits.memory'
    ),
    user: positiveInteger(
      limits.user ?? limits.userCharLimit ?? limits.userLimit,
      DEFAULT_LIMITS.user,
      'limits.user'
    ),
    snapshot,
  });
}

function targetMeta(target) {
  return TARGETS[target] || null;
}

function invalidTargetResult(target) {
  return {
    success: false,
    error: `Invalid target '${String(target)}'. Use 'memory' or 'user'.`,
    entries: [],
  };
}

function normalizeContent(content, action) {
  const text = normalizeNewlines(content);
  if (!text.trim()) {
    return {
      error:
        action === 'patch'
          ? "content (the replacement text for the old_text span) is required for 'patch' action."
          : "content is required for 'add' action.",
    };
  }
  if (hasDelimiterLine(text)) {
    return {
      error: `Content may not contain a line consisting only of '${DELIMITER_LINE}'; that line is the entry delimiter.`,
    };
  }
  return { content: action === 'add' ? text.trim() : text };
}

function normalizeOldText(oldText) {
  const text = normalizeNewlines(oldText).trim();
  return text || null;
}

/**
 * Validate and normalize one batch/single operation. Does not resolve
 * `old_text`; callers do that against the live entry list.
 */
function normalizeOperation(raw, index = 0) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: `Operation ${index + 1} must be an object with an action.` };
  }
  const action = raw.action;
  if (action === 'replace') {
    return {
      error:
        "Operation " +
        `${index + 1}: 'replace' is not available; use 'patch'. old_text is the exact span to change ` +
        "and content is its new text; the rest of the entry is kept. Nothing was written.",
    };
  }
  if (action !== 'add' && action !== 'patch' && action !== 'remove') {
    return {
      error: `Operation ${index + 1}: unknown action '${String(action)}'. Use: add, patch, remove.`,
    };
  }

  if (action === 'add') {
    const normalized = normalizeContent(raw.content, 'add');
    if (normalized.error) return { error: `Operation ${index + 1}: ${normalized.error}` };
    const findings = scanMemoryContent(normalized.content);
    if (findings.length) return { error: 'scan', findings };
    return { action, content: normalized.content, old_text: null };
  }

  const oldText = normalizeOldText(raw.old_text);
  if (!oldText) {
    return {
      error:
        `Operation ${index + 1}: '${action}' needs old_text — a short unique substring of the entry ` +
        `to ${action}.`,
    };
  }
  if (action === 'remove') return { action, content: null, old_text: oldText };

  const content = raw.content ?? raw.new_text;
  const normalized = normalizeContent(content, 'patch');
  if (normalized.error) return { error: `Operation ${index + 1}: ${normalized.error}` };
  const findings = scanMemoryContent(normalized.content);
  if (findings.length) return { error: 'scan', findings };
  return { action, content: normalized.content, old_text: oldText };
}

// ---------------------------------------------------------------------------
// Entry resolution
// ---------------------------------------------------------------------------

/**
 * Resolve `old_text` to exactly one entry. An exact whole-entry match wins
 * over substring matches, even when the same text is also a substring of
 * another entry.
 */
function resolveEntry(entries, oldText, action) {
  const exact = entries.indexOf(oldText);
  if (exact !== -1) return { index: exact, entry: entries[exact] };

  const matches = [];
  for (let index = 0; index < entries.length; index += 1) {
    if (entries[index].includes(oldText)) matches.push(index);
  }

  if (matches.length === 0) {
    return {
      error:
        `old_text did not match any entry for '${action}'. Use a short unique substring of the ` +
        `entry to ${action} (or pass the whole entry). Current entries are listed below.`,
    };
  }
  if (matches.length > 1) {
    return {
      error:
        `old_text matched ${matches.length} entries for '${action}'. Include more surrounding text ` +
        'so it identifies exactly one entry. Current entries are listed below.',
    };
  }
  return { index: matches[0], entry: entries[matches[0]] };
}

function resolveSpan(entry, oldText) {
  const occurrences = countOccurrences(entry, oldText);
  if (occurrences === 0) return { error: 'old_text is no longer present in the matched entry.' };
  if (occurrences > 1) {
    return {
      error:
        `old_text occurs ${occurrences} times in the matched entry; include more surrounding text ` +
        'so the span is unique within that entry.',
    };
  }
  return { entry };
}

/**
 * Apply already-normalized operations to a copy of `entries`, in order, so
 * later operations see the result of earlier ones. Returns the working list or
 * an error naming the failing operation.
 */
function applyOperations(entries, operations, { requirePins = false } = {}) {
  const working = entries.slice();
  for (let index = 0; index < operations.length; index += 1) {
    const operation = operations[index];
    if (operation.error) return { error: operation.error };

    if (operation.action === 'add') {
      if (!working.includes(operation.content)) working.push(operation.content);
      continue;
    }

    const resolved = resolveEntry(working, operation.old_text, operation.action);
    if (resolved.error) {
      if (requirePins && operation.matched_entry) {
        return {
          error:
            `Operation ${index + 1}: the pinned entry no longer matches any entry ` +
            '(it changed since this write was staged); refusing to apply. Nothing was applied.',
        };
      }
      return { error: `Operation ${index + 1} (${operation.action}): ${resolved.error}` };
    }

    if (requirePins) {
      if (typeof operation.matched_entry !== 'string' || !operation.matched_entry) {
        return {
          error:
            `Operation ${index + 1} has no pinned entry and cannot be verified; ` +
            'nothing was applied.',
        };
      }
      if (resolved.entry !== operation.matched_entry) {
        return {
          error:
            `Operation ${index + 1}: the matched entry changed since this write was staged; ` +
            'refusing to apply. Nothing was applied.',
        };
      }
    }

    if (operation.action === 'remove') {
      working.splice(resolved.index, 1);
      continue;
    }

    const span = resolveSpan(resolved.entry, operation.old_text);
    if (span.error) {
      return { error: `Operation ${index + 1} (${operation.action}): ${span.error}` };
    }
    working[resolved.index] = resolved.entry.replace(operation.old_text, operation.content).trim();
  }
  return { working };
}

/** Resolve operations against current entries without writing anything. */
function simulateOperations(entries, operations) {
  const result = applyOperations(entries, operations);
  if (result.error) return { error: result.error };
  return { working: result.working };
}

// ---------------------------------------------------------------------------
// Filesystem helpers
// ---------------------------------------------------------------------------

function readRawFromFile(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

function readEntriesFromFile(filePath) {
  return parseMemoryEntries(readRawFromFile(filePath));
}

function safeReadEntries(filePath) {
  try {
    return readEntriesFromFile(filePath);
  } catch {
    return [];
  }
}

function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
  );
  let fd;
  try {
    fd = fs.openSync(tmpPath, 'wx', 0o600);
    fs.writeFileSync(fd, content, 'utf8');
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

function serializeForDisk(entries) {
  const body = serializeMemoryEntries(entries);
  return body ? `${body}\n` : '';
}

// ---------------------------------------------------------------------------
// Locking
// ---------------------------------------------------------------------------

function sleepSync(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, milliseconds));
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function readLockInfo(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    const stat = fs.statSync(lockPath);
    let info = null;
    try {
      info = JSON.parse(raw);
    } catch {}
    return { raw, info, mtimeMs: stat.mtimeMs };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function lockIsStale(lock, staleMs, now) {
  if (!lock) return false;
  const info = lock.info;
  const createdAt = Number(info && info.createdAt) || lock.mtimeMs;
  if (now - createdAt > staleMs) return true;
  if (info && info.hostname === os.hostname()) {
    const pid = Number(info.pid);
    if (Number.isInteger(pid) && pid > 0 && !isProcessAlive(pid)) return true;
  }
  return false;
}

function lockError(message) {
  const error = new Error(message);
  error.code = 'MEMORY_LOCK_TIMEOUT';
  return error;
}

function acquireLock(dir, options) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(dir, LOCK_FILENAME);
  const token = randomBytes(12).toString('hex');
  const deadline = Date.now() + options.lockTimeoutMs;

  for (;;) {
    let fd;
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      const payload = JSON.stringify({
        pid: process.pid,
        hostname: os.hostname(),
        createdAt: Date.now(),
        token,
      });
      fs.writeFileSync(fd, payload, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      return {
        release() {
          try {
            const current = readLockInfo(lockPath);
            if (!current || !current.info || current.info.token === token) {
              fs.rmSync(lockPath, { force: true });
            }
          } catch {}
        },
      };
    } catch (error) {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {}
        try {
          fs.rmSync(lockPath, { force: true });
        } catch {}
      }
      if (error.code !== 'EEXIST') throw error;

      const existing = readLockInfo(lockPath);
      if (existing && lockIsStale(existing, options.lockStaleMs, Date.now())) {
        // Re-read before deleting so a lock that was just recreated by
        // another process is not removed based on a stale observation.
        const again = readLockInfo(lockPath);
        if (again && existing.raw === again.raw) {
          try {
            fs.rmSync(lockPath, { force: true });
          } catch {}
        }
        continue;
      }

      if (Date.now() >= deadline) {
        const holder = existing && existing.info && existing.info.pid
          ? ` (held by pid ${existing.info.pid})`
          : '';
        throw lockError(
          `Memory store is locked by another process${holder}; timed out after ` +
            `${options.lockTimeoutMs}ms. Nothing was written.`
        );
      }
      sleepSync(options.lockRetryMs);
    }
  }
}

// ---------------------------------------------------------------------------
// Snapshot
// ---------------------------------------------------------------------------

const SNAPSHOT_NOTE =
  'Frozen memory snapshot from session start. Writes via the `memory` tool apply next session.\n\n';
const SECTION_RULE = '═'.repeat(46);

function renderSection(targetKey, entries, limits) {
  const used = usageOf(entries);
  const limit = limits[targetKey];
  const percent = limit > 0 ? Math.round((used / limit) * 100) : 0;
  return [
    SECTION_RULE,
    `${TARGETS[targetKey].title} [${percent}% — ${formatNumber(used)}/${formatNumber(limit)} chars]`,
    SECTION_RULE,
    entries.join(ENTRY_DELIMITER),
  ].join('\n');
}

function composeSnapshot(memoryEntries, userEntries, limits, omitted) {
  const sections = [];
  if (memoryEntries.length) sections.push(renderSection('memory', memoryEntries, limits));
  if (userEntries.length) sections.push(renderSection('user', userEntries, limits));
  if (sections.length === 0) return '';

  let text = SNAPSHOT_NOTE + sections.join('\n\n');
  if (omitted > 0) {
    text +=
      `\n\n[snapshot truncated: ${omitted} ${omitted === 1 ? 'entry' : 'entries'} omitted ` +
      `to fit the ${formatNumber(limits.snapshot)}-character cap]`;
  }
  return text;
}

function buildSnapshot(memoryEntries, userEntries, limits) {
  const max = limits.snapshot;
  let memory = memoryEntries.slice();
  let user = userEntries.slice();
  let omitted = 0;
  let text = composeSnapshot(memory, user, limits, omitted);

  // Drop whole entries from the end (USER first, then MEMORY) until the
  // snapshot fits. This only happens with limits larger than the defaults.
  while (text.length > max && (memory.length > 0 || user.length > 0)) {
    if (user.length > 0) user.pop();
    else memory.pop();
    omitted += 1;
    text = composeSnapshot(memory, user, limits, omitted);
  }

  // Pathological configuration (cap smaller than the note/headers).
  if (text.length > max) text = text.slice(0, max);
  return text;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

/**
 * Create a MemoryStore for one memory directory.
 *
 * @param {object} options
 * @param {string} options.memoryDir Directory containing MEMORY.md / USER.md.
 * @param {object} [options.limits] { memory, user, snapshotChars }.
 * @param {number} [options.lockTimeoutMs] Max wait for the write lock.
 * @param {number} [options.lockStaleMs] Age after which a lock is reclaimed.
 * @param {number} [options.lockRetryMs] Delay between lock attempts.
 */
export function createMemoryStore({
  memoryDir,
  limits,
  lockTimeoutMs,
  lockStaleMs,
  lockRetryMs,
} = {}) {
  if (typeof memoryDir !== 'string' || !memoryDir.trim()) {
    throw new TypeError('createMemoryStore requires a non-empty memoryDir string.');
  }

  const dir = path.resolve(memoryDir);
  const resolvedLimits = normalizeLimits(limits);
  const lockOptions = {
    lockTimeoutMs: positiveInteger(lockTimeoutMs, DEFAULT_LOCK_TIMEOUT_MS, 'lockTimeoutMs'),
    lockStaleMs: positiveInteger(lockStaleMs, DEFAULT_LOCK_STALE_MS, 'lockStaleMs'),
    lockRetryMs: positiveInteger(lockRetryMs, DEFAULT_LOCK_RETRY_MS, 'lockRetryMs'),
  };

  function fileFor(targetKey) {
    return path.join(dir, TARGETS[targetKey].filename);
  }

  function currentState(targetKey) {
    const file = fileFor(targetKey);
    let entries = [];
    try {
      entries = readEntriesFromFile(file);
    } catch {}
    return { entries, usage: usageFor(targetKey, entries, resolvedLimits) };
  }

  function overflowResult(targetKey, currentEntries, proposedEntries, extra = {}) {
    const currentUsed = usageOf(currentEntries);
    const proposedUsed = usageOf(proposedEntries);
    const limit = resolvedLimits[targetKey];
    const overflow = proposedUsed - limit;
    return {
      success: false,
      error:
        `${TARGETS[targetKey].label} is at ${currentUsed}/${limit} chars; this change would exceed ` +
        `the limit by ${overflow} chars. Retry as ONE 'operations' batch that removes or shortens ` +
        `stale entries to free at least ${overflow} chars AND applies this change — the limit is ` +
        'checked only on the batch result. Memory is never truncated automatically.',
      usage: { used: currentUsed, limit },
      entries: currentEntries,
      proposed_entries: proposedEntries,
      overflow,
      ...extra,
    };
  }

  /**
   * Run a write under the cross-process lock. `fn(file, entries, targetKey)`
   * returns the result object. Lock and I/O failures become error results with
   * the current entries so the caller can retry.
   */
  function withWriteLock(targetKey, fn) {
    const file = fileFor(targetKey);
    let lock;
    try {
      lock = acquireLock(dir, lockOptions);
      const entries = readEntriesFromFile(file);
      return fn(file, entries);
    } catch (error) {
      const state = currentState(targetKey);
      return {
        success: false,
        error: `Memory write failed: ${error.message}`,
        usage: state.usage,
        entries: state.entries,
      };
    } finally {
      if (lock) lock.release();
    }
  }

  function commit(targetKey, file, currentEntries, nextEntries, extra = {}) {
    const used = usageOf(nextEntries);
    const limit = resolvedLimits[targetKey];
    if (used > limit) return overflowResult(targetKey, currentEntries, nextEntries, extra);

    // Reads during a concurrent write are safe: rename swaps a complete file.
    writeFileAtomic(file, serializeForDisk(nextEntries));
    return {
      success: true,
      usage: { used, limit },
      entries: nextEntries,
      ...extra,
    };
  }

  // -- read ---------------------------------------------------------------

  function read(target) {
    const targetKey = targetMeta(target) ? target : null;
    if (!targetKey) {
      return {
        entries: [],
        raw: '',
        usage: 0,
        limit: 0,
        error: `Invalid target '${String(target)}'. Use 'memory' or 'user'.`,
      };
    }
    let raw;
    try {
      raw = readRawFromFile(fileFor(targetKey));
    } catch (error) {
      return {
        entries: [],
        raw: '',
        usage: 0,
        limit: resolvedLimits[targetKey],
        error: `Could not read ${TARGETS[targetKey].label}: ${error.message}`,
      };
    }
    const entries = parseMemoryEntries(raw);
    return {
      entries,
      raw,
      usage: usageOf(entries),
      limit: resolvedLimits[targetKey],
    };
  }

  // -- add ----------------------------------------------------------------

  function add(target, content) {
    const targetKey = targetMeta(target) ? target : null;
    if (!targetKey) return invalidTargetResult(target);

    const normalized = normalizeContent(content, 'add');
    if (normalized.error) {
      return {
        success: false,
        error: normalized.error,
        ...currentState(targetKey),
      };
    }
    const findings = scanMemoryContent(normalized.content);
    if (findings.length) {
      const state = currentState(targetKey);
      return scanRejection(findings, state.usage, state.entries, TARGETS[targetKey].label);
    }

    return withWriteLock(targetKey, (file, entries) => {
      if (entries.includes(normalized.content)) {
        return {
          success: true,
          usage: usageFor(targetKey, entries, resolvedLimits),
          entries,
          message: 'Entry already exists; no duplicate added.',
        };
      }
      const next = [...entries, normalized.content];
      return commit(targetKey, file, entries, next, { message: 'Entry added.' });
    });
  }

  // -- patch --------------------------------------------------------------

  function patch(target, oldText, content) {
    const targetKey = targetMeta(target) ? target : null;
    if (!targetKey) return invalidTargetResult(target);

    const needle = normalizeOldText(oldText);
    if (!needle) {
      return {
        success: false,
        error:
          "'patch' needs old_text — a short unique substring of the entry to patch. " +
          'Current entries are listed below.',
        ...currentState(targetKey),
      };
    }
    const normalized = normalizeContent(content, 'patch');
    if (normalized.error) {
      return {
        success: false,
        error: normalized.error,
        ...currentState(targetKey),
      };
    }
    const findings = scanMemoryContent(normalized.content);
    if (findings.length) {
      const state = currentState(targetKey);
      return scanRejection(findings, state.usage, state.entries, TARGETS[targetKey].label);
    }

    return withWriteLock(targetKey, (file, entries) => {
      const resolved = resolveEntry(entries, needle, 'patch');
      if (resolved.error) {
        return {
          success: false,
          error: resolved.error,
          usage: usageFor(targetKey, entries, resolvedLimits),
          entries,
        };
      }
      const span = resolveSpan(resolved.entry, needle);
      if (span.error) {
        return {
          success: false,
          error: span.error,
          usage: usageFor(targetKey, entries, resolvedLimits),
          entries,
        };
      }
      const next = entries.slice();
      next[resolved.index] = resolved.entry.replace(needle, normalized.content).trim();
      return commit(targetKey, file, entries, next, {
        message: 'Entry patched.',
        matched_entry: resolved.entry,
      });
    });
  }

  // -- remove -------------------------------------------------------------

  function remove(target, oldText) {
    const targetKey = targetMeta(target) ? target : null;
    if (!targetKey) return invalidTargetResult(target);

    const needle = normalizeOldText(oldText);
    if (!needle) {
      return {
        success: false,
        error:
          "'remove' needs old_text — a short unique substring of the entry to remove. " +
          'Current entries are listed below.',
        ...currentState(targetKey),
      };
    }

    return withWriteLock(targetKey, (file, entries) => {
      const resolved = resolveEntry(entries, needle, 'remove');
      if (resolved.error) {
        return {
          success: false,
          error: resolved.error,
          usage: usageFor(targetKey, entries, resolvedLimits),
          entries,
        };
      }
      const next = entries.slice();
      next.splice(resolved.index, 1);
      return commit(targetKey, file, entries, next, {
        message: 'Entry removed.',
        matched_entry: resolved.entry,
      });
    });
  }

  // -- batch --------------------------------------------------------------

  function batch(target, operations) {
    const targetKey = targetMeta(target) ? target : null;
    if (!targetKey) return invalidTargetResult(target);

    if (!Array.isArray(operations) || operations.length === 0) {
      return {
        success: false,
        error:
          "batch needs 'operations': a non-empty list of {action: add/patch/remove, content?, old_text?}. " +
          'Nothing was written.',
        ...currentState(targetKey),
      };
    }

    const normalizedOperations = [];
    for (let index = 0; index < operations.length; index += 1) {
      const raw = operations[index];
      if (raw && typeof raw === 'object' && raw.target != null && raw.target !== targetKey) {
        return {
          success: false,
          error:
            `Operation ${index + 1} names target '${raw.target}' but the top-level target is ` +
            `'${targetKey}'. One call writes one store; use separate calls. Nothing was written.`,
          ...currentState(targetKey),
        };
      }
      const normalized = normalizeOperation(raw, index);
      if (normalized.error === 'scan') {
        const state = currentState(targetKey);
        return scanRejection(
          normalized.findings,
          state.usage,
          state.entries,
          TARGETS[targetKey].label
        );
      }
      if (normalized.error) {
        return {
          success: false,
          error: normalized.error,
          ...currentState(targetKey),
        };
      }
      normalizedOperations.push(normalized);
    }

    return withWriteLock(targetKey, (file, entries) => {
      const applied = applyOperations(entries, normalizedOperations);
      if (applied.error) {
        return {
          success: false,
          error: applied.error,
          usage: usageFor(targetKey, entries, resolvedLimits),
          entries,
        };
      }
      return commit(targetKey, file, entries, applied.working, {
        message: `Applied ${normalizedOperations.length} operation(s).`,
      });
    });
  }

  // -- snapshot -----------------------------------------------------------

  function snapshot() {
    let memoryEntries = [];
    let userEntries = [];
    try {
      memoryEntries = readEntriesFromFile(fileFor('memory'));
    } catch {}
    try {
      userEntries = readEntriesFromFile(fileFor('user'));
    } catch {}
    return buildSnapshot(memoryEntries, userEntries, resolvedLimits);
  }

  // -- approval helpers ---------------------------------------------------

  /**
   * Describe an operation for an approval UI and pin the full matched entry
   * for destructive ops. `operation` is either a single
   * {action, content?, old_text?} or {action:'batch', operations:[...]}.
   */
  function buildEntry(target, operation) {
    const targetKey = targetMeta(target) ? target : null;
    if (!targetKey) {
      return { summary: '', detail: '', error: invalidTargetResult(target).error };
    }

    const op = operation && typeof operation === 'object' ? operation : {};
    const isBatch = op.action === 'batch' || Array.isArray(op.operations);
    const rawOperations = isBatch
      ? Array.isArray(op.operations)
        ? op.operations
        : []
      : [op];

    if (isBatch && rawOperations.length === 0) {
      return {
        summary: '',
        detail: '',
        error: "batch needs a non-empty 'operations' list.",
        ...currentState(targetKey),
      };
    }

    const normalizedOperations = [];
    for (let index = 0; index < rawOperations.length; index += 1) {
      const raw = rawOperations[index];
      if (raw && typeof raw === 'object' && raw.target != null && raw.target !== targetKey) {
        return {
          summary: '',
          detail: '',
          error:
            `Operation ${index + 1} names target '${raw.target}' but the top-level target is ` +
            `'${targetKey}'. One call writes one store.`,
          ...currentState(targetKey),
        };
      }
      const normalized = normalizeOperation(raw, index);
      if (normalized.error === 'scan') {
        const state = currentState(targetKey);
        const rejected = scanRejection(
          normalized.findings,
          state.usage,
          state.entries,
          TARGETS[targetKey].label
        );
        return {
          summary: '',
          detail: '',
          error: rejected.error,
          findings: normalized.findings,
          ...state,
        };
      }
      if (normalized.error) {
        return { summary: '', detail: '', error: normalized.error, ...currentState(targetKey) };
      }
      normalizedOperations.push(normalized);
    }

    const state = currentState(targetKey);
    const simulated = simulateOperations(state.entries, normalizedOperations);
    if (simulated.error) {
      return { summary: '', detail: '', error: simulated.error, ...state };
    }

    // Pin each destructive op's full matched entry against the simulated
    // intermediate state. Replaying old_text later could otherwise select a
    // newer entry the approver never saw.
    const matchedEntries = new Array(normalizedOperations.length).fill(null);
    const working = state.entries.slice();
    for (let index = 0; index < normalizedOperations.length; index += 1) {
      const normalized = normalizedOperations[index];
      if (normalized.action === 'add') {
        if (!working.includes(normalized.content)) working.push(normalized.content);
        continue;
      }
      const resolved = resolveEntry(working, normalized.old_text, normalized.action);
      if (resolved.error) {
        return { summary: '', detail: '', error: resolved.error, ...state };
      }
      matchedEntries[index] = resolved.entry;
      if (normalized.action === 'remove') working.splice(resolved.index, 1);
      else working[resolved.index] = resolved.entry.replace(normalized.old_text, normalized.content).trim();
    }

    const label = targetKey === 'user' ? 'user profile' : 'memory';
    if (!isBatch) {
      const normalized = normalizedOperations[0];
      if (normalized.action === 'add') {
        return {
          summary: `add to ${label}`,
          detail: normalized.content || '',
          entries: state.entries,
          usage: state.usage,
        };
      }
      if (normalized.action === 'patch') {
        return {
          summary: `patch in ${label}`,
          detail:
            `entry matching: ${normalized.old_text}\n` +
            `span '${normalized.old_text}' becomes: '${normalized.content}' ` +
            '(rest of the entry is kept)\n' +
            `matched entry: ${matchedEntries[0]}`,
          matchedEntry: matchedEntries[0],
          entries: state.entries,
          usage: state.usage,
        };
      }
      return {
        summary: `remove from ${label}`,
        detail: `entry matching: ${normalized.old_text}\nwhole entry to remove: ${matchedEntries[0]}`,
        matchedEntry: matchedEntries[0],
        entries: state.entries,
        usage: state.usage,
      };
    }

    const lines = normalizedOperations.map((normalized, index) => {
      if (normalized.action === 'remove') {
        return `- remove: ${normalized.old_text} (whole entry: ${matchedEntries[index]})`;
      }
      if (normalized.action === 'patch') {
        return (
          `- patch span '${normalized.old_text}' -> '${normalized.content}' ` +
          `(rest of the entry is kept; matched entry: ${matchedEntries[index]})`
        );
      }
      return `- add: ${normalized.content}`;
    });

    return {
      summary: `apply ${normalizedOperations.length} op(s) to ${label}`,
      detail: lines.join('\n'),
      matchedEntries,
      entries: state.entries,
      usage: state.usage,
    };
  }

  /**
   * Replay a staged write. Destructive operations require the pinned
   * `matched_entry` recorded at staging time; if the entry changed (or no
   * longer resolves to exactly one entry), the write is refused.
   */
  function applyStaged(rawPayload) {
    const payload =
      rawPayload && typeof rawPayload === 'object' && rawPayload.payload && typeof rawPayload.payload === 'object'
        ? rawPayload.payload
        : rawPayload;

    if (!payload || typeof payload !== 'object') {
      return { success: false, error: 'Invalid staged memory payload.' };
    }

    const target = payload.target;
    const targetKey = targetMeta(target) ? target : null;
    if (!targetKey) return invalidTargetResult(target);

    const action = payload.action;
    const isBatch = action === 'batch' || Array.isArray(payload.operations);
    const rawOperations = isBatch
      ? Array.isArray(payload.operations)
        ? payload.operations
        : []
      : [{ ...payload, matched_entry: payload.matched_entry }];

    if (isBatch && rawOperations.length === 0) {
      return {
        success: false,
        error: "Staged batch has an empty 'operations' list.",
        ...currentState(targetKey),
      };
    }

    const normalizedOperations = [];
    for (let index = 0; index < rawOperations.length; index += 1) {
      const raw = rawOperations[index];
      if (raw && typeof raw === 'object' && raw.target != null && raw.target !== targetKey) {
        return {
          success: false,
          error: `Staged operation ${index + 1} targets a different store; refusing to apply.`,
          ...currentState(targetKey),
        };
      }
      const normalized = normalizeOperation(raw, index);
      if (normalized.error === 'scan') {
        const state = currentState(targetKey);
        return scanRejection(
          normalized.findings,
          state.usage,
          state.entries,
          TARGETS[targetKey].label
        );
      }
      if (normalized.error) {
        return { success: false, error: normalized.error, ...currentState(targetKey) };
      }
      if (typeof raw.matched_entry === 'string') normalized.matched_entry = raw.matched_entry;
      normalizedOperations.push(normalized);
    }

    return withWriteLock(targetKey, (file, entries) => {
      const destructive = normalizedOperations.some(
        (operation) => operation.action === 'remove' || operation.action === 'patch'
      );
      const applied = applyOperations(entries, normalizedOperations, {
        requirePins: destructive,
      });
      if (applied.error) {
        return {
          success: false,
          error: applied.error,
          usage: usageFor(targetKey, entries, resolvedLimits),
          entries,
        };
      }
      return commit(targetKey, file, entries, applied.working, {
        message: 'Staged write applied.',
      });
    });
  }

  return {
    read,
    add,
    patch,
    remove,
    batch,
    snapshot,
    buildEntry,
    applyStaged,
    // Exposed for diagnostics/tests and for the core snapshot writer.
    memoryDir: dir,
    limits: resolvedLimits,
  };
}

export default createMemoryStore;
