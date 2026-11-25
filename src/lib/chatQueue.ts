/**
 * Pure queue mechanics for the composer's "排队消息" panel.
 *
 * Everything here is scoped to one (profileId, sessionId) pair. Reordering
 * only permutes the entries of that scope inside the global queue array; the
 * relative and absolute positions of other scopes never change. No function in
 * this module sends, steers, or mutates an entry, so drag/keyboard handling can
 * stay completely separate from dispatch.
 */

export interface QueueScope {
  sessionId: string;
  profileId: string;
}

/** The minimal shape every queued message exposes to the queue helpers. */
export interface QueueEntry {
  id: string;
  sessionId: string;
  profileId: string;
  text: string;
  /** Set while a current-turn steer is in flight or unacknowledged. */
  steering?: 'sending' | 'unconfirmed';
}

export interface QueueDragSnapshot {
  itemId: string;
  scope: QueueScope;
  /** Profile generation captured at dragstart (A -> B -> A still invalidates). */
  epoch: number;
}

export interface QueueDropContext {
  scope: QueueScope;
  epoch: number;
}

export type QueueDropValidation =
  | 'ok'
  | 'scope-changed'
  | 'item-missing'
  | 'steering';

export type QueueReorderReason =
  | 'not-found'
  | 'scope-mismatch'
  | 'steering'
  | 'out-of-range'
  | 'noop'
  | 'boundary';

export interface QueueReorderResult<T extends QueueEntry> {
  /** New array when moved; the original reference for rejected/no-op calls. */
  items: T[];
  moved: boolean;
  /** Final index inside the active scope (original index when not moved). */
  index: number;
  /** Number of entries in the active scope. */
  count: number;
  reason?: QueueReorderReason;
}

export type QueueDispatchOutcome = 'dispatched' | 'consumed' | 'invalid';

export interface QueueDrainResult<T extends QueueEntry> {
  remaining: T[];
  processed: T[];
  dispatched: T | null;
}

/** `/bot` is local-only: it must never reach the model. */
const BOT_COMMAND_RE = /^\/bot(?:\s|$)/i;

export function isLocalOnlyQueueText(text: string): boolean {
  return BOT_COMMAND_RE.test(text.trim());
}

export function sameQueueScope(entry: QueueEntry, scope: QueueScope): boolean {
  return (
    entry.sessionId === scope.sessionId && entry.profileId === scope.profileId
  );
}

/**
 * Sending/unconfirmed rows are ineligible on purpose: their position is owned
 * by the in-flight steer handshake, and moving them could reorder a later
 * rejection/retry. "停止" continues to stop the turn, not the queue.
 */
export function canReorderQueueEntry(entry: QueueEntry): boolean {
  return !entry.steering;
}

/** First item in this scope, in queue order, that may auto-dispatch. */
export function selectNextQueueEntry<T extends QueueEntry>(
  items: T[],
  scope: QueueScope
): T | undefined {
  return items.find(
    (item) => sameQueueScope(item, scope) && !item.steering
  );
}

function scopedEntries<T extends QueueEntry>(
  items: T[],
  scope: QueueScope
): T[] {
  return items.filter((item) => sameQueueScope(item, scope));
}

function rejected<T extends QueueEntry>(
  items: T[],
  reason: QueueReorderReason,
  index: number,
  count: number
): QueueReorderResult<T> {
  return { items, moved: false, index, count, reason };
}

interface ScopedValidation<T extends QueueEntry> {
  ok: boolean;
  item?: T;
  fromIndex: number;
  count: number;
  reason?: QueueReorderReason;
}

function validateScopedEntry<T extends QueueEntry>(
  items: T[],
  itemId: string,
  scope: QueueScope
): ScopedValidation<T> {
  const scoped = scopedEntries(items, scope);
  const count = scoped.length;
  const item = items.find((entry) => entry.id === itemId);
  if (!item) {
    return { ok: false, fromIndex: -1, count, reason: 'not-found' };
  }
  if (!sameQueueScope(item, scope)) {
    return { ok: false, fromIndex: -1, count, reason: 'scope-mismatch' };
  }
  const fromIndex = scoped.indexOf(item);
  if (fromIndex < 0) {
    return { ok: false, fromIndex: -1, count, reason: 'scope-mismatch' };
  }
  if (!canReorderQueueEntry(item)) {
    return { ok: false, item, fromIndex, count, reason: 'steering' };
  }
  return { ok: true, item, fromIndex, count };
}

/**
 * Move one scoped entry to `destination` (its final index within the scope).
 * Only the slots occupied by this scope are rewritten, so other profiles and
 * conversations keep their exact position and order.
 */
