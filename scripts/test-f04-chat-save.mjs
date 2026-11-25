import assert from 'node:assert/strict';
import test from 'node:test';
import { loadRuntime } from './live-transport-harness.mjs';

const runtime = await loadRuntime();
const { createChatSaveQueue } = await import('../src/lib/chatSaveQueue.ts');
const { useChatSaveStatus } = await import('../src/lib/chatSaveStatus.ts');
const chat = await import('../src/store/useChatStore.ts');
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const session = (id, extra = {}) => ({ id, messages: [], ...extra });

test('failed Core save retains snapshot and manual retry confirms it', async () => {
  const seen = [];
  let fail = true;
  const q = createChatSaveQueue(async (value) => { seen.push(value); return new Response('{\"success\":true}', { status: fail ? 500 : 200 }); }, () => {});
  q.seed('a', []);
  q.enqueue('a', [session('one', { futureAuthorization: { allowed: true } })], 'one');
  await q.flush('a');
  assert.equal(q.pending('a').sessions[0].futureAuthorization.allowed, true);
  fail = false;
  q.retry('a');
  await tick();
  assert.equal(q.pending('a'), null);
  assert.equal(seen.length, 2);
});

test('deleting a newly created in-flight session emits a durable tombstone', async () => {
  const sent = [];
  let finishFirst;
  const q = createChatSaveQueue((value) => {
    sent.push(value);
    if (sent.length === 1) return new Promise((resolve) => { finishFirst = resolve; });
    return Promise.resolve(new Response('{\"success\":true}', { status: 200 }));
  }, () => {});
  q.seed('a', []);
  q.enqueue('a', [session('new')], 'new');
  const first = q.flush('a');
  q.enqueue('a', [], null);
  assert.deepEqual(q.pending('a').deletedIds, ['new']);
  finishFirst(new Response('{\"success\":true}', { status: 200 }));
  await first;
  assert.ok(q.pending('a'), 'old response must not confirm newer deletion');
  await q.flush('a');
  assert.deepEqual(sent[1].deletedIds, ['new']);
  assert.equal(q.pending('a'), null);
});

test('profiles keep independent pending snapshots and failures', async () => {
  const sent = [];
  const q = createChatSaveQueue(async (value) => { sent.push(value); return new Response('{\"success\":true}', { status: value.profileId === 'a' ? 503 : 200 }); }, () => {});
  q.enqueue('a', [session('a-only')], 'a-only');
  q.enqueue('b', [session('b-only')], 'b-only');
  await q.flush('a'); await q.flush('b');
  assert.equal(q.pending('a').sessions[0].id, 'a-only');
  assert.equal(q.pending('b'), null);
  assert.deepEqual(sent.map((x) => [x.profileId, x.sessions[0].id]), [['a', 'a-only'], ['b', 'b-only']]);
  // Avoid pending automatic retry timer in this isolated test.
  await q.flush('a'); await q.flush('a');
});

test('local quota failure keeps previous envelope identity, retains data and can retry', () => {
  const storage = window.localStorage;
  storage.setItem('cortex-chat-clean-v4', JSON.stringify({ state: { sessions: [session('old')] }, version: 0, cortexProfileId: 'a' }));
  chat.setChatPersistenceProfile('b');
  const original = storage.setItem;
  storage.setItem = (key, value) => { if (key === 'cortex-chat-clean-v4') throw new Error('quota'); return original(key, value); };
  runtime.chatStore.setState({ sessions: [session('new', { futureField: 'kept' })], activeSessionId: 'new' });
  chat.flushChatStatePersistence();
  assert.equal(chat.storedChatProfileId(), 'a');
  assert.equal(useChatSaveStatus.getState().profiles.b.local, 'failed');
  assert.ok(chat.getPendingLocalSnapshot('b'));
  storage.setItem = original;
  chat.retryLocalChatPersistence('b');
  const saved = JSON.parse(storage.getItem('cortex-chat-clean-v4'));
  assert.equal(saved.cortexProfileId, 'b');
  assert.equal(saved.state.sessions[0].futureField, 'kept');
  assert.equal(useChatSaveStatus.getState().profiles.b.local, 'saved');
  assert.equal(chat.getPendingLocalSnapshot('b'), undefined);
});

