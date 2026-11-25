/**
 * Bot Deterministic Admission Guard & Sleep Catch-Up Queue (T008)
 *
 * Reference parity:
 * - /tmp/ref-sources/dsh-superagent-prototype/src/admission.ts (3-cell admission matrix)
 * - /tmp/ref-sources/dsh-superagent-prototype/src/policy.ts (explicit vs inferred strength, observe mode)
 *
 * Design principles:
 * 1. Zero-LLM deterministic pre-filtering eliminates noise, self-loops, and duplicate webhooks before waking any agent.
 * 2. Admission matrix cleanly separates sender trust (listed) and direct invocation (addressed).
 * 3. Sleep/downtime catch-up coalesces missed ticks per job (default max 1) with idempotency keys and stale expiry,
 *    persisted atomically so laptop sleep or app restart never causes thundering herds or double-runs.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const ADMISSION_OPTIONS = Object.freeze(['ignore', 'inferred', 'explicit']);
export const EVAL_MODES = Object.freeze(['off', 'observe', 'auto']);

export const ADMISSION_DEFAULTS = Object.freeze({
  listedUnaddressed: 'inferred',
  unlistedAddressed: 'ignore',
  unlistedUnaddressed: 'ignore',
});

export const DEFAULT_DEDUPE_WINDOW_MS = 60_000;
export const DEFAULT_MAX_AUDIT_ENTRIES = 100;
export const DEFAULT_MAX_CATCHUP_PER_JOB = 1;
export const DEFAULT_MAX_LATE_MS = 24 * 60 * 60 * 1000;

// Short acks / noise phrases that should never wake an unaddressed Bot
const NOISE_ONLY_PATTERNS = [
  /^(?:ok|okay|k|kk|yes|yep|yeah|no|nope|thx|thanks|ty|np|lol|haha|nice|cool|good|great|done|ack|noted)[.!?\s]*$/i,
  /^(?:好的|好|收到|知道了|谢谢|感谢|明白|嗯|嗯嗯|哦|哈哈|哈哈哈|可以|行|没问题|ok了|辛苦了|加油)[。！!？?\s]*$/u,
  /^[\p{Emoji}\p{Emoji_Presentation}\p{Extended_Pictographic}\s\u200d\ufe0f]+$/u,
];

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function normalizeAdmissionOption(value, fallback) {
  const s = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return ADMISSION_OPTIONS.includes(s) ? s : fallback;
}

export function normalizeAdmissionPolicy(rawPolicy = {}) {
  const src = rawPolicy && typeof rawPolicy === 'object' ? rawPolicy : {};
  const evalModeRaw = typeof src.evalMode === 'string' ? src.evalMode.trim().toLowerCase() : 'auto';
  const evalMode = EVAL_MODES.includes(evalModeRaw) ? evalModeRaw : 'auto';
  const listedSenders = Array.isArray(src.listedSenders)
    ? Array.from(new Set(src.listedSenders.map((v) => String(v || '').trim()).filter(Boolean)))
    : [];
  const selfIds = Array.isArray(src.selfIds)
    ? Array.from(new Set(src.selfIds.map((v) => String(v || '').trim()).filter(Boolean)))
    : [];
  return {
    listedSenders,
    selfIds,
    evalMode,
    dedupeWindowMs:
      Number.isFinite(src.dedupeWindowMs) && src.dedupeWindowMs >= 0
        ? Math.floor(src.dedupeWindowMs)
        : DEFAULT_DEDUPE_WINDOW_MS,
    listedUnaddressed: normalizeAdmissionOption(src.listedUnaddressed, ADMISSION_DEFAULTS.listedUnaddressed),
    unlistedAddressed: normalizeAdmissionOption(src.unlistedAddressed, ADMISSION_DEFAULTS.unlistedAddressed),
    unlistedUnaddressed: normalizeAdmissionOption(src.unlistedUnaddressed, ADMISSION_DEFAULTS.unlistedUnaddressed),
  };
}

export function isDeterministicNoiseText(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return { noisy: true, reason: 'empty_message' };
  for (const pattern of NOISE_ONLY_PATTERNS) {
    if (pattern.test(trimmed)) {
      return { noisy: true, reason: 'low_signal_ack_or_emoji' };
    }
  }
  return { noisy: false, reason: null };
}

export function computeEventFingerprint({ botId = '', channelId = '', senderId = '', text = '' }) {
  const normalized = `${String(botId).trim()}|${String(channelId).trim()}|${String(senderId).trim()}|${String(text).trim().replace(/\s+/g, ' ').toLowerCase()}`;
  return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

function sanitizePreview(text) {
  const cleaned = String(text ?? '')
    .replace(/\s+/g, ' ')
    .replace(/(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9._-]{16,})/gi, '[REDACTED]')
    .trim();
  return cleaned.length > 80 ? `${cleaned.slice(0, 77)}...` : cleaned;
}

/**
 * Evaluate whether an incoming Bot event should be admitted.
 *
 * Returns:
 * - decision: 'accept' | 'would_accept' | 'ignore'
 * - strength: 'explicit' | 'inferred' | 'ignore'
 * - cell: 'listedAddressed' | 'listedUnaddressed' | 'unlistedAddressed' | 'unlistedUnaddressed' | 'prefilter'
 * - reason: machine-readable reason
 * - filtered: boolean (true when blocked by zero-cost deterministic pre-filter)
 * - fingerprint: short SHA-256 event fingerprint
 */
