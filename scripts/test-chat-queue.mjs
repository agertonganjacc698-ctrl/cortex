import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canApplyQueueDrop,
  canReorderQueueEntry,
  drainQueue,
  isLocalOnlyQueueText,
  moveQueueEntryByStep,
  reorderQueueEntryToGap,
} from '../src/lib/chatQueue.ts';

const scopeA = { sessionId: 'session-a', profileId: 'profile-1' };
const scopeB = { sessionId: 'session-b', profileId: 'profile-1' };
const scopeOtherProfile = { sessionId: 'session-a', profileId: 'profile-2' };

/** Synthetic queued message carrying every payload field the UI must keep. */
const makeItem = (
  id,
  {
    sessionId = scopeA.sessionId,
    profileId = scopeA.profileId,
    text = `message-${id}`,
    steering,
    attachments,
  } = {}
) => ({
  id,
  sessionId,
  profileId,
  text,
  attachments:
    attachments ??
    [
      {
        id: `attachment-${id}`,
        name: `${id}.txt`,
        size: 12,
        type: 'text/plain',
        content: `payload-${id}`,
      },
    ],
  reasoningLevel: 2,
  thinkingLevel: 'high',
  mentions: [{ id: 'sibling-session', title: 'Sibling window' }],
  createdAt: 1_700_000_000_000,
  ...(steering ? { steering } : {}),
});

const ids = (items) => items.map((item) => item.id);

const snapshot = (itemId, scope = scopeA, epoch = 7) => ({
  itemId,
  scope,
  epoch,
});

test('scoped reorder keeps payload, stable IDs, and other scopes in place', () => {
  const a1 = makeItem('a1');
  const b1 = makeItem('b1', { profileId: 'profile-2' });
  const a2 = makeItem('a2');
  const b2 = makeItem('b2', { profileId: 'profile-2' });
  const a3 = makeItem('a3');
  const items = [a1, b1, a2, b2, a3];

  // Drag a3 to the top gap inside profile-1/session-a.
  const result = reorderQueueEntryToGap(items, 'a3', 0, scopeA);

  assert.equal(result.moved, true);
  assert.deepEqual(ids(result.items), ['a3', 'b1', 'a1', 'b2', 'a2']);
  // Same object references: no payload, IDs, drafts, or actions are rebuilt.
  assert.equal(result.items[0], a3);
  assert.equal(result.items[2], a1);
  assert.equal(result.items[4], a2);
  assert.equal(result.items[0].attachments, a3.attachments);
  assert.deepEqual(result.items[0], a3);
  // Other profiles/sessions keep both absolute position and relative order.
  assert.equal(result.items[1], b1);
  assert.equal(result.items[3], b2);
  // The source array is never mutated.
  assert.deepEqual(ids(items), ['a1', 'b1', 'a2', 'b2', 'a3']);
});

test('reorder gap before or after itself is a no-op', () => {
  const items = [makeItem('a1'), makeItem('a2'), makeItem('a3')];

  for (const gap of [1, 2]) {
    const result = reorderQueueEntryToGap(items, 'a2', gap, scopeA);
    assert.equal(result.moved, false);
    assert.equal(result.reason, 'noop');
    assert.equal(result.items, items);
  }
});

test('reorder rejects items outside the requested profile and conversation', () => {
  const items = [
    makeItem('a1'),
    makeItem('b1', { sessionId: scopeB.sessionId }),
    makeItem('p2', { profileId: scopeOtherProfile.profileId }),
  ];

  for (const id of ['b1', 'p2']) {
    const result = reorderQueueEntryToGap(items, id, 0, scopeA);
    assert.equal(result.moved, false);
    assert.equal(result.reason, 'scope-mismatch');
    assert.equal(result.items, items);
  }
});

test('sending and unknown-delivery rows are not reorderable', () => {
  assert.equal(canReorderQueueEntry(makeItem('normal')), true);
  assert.equal(canReorderQueueEntry(makeItem('sending', { steering: 'sending' })), false);
  assert.equal(
    canReorderQueueEntry(makeItem('unconfirmed', { steering: 'unconfirmed' })),
    false
  );

  const items = [
    makeItem('sending', { steering: 'sending' }),
    makeItem('normal'),
  ];
  const result = reorderQueueEntryToGap(items, 'sending', 1, scopeA);
  assert.equal(result.moved, false);
  assert.equal(result.reason, 'steering');
  assert.equal(result.items, items);

  const step = moveQueueEntryByStep(items, 'sending', 1, scopeA);
  assert.equal(step.moved, false);
  assert.equal(step.reason, 'steering');
});