test('failed Core snapshot survives A to B to A without crossing profiles', async () => {
  const { initChatPersistence, retryChatSave } = await import('../src/lib/chatPersistence.ts');
  const { useProfileStore } = await import('../src/store/useProfileStore.ts');
  const waitFor = async (predicate) => {
    for (let i = 0; i < 100; i += 1) { if (predicate()) return; await new Promise((r) => setTimeout(r, 15)); }
    assert.fail('timed out waiting for persistence');
  };
  chat.setChatPersistenceProfile('default');
  useProfileStore.setState({ currentProfileId: 'default' });
  let failA = true;
  const puts = [];
  globalThis.fetch = async (url, init = {}) => {
    const address = new URL(String(url));
    if ((init.method || 'GET') === 'GET') {
      const profile = address.searchParams.get('profile');
      return new Response(JSON.stringify({ sessions: [session(profile === 'default' ? 'a' : 'b')], activeSessionId: profile === 'default' ? 'a' : 'b' }));
    }
    const data = JSON.parse(init.body);
    puts.push(data);
    return new Response('{\"success\":true}', { status: data.profile === 'default' && failA ? 503 : 200 });
  };
  initChatPersistence();
  await waitFor(() => runtime.chatStore.getState().sessions.some((item) => item.id === 'a'));
  runtime.chatStore.setState({ sessions: [session('a', { messages: [{ id: 'm', content: 'unsaved A' }] })], activeSessionId: 'a' });
  await waitFor(() => useChatSaveStatus.getState().profiles.default?.core === 'failed');
  useProfileStore.setState({ currentProfileId: 'b' });
  window.dispatchEvent(new CustomEvent('cortex-profile-changed', { detail: { profileId: 'b' } }));
  await waitFor(() => runtime.chatStore.getState().sessions.some((item) => item.id === 'b'));
  assert.ok(!runtime.chatStore.getState().sessions.some((item) => item.id === 'a'));
  useProfileStore.setState({ currentProfileId: 'default' });
  window.dispatchEvent(new CustomEvent('cortex-profile-changed', { detail: { profileId: 'default' } }));
  await waitFor(() => runtime.chatStore.getState().sessions.some((item) => item.messages?.[0]?.content === 'unsaved A'));
  assert.ok(!runtime.chatStore.getState().sessions.some((item) => item.id === 'b'));
  failA = false;
  retryChatSave('default');
  await waitFor(() => useChatSaveStatus.getState().profiles.default?.core === 'saved');
  assert.ok(puts.filter((value) => value.profile === 'default').every((value) => !value.sessions.some((item) => item.id === 'b')));
});