export function evaluateBotAdmission(event = {}, rawPolicy = {}, options = {}) {
  const policy = normalizeAdmissionPolicy(rawPolicy);
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const recentFingerprints = options.recentFingerprints instanceof Map ? options.recentFingerprints : null;

  const botId = String(event.botId ?? '').trim();
  const channelId = String(event.channelId ?? '').trim();
  const senderId = String(event.senderId ?? '').trim();
  const text = String(event.text ?? '');
  const addressed = Boolean(event.addressed);
  const isSelf = Boolean(event.isSelf) || (senderId && policy.selfIds.includes(senderId));
  const fingerprint = computeEventFingerprint({ botId, channelId, senderId, text });

  // 1. Self-loop prevention
  if (isSelf) {
    return {
      decision: 'ignore',
      strength: 'ignore',
      cell: 'prefilter',
      reason: 'self_loop',
      filtered: true,
      fingerprint,
      preview: sanitizePreview(text),
      evaluatedAt: new Date(now).toISOString(),
    };
  }

  // 2. Duplicate event suppression within dedupeWindowMs
  if (recentFingerprints && policy.dedupeWindowMs > 0) {
    const lastSeen = recentFingerprints.get(fingerprint);
    if (Number.isFinite(lastSeen) && now - lastSeen < policy.dedupeWindowMs) {
      return {
        decision: 'ignore',
        strength: 'ignore',
        cell: 'prefilter',
        reason: 'duplicate_within_window',
        filtered: true,
        fingerprint,
        preview: sanitizePreview(text),
        evaluatedAt: new Date(now).toISOString(),
      };
    }
    recentFingerprints.set(fingerprint, now);
    // Prune stale fingerprints to keep memory bounded
    if (recentFingerprints.size > 500) {
      for (const [key, ts] of recentFingerprints.entries()) {
        if (now - ts >= policy.dedupeWindowMs) recentFingerprints.delete(key);
      }
    }
  }

  // 3. Deterministic noise filter (empty always filtered; pure ack/emoji filtered unless explicitly addressed)
  const noise = isDeterministicNoiseText(text);
  if (noise.noisy && (noise.reason === 'empty_message' || !addressed)) {
    return {
      decision: 'ignore',
      strength: 'ignore',
      cell: 'prefilter',
      reason: noise.reason,
      filtered: true,
      fingerprint,
      preview: sanitizePreview(text),
      evaluatedAt: new Date(now).toISOString(),
    };
  }

  // 4. Admission matrix lookup (DSH 3-cell model + listedAddressed explicit)
  const listed = Boolean(event.listed) || (senderId !== '' && policy.listedSenders.includes(senderId));
  let cell;
  let strength;
  if (listed && addressed) {
    cell = 'listedAddressed';
    strength = 'explicit';
  } else if (listed && !addressed) {
    cell = 'listedUnaddressed';
    strength = policy.listedUnaddressed;
  } else if (!listed && addressed) {
    cell = 'unlistedAddressed';
    strength = policy.unlistedAddressed;
  } else {
    cell = 'unlistedUnaddressed';
    strength = policy.unlistedUnaddressed;
  }

  if (strength === 'ignore') {
    return {
      decision: 'ignore',
      strength: 'ignore',
      cell,
      reason: `policy_${cell}_ignore`,
      filtered: false,
      fingerprint,
      preview: sanitizePreview(text),
      evaluatedAt: new Date(now).toISOString(),
    };
  }

  // 5. Eval mode gating for inferred admissions
  if (strength === 'inferred') {
    if (policy.evalMode === 'off') {
      return {
        decision: 'ignore',
        strength: 'ignore',
        cell,
        reason: 'inferred_disabled_by_eval_mode',
        filtered: false,
        fingerprint,
        preview: sanitizePreview(text),
        evaluatedAt: new Date(now).toISOString(),
      };
    }
    if (policy.evalMode === 'observe') {
      return {
        decision: 'would_accept',
        strength: 'inferred',
        cell,
        reason: 'observe_only_inferred',
        filtered: false,
        fingerprint,
        preview: sanitizePreview(text),
        evaluatedAt: new Date(now).toISOString(),
      };
    }
  }

  return {
    decision: 'accept',
    strength,
    cell,
    reason: strength === 'explicit' ? 'explicit_admission' : 'inferred_admission',
    filtered: false,
    fingerprint,
    preview: sanitizePreview(text),
    evaluatedAt: new Date(now).toISOString(),
  };
}

