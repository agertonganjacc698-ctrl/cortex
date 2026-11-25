/**
 * Cortex Cross-Module Trace Context (`docs/ai/TRACE-CONTRACT.md`, T006).
 *
 * Invariants:
 * 1. Opaque short identifiers only (`^[A-Za-z0-9._:-]{1,160}$`) — never store
 *    prompt prose, file paths, or secrets.
 * 2. Additive & backward-compatible — historical records without `trace` load
 *    cleanly as `null`/`undefined`.
 * 3. Trusted server-side propagation — child traces preserve immutable root
 *    `traceId`, `originProfileId`, `originSessionId`, `originMessageId`.
 */

import crypto from 'node:crypto';

const OPAQUE_ID_RE = /^[A-Za-z0-9._:-]{1,160}$/;

function sanitizeOpaqueId(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return OPAQUE_ID_RE.test(trimmed) ? trimmed : '';
}

export function generateTraceId() {
  return `tr_${crypto.randomBytes(6).toString('hex')}`;
}

export function generateAttemptId() {
  return `att_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

/**
 * Normalize an incoming or persisted `CortexTraceMeta` object.
 * Returns `null` when neither `raw` nor `fallback` yields a valid `traceId`
 * and `originProfileId` (so callers can omit `trace` on legacy records).
 */
export function normalizeTraceMeta(raw, fallback = null) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const fb = fallback && typeof fallback === 'object' && !Array.isArray(fallback) ? fallback : {};

  const traceId = sanitizeOpaqueId(src.traceId) || sanitizeOpaqueId(fb.traceId);
  const originProfileId =
    sanitizeOpaqueId(src.originProfileId) || sanitizeOpaqueId(fb.originProfileId);

  if (!traceId || !originProfileId) return null;

  const originSessionId =
    sanitizeOpaqueId(src.originSessionId) || sanitizeOpaqueId(fb.originSessionId);
  const originMessageId =
    sanitizeOpaqueId(src.originMessageId) || sanitizeOpaqueId(fb.originMessageId);
  const parentTaskId =
    sanitizeOpaqueId(src.parentTaskId) || sanitizeOpaqueId(fb.parentTaskId);
  const attemptId =
    sanitizeOpaqueId(src.attemptId) || sanitizeOpaqueId(fb.attemptId);

  return {
    traceId,
    originProfileId,
    ...(originSessionId ? { originSessionId } : {}),
    ...(originMessageId ? { originMessageId } : {}),
    ...(parentTaskId ? { parentTaskId } : {}),
    ...(attemptId ? { attemptId } : {}),
  };
}

/**
 * Derive a child trace for a delegated handoff, subtask, or retry attempt.
 * Root identity (`traceId`, `originProfileId`, `originSessionId`, `originMessageId`)
 * is strictly inherited and cannot be spoofed by child overrides.
 */
export function createChildTrace(parentTrace, { parentTaskId = '', attemptId = '' } = {}) {
  const parent = normalizeTraceMeta(parentTrace);
  if (!parent) return null;
  const nextParent = sanitizeOpaqueId(parentTaskId) || parent.parentTaskId || '';
  const nextAttempt = sanitizeOpaqueId(attemptId) || generateAttemptId();
  return {
    traceId: parent.traceId,
    originProfileId: parent.originProfileId,
    ...(parent.originSessionId ? { originSessionId: parent.originSessionId } : {}),
    ...(parent.originMessageId ? { originMessageId: parent.originMessageId } : {}),
    ...(nextParent ? { parentTaskId: nextParent } : {}),
    attemptId: nextAttempt,
  };
}