test('saved local deletion intent prevents stale Core session from returning after load', async () => {
  const { useProfileStore } = await import('../src/store/useProfileStore.ts');
  const puts = [];
  window.localStorage.setItem('cortex-chat-clean-v4', JSON.stringify({
    state: { sessions: [], activeSessionId: null }, version: 0,
    cortexProfileId: 'c', cortexDeletedIds: ['deleted-before-restart'],
  }));
  globalThis.fetch = async (_url, init = {}) => {
    if ((init.method || 'GET') === 'GET') return new Response(JSON.stringify({ sessions: [session('deleted-before-restart')], activeSessionId: 'deleted-before-restart' }));
    puts.push(JSON.parse(init.body));
    return new Response('{\"success\":true}', { status: 200 });
  };
  useProfileStore.setState({ currentProfileId: 'c' });
  window.dispatchEvent(new CustomEvent('cortex-profile-changed', { detail: { profileId: 'c' } }));
  for (let i = 0; i < 120 && !puts.some((item) => item.profile === 'c'); i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.ok(puts.some((item) => item.profile === 'c' && item.deletedIds.includes('deleted-before-restart')));
  assert.ok(!runtime.chatStore.getState().sessions.some((item) => item.id === 'deleted-before-restart'));
});

test('A Core failure then B local save still restores A on fresh process', async () => {
  const { spawnSync } = await import('node:child_process');
  const storage = window.localStorage;
  useChatSaveStatus.getState().setChannel('default', 'core', 'failed');
  chat.setChatPersistenceProfile('default');
  runtime.chatStore.setState({ sessions: [session('a-recovery', { messages: [{ content: 'A private draft' }] })], activeSessionId: 'a-recovery' });
  chat.flushChatStatePersistence();
  chat.setChatPersistenceProfile('b');
  runtime.chatStore.setState({ sessions: [session('b-current', { messages: [{ content: 'B private draft' }] })], activeSessionId: 'b-current' });
  chat.flushChatStatePersistence();
  const raw = storage.getItem('cortex-chat-clean-v4');
  const envelope = JSON.parse(raw);
  assert.equal(envelope.cortexProfileId, 'b');
  assert.equal(envelope.cortexProfiles.default.state.sessions[0].id, 'a-recovery');
  assert.equal(envelope.cortexProfiles.b.state.sessions[0].id, 'b-current');
  const result = spawnSync(process.execPath, ['scripts/f04-restart-fixture.mjs'], { input: raw, encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  const restored = JSON.parse(result.stdout.trim().split('\n').at(-1));
  assert.equal(restored[0].id, 'a-recovery');
  assert.equal(restored[0].messages[0].content, 'A private draft');
  assert.ok(!restored.some((item) => item.id === 'b-current'));
});

test('simultaneous local and Core failures retain recoverable content until retry', async () => {
  const { chatSaveRecoveryData, retryChatSave } = await import('../src/lib/chatPersistence.ts');
  const { useProfileStore } = await import('../src/store/useProfileStore.ts');
  useProfileStore.setState({ currentProfileId: 'c' });
  chat.setChatPersistenceProfile('c');
  const storage = window.localStorage;
  const original = storage.setItem;
  storage.setItem = (key, value) => { if (key === 'cortex-chat-clean-v4') throw new Error('quota'); return original(key, value); };
  let fail = true;
  globalThis.fetch = async () => new Response('{\"success\":true}', { status: fail ? 503 : 200 });
  runtime.chatStore.setState({ sessions: [session('dual-failure', { messages: [{ content: 'recover me' }] })], activeSessionId: 'dual-failure' });
  chat.flushChatStatePersistence();
  for (let i = 0; i < 100 && useChatSaveStatus.getState().profiles.c?.core !== 'failed'; i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.equal(useChatSaveStatus.getState().profiles.c.local, 'failed');
  assert.equal(useChatSaveStatus.getState().profiles.c.core, 'failed');
  assert.match(chatSaveRecoveryData('c'), /recover me/);
  storage.setItem = original;
  fail = false;
  retryChatSave('c');
  for (let i = 0; i < 100 && useChatSaveStatus.getState().profiles.c?.core !== 'saved'; i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.equal(useChatSaveStatus.getState().profiles.c.local, 'saved');
  assert.equal(useChatSaveStatus.getState().profiles.c.core, 'saved');
});

test('edits made while a switched profile is loading remain recoverable and merge after GET', async () => {
  const { useProfileStore } = await import('../src/store/useProfileStore.ts');
  const { chatSaveRecoveryData } = await import('../src/lib/chatPersistence.ts');
  let finishGet;
  globalThis.fetch = async (_url, init = {}) => {
    if ((init.method || 'GET') === 'GET') return new Promise((resolve) => { finishGet = resolve; });
    return new Response('{\"success\":true}', { status: 200 });
  };
  useProfileStore.setState({ currentProfileId: 'loading-profile' });
  window.dispatchEvent(new CustomEvent('cortex-profile-changed', { detail: { profileId: 'loading-profile' } }));
  runtime.chatStore.setState({ sessions: [session('loading-draft', { messages: [{ content: 'while loading' }] })], activeSessionId: 'loading-draft' });
  assert.match(chatSaveRecoveryData('loading-profile'), /while loading/);
  assert.equal(useChatSaveStatus.getState().profiles['loading-profile'].volatile, true);
  for (let i = 0; i < 100 && !finishGet; i += 1) await new Promise((r) => setTimeout(r, 5));
  assert.equal(typeof finishGet, 'function');
  finishGet(new Response(JSON.stringify({ sessions: [session('from-disk')], activeSessionId: 'from-disk' }), { status: 200 }));
  for (let i = 0; i < 100 && !runtime.chatStore.getState().sessions.some((item) => item.id === 'from-disk'); i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.ok(runtime.chatStore.getState().sessions.some((item) => item.id === 'loading-draft'));
  assert.ok(runtime.chatStore.getState().sessions.some((item) => item.id === 'from-disk'));
  assert.equal(useChatSaveStatus.getState().profiles['loading-profile'].volatile, false);
});

test('fresh process accepts legacy default cache but rejects a different profile envelope', async () => {
  const { spawnSync } = await import('node:child_process');
  const run = (value) => {
    const result = spawnSync(process.execPath, ['scripts/f04-restart-fixture.mjs'], { input: JSON.stringify(value), encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout.trim().split('\n').at(-1));
  };
  const legacy = run({ state: { sessions: [session('legacy-default')], activeSessionId: 'legacy-default' }, version: 0 });
  assert.equal(legacy[0].id, 'legacy-default');
  const foreign = run({ state: { sessions: [session('other-profile')], activeSessionId: 'other-profile' }, version: 0, cortexProfileId: 'other' });
  assert.ok(!foreign.some((item) => item.id === 'other-profile'));
});

test('protected Bot transcripts never become Work deletion tombstones', async () => {
  const q = createChatSaveQueue(async () => new Response('{\"success\":true}', { status: 200 }), () => {}, (_profile, id) => id.startsWith('bot-'));
  q.seed('default', ['bot-default', 'ordinary']);
  q.enqueue('default', [], null);
  assert.deepEqual(q.pending('default').deletedIds, ['ordinary']);
  await q.flush('default');
});

test('network error and authentication rejection retain pending until recovery', async () => {
  let attempt = 0;
  const statuses = [];
  const queue = createChatSaveQueue(async () => {
    attempt += 1;
    if (attempt === 1) throw new TypeError('offline');
    return new Response('{\"success\":true}', { status: attempt === 2 ? 401 : 200 });
  }, (_profile, state) => statuses.push(state));
  queue.enqueue('default', [session('offline-draft')], 'offline-draft');
  await queue.flush('default');
  assert.equal(queue.pending('default').sessions[0].id, 'offline-draft');
  await queue.flush('default');
  assert.equal(queue.pending('default').sessions[0].id, 'offline-draft');
  queue.retry('default');
  await tick();
  assert.equal(queue.pending('default'), null);
  assert.equal(attempt, 3);
  assert.deepEqual(statuses, ['pending', 'failed', 'failed', 'saved']);
});

test('new edits cannot hide a failure before that channel succeeds', () => {
  const store = useChatSaveStatus.getState();
  store.setChannel('notice', 'local', 'failed');
  store.setChannel('notice', 'local', 'pending');
  store.setChannel('notice', 'core', 'failed');
  store.setChannel('notice', 'core', 'pending');
  assert.deepEqual(useChatSaveStatus.getState().profiles.notice, { local: 'failed', core: 'failed' });
  store.setChannel('notice', 'local', 'saved');
  store.setChannel('notice', 'core', 'saved');
  assert.deepEqual(useChatSaveStatus.getState().profiles.notice, { local: 'saved', core: 'saved' });
});

test('a hung Core PUT is aborted, remains pending, and can be retried', async () => {
  let attempt = 0;
  let firstSignal;
  const statuses = [];
  const queue = createChatSaveQueue((_snapshot, _keepalive, signal) => {
    attempt += 1;
    if (attempt === 1) { firstSignal = signal; return new Promise(() => {}); }
    return Promise.resolve(new Response('{"success":true}', { status: 200 }));
  }, (_profile, state) => statuses.push(state), () => false, 20);
  queue.enqueue('default', [session('hung')], 'hung');
  await queue.flush('default');
  assert.equal(firstSignal.aborted, true);
  assert.equal(queue.pending('default').sessions[0].id, 'hung');
  assert.equal(statuses.at(-1), 'failed');
  queue.retry('default');
  await tick();
  assert.equal(queue.pending('default'), null);
  assert.equal(attempt, 2);
});

test('HTTP 200 without explicit Core success does not confirm a save', async () => {
  let valid = false;
  const queue = createChatSaveQueue(async () => new Response(valid ? '{"success":true}' : '{"success":false}', { status: 200 }), () => {});
  queue.enqueue('default', [session('unconfirmed')], 'unconfirmed');
  await queue.flush('default');
  assert.equal(queue.pending('default').sessions[0].id, 'unconfirmed');
  valid = true;
  queue.retry('default');
  await tick();
  assert.equal(queue.pending('default'), null);
});