test('reorder rejects gaps outside the active scope', () => {
  const items = [makeItem('a1'), makeItem('a2')];
  for (const gap of [-1, 3, 1.5, Number.NaN]) {
    const result = reorderQueueEntryToGap(items, 'a1', gap, scopeA);
    assert.equal(result.moved, false, String(gap));
    assert.equal(result.reason, 'out-of-range', String(gap));
    assert.equal(result.items, items);
  }
});

test('keyboard step moves within the active scope and stops at boundaries', () => {
  const a1 = makeItem('a1');
  const b1 = makeItem('b1', { profileId: 'profile-2' });
  const a2 = makeItem('a2');
  const a3 = makeItem('a3');

  const down = moveQueueEntryByStep([a1, b1, a2, a3], 'a2', 1, scopeA);
  assert.equal(down.moved, true);
  assert.deepEqual(ids(down.items), ['a1', 'b1', 'a3', 'a2']);
  assert.equal(down.items[1], b1);

  const up = moveQueueEntryByStep(down.items, 'a3', -1, scopeA);
  assert.equal(up.moved, true);
  assert.deepEqual(ids(up.items), ['a3', 'b1', 'a1', 'a2']);

  const atTop = moveQueueEntryByStep(up.items, 'a3', -1, scopeA);
  assert.equal(atTop.moved, false);
  assert.equal(atTop.reason, 'boundary');
  assert.equal(atTop.items, up.items);

  const atBottom = moveQueueEntryByStep(up.items, 'a2', 1, scopeA);
  assert.equal(atBottom.moved, false);
  assert.equal(atBottom.reason, 'boundary');

  const wrongScope = moveQueueEntryByStep(up.items, 'b1', 1, scopeA);
  assert.equal(wrongScope.moved, false);
  assert.equal(wrongScope.reason, 'scope-mismatch');
});

test('drain dispatches the first scoped item and leaves later ones queued', () => {
  const items = [makeItem('a1'), makeItem('a2'), makeItem('a3')];
  const calls = [];
  const result = drainQueue(items, scopeA, false, (item) => {
    calls.push(item.id);
    return 'dispatched';
  });

  assert.deepEqual(calls, ['a1']);
  assert.deepEqual(ids(result.processed), ['a1']);
  assert.equal(result.dispatched?.id, 'a1');
  assert.deepEqual(ids(result.remaining), ['a2', 'a3']);
  assert.equal(result.remaining[0], items[1]);
});

test('dispatch follows the reordered order when the turn ends', () => {
  const items = [makeItem('a1'), makeItem('a2'), makeItem('a3')];
  const moved = reorderQueueEntryToGap(items, 'a3', 0, scopeA);
  assert.equal(moved.moved, true);

  const calls = [];
  const result = drainQueue(moved.items, scopeA, false, (item) => {
    calls.push(item.id);
    return 'dispatched';
  });

  assert.deepEqual(calls, ['a3']);
  assert.deepEqual(ids(result.remaining), ['a1', 'a2']);
});

test('drain uses queue order and never crosses profile or conversation scopes', () => {
  const otherProfile = makeItem('p2-first', { profileId: 'profile-2' });
  const a1 = makeItem('a1');
  const otherSession = makeItem('b1', { sessionId: 'session-b' });
  const a2 = makeItem('a2');
  const items = [otherProfile, a1, otherSession, a2];
  const calls = [];

  const result = drainQueue(items, scopeA, false, (item) => {
    calls.push(item.id);
    return 'dispatched';
  });

  assert.deepEqual(calls, ['a1']);
  assert.deepEqual(ids(result.remaining), ['p2-first', 'b1', 'a2']);
  assert.equal(result.remaining[0], otherProfile);
  assert.equal(result.remaining[2], a2);
});