function moveScopedEntry<T extends QueueEntry>(
  items: T[],
  item: T,
  destination: number,
  scope: QueueScope
): T[] {
  const slots: number[] = [];
  for (let index = 0; index < items.length; index += 1) {
    if (sameQueueScope(items[index], scope)) slots.push(index);
  }
  const scopedItems = slots.map((index) => items[index]);
  const fromIndex = scopedItems.indexOf(item);
  if (fromIndex < 0) return items;

  const next = items.slice();
  scopedItems.splice(fromIndex, 1);
  scopedItems.splice(destination, 0, item);
  for (let slot = 0; slot < slots.length; slot += 1) {
    next[slots[slot]] = scopedItems[slot];
  }
  return next;
}

/**
 * Apply a drop at the visual gap `gapIndex` (0..scopeCount). A gap before the
 * dragged row is a no-op, as is the gap immediately after it.
 */
export function reorderQueueEntryToGap<T extends QueueEntry>(
  items: T[],
  itemId: string,
  gapIndex: number,
  scope: QueueScope
): QueueReorderResult<T> {
  const validation = validateScopedEntry(items, itemId, scope);
  if (!validation.ok || !validation.item) {
    return rejected(
      items,
      validation.reason || 'not-found',
      validation.fromIndex,
      validation.count
    );
  }
  const { item, fromIndex, count } = validation;
  if (!Number.isInteger(gapIndex) || gapIndex < 0 || gapIndex > count) {
    return rejected(items, 'out-of-range', fromIndex, count);
  }

  const destination = gapIndex > fromIndex ? gapIndex - 1 : gapIndex;
  if (destination === fromIndex) {
    return rejected(items, 'noop', fromIndex, count);
  }
  return {
    items: moveScopedEntry(items, item, destination, scope),
    moved: true,
    index: destination,
    count,
  };
}

/** Keyboard arrow movement: one slot up/down within the active scope. */
export function moveQueueEntryByStep<T extends QueueEntry>(
  items: T[],
  itemId: string,
  step: number,
  scope: QueueScope
): QueueReorderResult<T> {
  const validation = validateScopedEntry(items, itemId, scope);
  if (!validation.ok || !validation.item) {
    return rejected(
      items,
      validation.reason || 'not-found',
      validation.fromIndex,
      validation.count
    );
  }
  const { item, fromIndex, count } = validation;
  if (!Number.isInteger(step) || step === 0) {
    return rejected(items, 'noop', fromIndex, count);
  }
  const destination = Math.max(0, Math.min(count - 1, fromIndex + step));
  if (destination === fromIndex) {
    return rejected(items, 'boundary', fromIndex, count);
  }
  return {
    items: moveScopedEntry(items, item, destination, scope),
    moved: true,
    index: destination,
    count,
  };
}

/**
 * Validate a drop against the live queue and the scope captured at dragstart.
 * Catches a profile/session switch (including A -> B -> A via the epoch), an
 * item that was auto-sent or deleted mid-drag, and a row whose steer started
 * while it was being dragged.
 */
export function canApplyQueueDrop<T extends QueueEntry>(
  items: T[],
  snapshot: QueueDragSnapshot,
  current: QueueDropContext
): QueueDropValidation {
  if (
    snapshot.scope.sessionId !== current.scope.sessionId ||
    snapshot.scope.profileId !== current.scope.profileId ||
    snapshot.epoch !== current.epoch
  ) {
    return 'scope-changed';
  }
  const item = items.find((entry) => entry.id === snapshot.itemId);
  if (!item) return 'item-missing';
  if (!sameQueueScope(item, snapshot.scope)) return 'scope-changed';
  if (!canReorderQueueEntry(item)) return 'steering';
  return 'ok';
}

/**
 * Drain the head of the active scope. A dispatch that started a real turn
 * ("dispatched") ends the pass so later rows wait for the next turn. Local-only
 * or malformed rows ("consumed"/"invalid") are removed and the loop continues,
 * which is what prevents a `/bot` edit or a blank command from stalling the
 * messages queued after it. Rows with steering state are never selected, so an
 * unacknowledged steer is preserved and never auto-replayed.
 */
export function drainQueue<T extends QueueEntry>(
  items: T[],
  scope: QueueScope,
  isStreaming: boolean,
  dispatch: (item: T) => QueueDispatchOutcome
): QueueDrainResult<T> {
  const remaining = items.slice();
  const processed: T[] = [];
  let dispatched: T | null = null;

  if (isStreaming) {
    return { remaining, processed, dispatched };
  }

  while (true) {
    const next = selectNextQueueEntry(remaining, scope);
    if (!next) break;

    const index = remaining.indexOf(next);
    if (index < 0) break;
    remaining.splice(index, 1);
    processed.push(next);

    const outcome = dispatch(next);
    if (outcome === 'dispatched') {
      dispatched = next;
      break;
    }
    // 'consumed' (local action) and 'invalid' (malformed row) both mean the
    // row is done; keep draining so normal messages behind it still send.
    if (outcome !== 'consumed' && outcome !== 'invalid') break;
  }

  return { remaining, processed, dispatched };
}