/**
 * Durable per-profile Bot admission store (bounded audit ring + dedupe cache).
 */
export function createBotAdmissionStore({ stateDir, maxAuditEntries = DEFAULT_MAX_AUDIT_ENTRIES } = {}) {
  const filePath = stateDir ? path.join(stateDir, 'bots', 'admission-audit.json') : null;
  const recentFingerprints = new Map();

  function load() {
    if (!filePath) return { entries: [], policy: normalizeAdmissionPolicy() };
    const raw = readJsonSafe(filePath, { entries: [], policy: {} });
    return {
      entries: Array.isArray(raw.entries) ? raw.entries : [],
      policy: normalizeAdmissionPolicy(raw.policy),
    };
  }

  function save(state) {
    if (!filePath) return;
    atomicWriteJson(filePath, state);
  }

  return {
    getPolicy() {
      return load().policy;
    },
    setPolicy(patch = {}) {
      const state = load();
      state.policy = normalizeAdmissionPolicy({ ...state.policy, ...patch });
      save(state);
      return state.policy;
    },
    evaluateAndRecord(event = {}, policyOverride = null, options = {}) {
      const state = load();
      const effectivePolicy = policyOverride
        ? normalizeAdmissionPolicy({ ...state.policy, ...policyOverride })
        : state.policy;
      const result = evaluateBotAdmission(event, effectivePolicy, {
        ...options,
        recentFingerprints,
      });
      const entry = {
        id: `adm_${crypto.randomBytes(6).toString('hex')}`,
        botId: String(event.botId ?? '').trim() || 'default',
        channelId: String(event.channelId ?? '').trim() || '',
        senderId: String(event.senderId ?? '').trim() || 'anonymous',
        addressed: Boolean(event.addressed),
        ...result,
      };
      state.entries.unshift(entry);
      if (state.entries.length > maxAuditEntries) {
        state.entries = state.entries.slice(0, maxAuditEntries);
      }
      save(state);
      return entry;
    },
    listAudit({ botId = '', limit = 50 } = {}) {
      const state = load();
      const filtered = botId
        ? state.entries.filter((e) => e.botId === botId)
        : state.entries;
      const n = Number.isFinite(limit) && limit > 0 ? Math.min(limit, maxAuditEntries) : 50;
      const entries = filtered.slice(0, n);
      const stats = {
        total: filtered.length,
        accepted: filtered.filter((e) => e.decision === 'accept').length,
        wouldAccept: filtered.filter((e) => e.decision === 'would_accept').length,
        ignored: filtered.filter((e) => e.decision === 'ignore').length,
        prefiltered: filtered.filter((e) => e.filtered).length,
      };
      return { policy: state.policy, stats, entries };
    },
  };
}

/**
 * Sleep / Downtime Catch-Up Queue Store
 *
 * Detects interval-based scheduled jobs missed while the laptop was asleep or app closed.
 * Coalesces multiple missed ticks per job into at most `maxCatchupPerJob` (default 1),
 * discards ticks older than `maxLateMs` (default 24h), and deduplicates via `idempotencyKey`.
 */