test('local-only and malformed rows do not stall later messages', () => {
  const bot = makeItem('bot', { text: '/bot' });
  const invalid = makeItem('invalid', { text: '/目标' });
  const normal = makeItem('normal', { text: 'continue the work' });
  const later = makeItem('later', { text: 'one more' });
  const calls = [];
  const outcomes = {
    bot: 'consumed',
    invalid: 'invalid',
    normal: 'dispatched',
    later: 'dispatched',
  };

  const result = drainQueue([bot, invalid, normal, later], scopeA, false, (item) => {
    calls.push(item.id);
    return outcomes[item.id];
  });

  assert.deepEqual(calls, ['bot', 'invalid', 'normal']);
  assert.deepEqual(ids(result.processed), ['bot', 'invalid', 'normal']);
  assert.equal(result.dispatched?.id, 'normal');
  assert.deepEqual(ids(result.remaining), ['later']);
});

test('drain consumes every malformed row without looping or duplicating IDs', () => {
  const items = [makeItem('bad-1'), makeItem('bad-2'), makeItem('bad-3')];
  const calls = [];
  const result = drainQueue(items, scopeA, false, (item) => {
    calls.push(item.id);
    return 'invalid';
  });

  assert.deepEqual(calls, ['bad-1', 'bad-2', 'bad-3']);
  assert.deepEqual(new Set(calls).size, 3);
  assert.equal(result.dispatched, null);
  assert.deepEqual(result.remaining, []);
});

test('unknown-delivery rows are preserved and never auto-replayed', () => {
  const unconfirmed = makeItem('unconfirmed', { steering: 'unconfirmed' });
  const sending = makeItem('sending', { steering: 'sending' });
  const normal = makeItem('normal');
  const calls = [];

  const result = drainQueue([unconfirmed, sending, normal], scopeA, false, (item) => {
    calls.push(item.id);
    return 'dispatched';
  });

  assert.deepEqual(calls, ['normal']);
  assert.deepEqual(ids(result.remaining), ['unconfirmed', 'sending']);
  assert.equal(result.remaining[0], unconfirmed);
  assert.equal(result.remaining[1], sending);

  // A later drain pass must still refuse to replay the unknown-delivery row.
  const replayCalls = [];
  const replay = drainQueue(result.remaining, scopeA, false, (item) => {
    replayCalls.push(item.id);
    return 'dispatched';
  });
  assert.deepEqual(replayCalls, []);
  assert.deepEqual(ids(replay.remaining), ['unconfirmed', 'sending']);
});

test('drain does nothing while the current turn is still streaming', () => {
  const items = [makeItem('a1'), makeItem('a2')];
  let calls = 0;
  const result = drainQueue(items, scopeA, true, () => {
    calls += 1;
    return 'dispatched';
  });

  assert.equal(calls, 0);
  assert.deepEqual(result.processed, []);
  assert.deepEqual(ids(result.remaining), ['a1', 'a2']);
});

test('local-only /bot classification requires a command boundary', () => {
  for (const value of ['/bot', '/BOT', '  /bot  ', '/bot\tlist', '/bot open']) {
    assert.equal(isLocalOnlyQueueText(value), true, value);
  }
  for (const value of ['/botany', '/botx', '/目标', 'please /bot', '']) {
    assert.equal(isLocalOnlyQueueText(value), false, value);
  }
});

test('stale drag drops are rejected across scopes and after the row leaves', () => {
  const a1 = makeItem('a1');
  const items = [a1, makeItem('a2')];

  assert.equal(
    canApplyQueueDrop(items, snapshot('a1'), { scope: scopeA, epoch: 7 }),
    'ok'
  );
  assert.equal(
    canApplyQueueDrop(items, snapshot('a1'), { scope: scopeA, epoch: 8 }),
    'scope-changed'
  );
  assert.equal(
    canApplyQueueDrop(items, snapshot('a1'), { scope: scopeB, epoch: 7 }),
    'scope-changed'
  );
  assert.equal(
    canApplyQueueDrop(items, snapshot('a1'), { scope: scopeOtherProfile, epoch: 7 }),
    'scope-changed'
  );
  assert.equal(
    canApplyQueueDrop([makeItem('a2')], snapshot('a1'), { scope: scopeA, epoch: 7 }),
    'item-missing'
  );

  const sending = makeItem('a1', { steering: 'sending' });
  assert.equal(
    canApplyQueueDrop([sending], snapshot('a1'), { scope: scopeA, epoch: 7 }),
    'steering'
  );
});
