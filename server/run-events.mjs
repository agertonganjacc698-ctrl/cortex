/**
 * Real-time, profile- and session-scoped event bus for Plan/Goal runs.
 *
 * Keeps a bounded in-memory ring buffer per run (plus monotonic sequence
 * numbers) so SSE clients can subscribe, reconnect with `afterSeq` without
 * re-triggering execution, and never cross-stream events between sessions or
 * profiles.
 */

const MAX_EVENTS_PER_RUN = 600;
const MAX_TRACKED_RUNS = 80;

export function createRunEventBus() {
  let nextSeq = 0;
  /** @type {Map<string, { runId: string, profileId: string, sessionId: string, updatedAt: number, events: Array<object> }>} */
  const runBuffers = new Map();
  /** @type {Set<{ profileId: string, sessionId: string, runId: string | null, send: (event: object) => void }>} */
  const subscribers = new Set();

  function pruneOldRuns() {
    if (runBuffers.size <= MAX_TRACKED_RUNS) return;
    const ordered = [...runBuffers.values()].sort((a, b) => a.updatedAt - b.updatedAt);
    const excess = ordered.length - MAX_TRACKED_RUNS;
    for (let i = 0; i < excess; i += 1) {
      runBuffers.delete(ordered[i].runId);
    }
  }

  function emit(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const runId = String(raw.runId || '').trim();
    const profileId = String(raw.profileId || 'default').trim() || 'default';
    const sessionId = String(raw.sessionId || '').trim();
    if (!runId) return null;

    const seq = ++nextSeq;
    const event = {
      ...raw,
      seq,
      id: raw.id ? String(raw.id) : `${runId}:${seq}`,
      ts: typeof raw.ts === 'number' ? raw.ts : Date.now(),
      runId,
      profileId,
      sessionId,
    };

    let bucket = runBuffers.get(runId);
    if (!bucket) {
      bucket = { runId, profileId, sessionId, updatedAt: event.ts, events: [] };
      runBuffers.set(runId, bucket);
      pruneOldRuns();
    } else {
      bucket.updatedAt = event.ts;
      if (sessionId) bucket.sessionId = sessionId;
      if (profileId) bucket.profileId = profileId;
    }
    bucket.events.push(event);
    if (bucket.events.length > MAX_EVENTS_PER_RUN) {
      bucket.events.splice(0, bucket.events.length - MAX_EVENTS_PER_RUN);
    }

    for (const sub of subscribers) {
      if (sub.profileId !== profileId) continue;
      if (sub.sessionId && sub.sessionId !== sessionId) continue;
      if (sub.runId && sub.runId !== runId) continue;
      try {
        sub.send(event);
      } catch {
        // A broken SSE listener must never disrupt execution or other clients.
      }
    }
    return event;
  }

  function listSince({ profileId = 'default', sessionId = '', runId = null, afterSeq = 0 } = {}) {
    const targetProfile = String(profileId || 'default');
    const targetSession = String(sessionId || '');
    const targetRunId = runId ? String(runId) : null;
    const floor = Number.isFinite(Number(afterSeq)) ? Number(afterSeq) : 0;
    const collected = [];
    for (const bucket of runBuffers.values()) {
      if (bucket.profileId !== targetProfile) continue;
      if (targetSession && bucket.sessionId !== targetSession) continue;
      if (targetRunId && bucket.runId !== targetRunId) continue;
      for (const evt of bucket.events) {
        if (evt.seq > floor) collected.push(evt);
      }
    }
    collected.sort((a, b) => a.seq - b.seq);
    return collected;
  }

  function subscribe({ profileId = 'default', sessionId = '', runId = null, send }) {
    const entry = {
      profileId: String(profileId || 'default'),
      sessionId: String(sessionId || ''),
      runId: runId ? String(runId) : null,
      send,
    };
    subscribers.add(entry);
    return () => {
      subscribers.delete(entry);
    };
  }

  function currentSeq() {
    return nextSeq;
  }

  return { emit, listSince, subscribe, currentSeq };
}