export function createCatchupSchedulerStore({ stateDir } = {}) {
  const filePath = stateDir ? path.join(stateDir, 'bots', 'catchup-queue.json') : null;

  function load() {
    if (!filePath) return { queue: [], completedKeys: [], lastScanAt: null };
    const raw = readJsonSafe(filePath, { queue: [], completedKeys: [], lastScanAt: null });
    return {
      queue: Array.isArray(raw.queue) ? raw.queue : [],
      completedKeys: Array.isArray(raw.completedKeys) ? raw.completedKeys : [],
      lastScanAt: raw.lastScanAt || null,
    };
  }

  function save(state) {
    if (!filePath) return;
    // Keep completedKeys bounded to 500 recent keys
    if (state.completedKeys.length > 500) {
      state.completedKeys = state.completedKeys.slice(-500);
    }
    atomicWriteJson(filePath, state);
  }

  function evaluateMissedRuns(jobs = [], options = {}) {
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    const defaultMaxCatchup =
      Number.isFinite(options.maxCatchupPerJob) && options.maxCatchupPerJob >= 1
        ? Math.floor(options.maxCatchupPerJob)
        : DEFAULT_MAX_CATCHUP_PER_JOB;
    const defaultMaxLateMs =
      Number.isFinite(options.maxLateMs) && options.maxLateMs > 0
        ? Math.floor(options.maxLateMs)
        : DEFAULT_MAX_LATE_MS;

    const state = load();
    const knownKeys = new Set([
      ...state.completedKeys,
      ...state.queue.map((item) => item.idempotencyKey),
    ]);

    const enqueued = [];
    const skippedStale = [];
    const coalescedCounts = {};

    for (const job of Array.isArray(jobs) ? jobs : []) {
      if (!job || job.enabled === false) continue;
      const jobId = String(job.id ?? '').trim();
      const intervalMs = Number(job.intervalMs);
      const lastRunAt = Number(job.lastRunAt);
      if (!jobId || !Number.isFinite(intervalMs) || intervalMs <= 0 || !Number.isFinite(lastRunAt)) {
        continue;
      }

      const elapsed = now - lastRunAt;
      if (elapsed < intervalMs) continue;

      const missedCount = Math.floor(elapsed / intervalMs);
      if (missedCount <= 0) continue;

      const maxCatchup =
        Number.isFinite(job.maxCatchupPerJob) && job.maxCatchupPerJob >= 1
          ? Math.floor(job.maxCatchupPerJob)
          : defaultMaxCatchup;
      const maxLateMs =
        Number.isFinite(job.maxLateMs) && job.maxLateMs > 0
          ? Math.floor(job.maxLateMs)
          : defaultMaxLateMs;

      // Compute all missed scheduled slots, keep only the most recent `maxCatchup` slots
      const allSlots = [];
      for (let i = 1; i <= missedCount; i += 1) {
        allSlots.push(lastRunAt + i * intervalMs);
      }
      const coalesced = Math.max(0, allSlots.length - maxCatchup);
      if (coalesced > 0) coalescedCounts[jobId] = coalesced;
      const selectedSlots = allSlots.slice(-maxCatchup);

      for (const scheduledFor of selectedSlots) {
        const lateByMs = now - scheduledFor;
        const idempotencyKey = `${jobId}:${scheduledFor}`;
        if (lateByMs > maxLateMs) {
          skippedStale.push({ jobId, scheduledFor, lateByMs, idempotencyKey });
          continue;
        }
        if (knownKeys.has(idempotencyKey)) {
          continue;
        }
        const item = {
          id: `cup_${crypto.randomBytes(6).toString('hex')}`,
          jobId,
          botId: String(job.botId ?? '').trim() || '',
          label: String(job.label ?? jobId).trim(),
          scheduledFor,
          scheduledForIso: new Date(scheduledFor).toISOString(),
          enqueuedAt: new Date(now).toISOString(),
          lateByMs,
          coalescedMissedTicks: coalesced,
          idempotencyKey,
          status: 'queued',
        };
        state.queue.push(item);
        knownKeys.add(idempotencyKey);
        enqueued.push(item);
      }
    }

    state.lastScanAt = new Date(now).toISOString();
    save(state);
    return {
      enqueued,
      skippedStale,
      coalescedCounts,
      pendingCount: state.queue.filter((i) => i.status === 'queued').length,
      lastScanAt: state.lastScanAt,
    };
  }

  function claimNextCatchup({ now = Date.now() } = {}) {
    const state = load();
    const next = state.queue.find((item) => item.status === 'queued');
    if (!next) return null;
    next.status = 'running';
    next.claimedAt = new Date(now).toISOString();
    save(state);
    return { ...next };
  }

  function completeCatchup(id, { ok = true, summary = '', now = Date.now() } = {}) {
    const state = load();
    const idx = state.queue.findIndex((item) => item.id === id);
    if (idx === -1) return null;
    const [item] = state.queue.splice(idx, 1);
    item.status = ok ? 'completed' : 'failed';
    item.completedAt = new Date(now).toISOString();
    item.summary = String(summary || '').slice(0, 300);
    if (!state.completedKeys.includes(item.idempotencyKey)) {
      state.completedKeys.push(item.idempotencyKey);
    }
    save(state);
    return item;
  }

  function listQueue() {
    const state = load();
    return {
      lastScanAt: state.lastScanAt,
      pendingCount: state.queue.filter((i) => i.status === 'queued').length,
      runningCount: state.queue.filter((i) => i.status === 'running').length,
      completedCount: state.completedKeys.length,
      queue: state.queue,
    };
  }

  return {
    evaluateMissedRuns,
    claimNextCatchup,
    completeCatchup,
    listQueue,
  };
}
