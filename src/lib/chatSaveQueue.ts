import { setChatDeletionIntents } from './chatSaveStatus';
export interface ChatSaveSnapshot {
  profileId: string;
  sessions: any[];
  activeSessionId: string | null;
  deletedIds: string[];
}
type QueueState = {
  generation: number;
  knownIds: Set<string>;
  deleted: Map<string, number>;
  pending: ChatSaveSnapshot | null;
  inFlight: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  retries: number;
};

/** One in-flight PUT per profile; newer snapshots and deletions survive failures. */
export function createChatSaveQueue(
  send: (snapshot: ChatSaveSnapshot, keepalive?: boolean, signal?: AbortSignal) => Promise<Response>,
  status: (profile: string, state: 'pending' | 'saved' | 'failed') => void,
  protectedId: (profile: string, id: string) => boolean = () => false,
  timeoutMs = 8000,
) {
  const queues = new Map<string, QueueState>();
  function get(profile: string): QueueState {
    let q = queues.get(profile);
    if (!q) {
      q = { generation: 0, knownIds: new Set(), deleted: new Map(), pending: null, inFlight: false, timer: null, retries: 0 };
      queues.set(profile, q);
    }
    return q;
  }
  function seed(profile: string, ids: string[]) {
    const q = get(profile);
    if (!q.pending && !q.inFlight) q.knownIds = new Set(ids);
  }
  function schedule(profile: string, delay = 400) {
    const q = get(profile);
    if (q.timer) clearTimeout(q.timer);
    q.timer = setTimeout(() => { q.timer = null; void flush(profile); }, delay);
  }
  function enqueue(profile: string, sessions: any[], activeSessionId: string | null) {
    const q = get(profile);
    const ids = new Set<string>(sessions.map((item) => String(item.id)));
    q.generation += 1;
    for (const id of q.knownIds) if (!ids.has(id) && !protectedId(profile, id)) q.deleted.set(id, q.generation);
    q.knownIds = ids;
    q.pending = { profileId: profile, sessions, activeSessionId, deletedIds: [...q.deleted.keys()] };
    setChatDeletionIntents(profile, q.pending.deletedIds);
    q.retries = 0;
    status(profile, 'pending');
    schedule(profile);
  }
  async function flush(profile: string, keepalive = false): Promise<void> {
    const q = get(profile);
    if (q.timer) { clearTimeout(q.timer); q.timer = null; }
    if (q.inFlight || !q.pending) return;
    const snapshot = q.pending;
    const generation = q.generation;
    q.inFlight = true;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const request = (async () => {
        const response = await send(snapshot, keepalive, controller.signal);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        if (data?.success !== true) throw new Error('Core 未确认保存');
      })();
      await Promise.race([request, new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(new Error('保存超时')), { once: true });
      })]);
      for (const id of snapshot.deletedIds) {
        if ((q.deleted.get(id) ?? Infinity) <= generation) q.deleted.delete(id);
      }
      setChatDeletionIntents(profile, [...q.deleted.keys()]);
      q.retries = 0;
      if (q.generation === generation) {
        q.pending = null;
        status(profile, 'saved');
      } else if (q.pending) {
        q.pending = { ...q.pending, deletedIds: [...q.deleted.keys()] };
        status(profile, 'pending');
      }
    } catch {
      q.retries += 1;
      status(profile, 'failed');
    } finally {
      clearTimeout(timer);
      q.inFlight = false;
      if (q.pending && q.retries < 3) schedule(profile, q.retries ? 1000 * q.retries : 0);
    }
  }
  function retry(profile: string) { const q = get(profile); q.retries = 0; void flush(profile); }
  function pending(profile: string) { return get(profile).pending; }
  function restoreDeletions(profile: string, ids: string[]) {
    const q = get(profile);
    for (const id of ids) if (!protectedId(profile, id) && !q.deleted.has(id)) q.deleted.set(id, q.generation);
    setChatDeletionIntents(profile, [...q.deleted.keys()]);
  }
  return { seed, enqueue, flush, retry, pending, restoreDeletions };
}
