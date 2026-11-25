/**
 * Bot registry and bot-room backend tests.
 *
 * Run: node --test scripts/test-bots.mjs
 *
 * Every test uses fresh mkdtemp roots; the real ~/.cortex is never read or
 * written. The bot-registry tests exercise the independent `bots.json` store
 * (Profiles are sources, not identities). Room tests remain pure/local and use
 * synthetic known-bot verifiers. No model is called. `planRound` is exercised
 * directly as a pure function.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  createProfileRegistry,
  PROFILE_ERROR_CODES,
  DEFAULT_PROFILE_ID,
} from '../server/profiles.mjs';

import {
  createBotStore,
  canonicalChat,
  readBotMetadata,
  writeBotMetadata,
  BotError,
  BOT_ERROR_CODES,
  BOT_CHAT_TITLE,
  BOT_METADATA_FILE,
  BOT_REGISTRY_FILE,
  BOT_REGISTRY_SCHEMA_VERSION,
  MAX_BOT_TITLE_CHARS,
  MAX_BOT_DESCRIPTION_CHARS,
  MAX_BOT_AVATAR_CHARS,
  MAX_BOT_ROLE_PROMPT_CHARS,
} from '../server/bots.mjs';

import {
  createRoomStore,
  planRound,
  parseMentions,
  BotRoomError,
  BOT_ROOM_ERROR_CODES,
  BOT_ROOMS_FILE,
  BOT_ROOMS_LOCK_FILE,
  DEFAULT_ROUND_LIMIT,
  MAX_ROUNDS,
  MAX_MESSAGES_PER_ROUND,
  MAX_MESSAGES_PER_ROOM,
  MAX_MESSAGE_CHARS,
  MAX_ROOM_NAME_CHARS,
  ROOM_MIN_MEMBERS,
  ROOM_MAX_MEMBERS,
} from '../server/bot-rooms.mjs';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const REAL_CORTEX_DIR = path.resolve(os.homedir(), '.cortex');
const KNOWN_BOTS = ['default', 'alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta'];

function makeTempDir(t, prefix) {
  const dir = path.resolve(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  assert.notEqual(dir, REAL_CORTEX_DIR, 'tests must not use the real Cortex home');
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  return dir;
}

function makeClock(start = 1_700_000_000_000) {
  return {
    value: start,
    now() {
      return this.value;
    },
    advance(ms) {
      this.value += ms;
      return this.value;
    },
  };
}

function expectErrorWithCode(fn, code) {
  let caught;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof Error, `expected an error with code ${code}, got no error`);
  assert.equal(caught.code, code, `expected ${code}, got ${caught.code}: ${caught.message}`);
  return caught;
}

function tmpFilesIn(dir) {
  return fs.readdirSync(dir).filter((name) => name.includes('.tmp'));
}

function setupBots(t) {
  const root = makeTempDir(t, 'cortex-bots-test-');
  const registry = createProfileRegistry({ rootDir: root });
  const clock = makeClock();
  const store = createBotStore({ profileRegistry: registry, now: () => clock.value });
  return {
    root,
    registry,
    clock,
    store,
    registryFile: path.join(root, BOT_REGISTRY_FILE),
  };
}

function readRegistryFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeConversations(profile, sessions) {
  fs.mkdirSync(profile.stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(profile.stateDir, 'conversations.json'),
    JSON.stringify({ sessions, activeSessionId: sessions[0]?.id ?? null })
  );
}

function setupRooms(t, overrides = {}) {
  const dir = makeTempDir(t, 'cortex-bot-rooms-test-');
  const clock = makeClock();
  const store = createRoomStore({
    stateDir: dir,
    profileId: 'alpha',
    isKnownBot: (id) => KNOWN_BOTS.includes(id),
    now: () => clock.value,
    lockTimeoutMs: 200,
    lockRetryMs: 5,
    ...overrides,
  });
  return { dir, clock, store, filePath: path.join(dir, BOT_ROOMS_FILE) };
}

function makePlainRoom(overrides = {}) {
  return {
    id: 'room_test',
    name: 'Test Room',
    members: ['alpha', 'beta', 'gamma'],
    messages: [],
    round: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Bots: independent registry identity
// ---------------------------------------------------------------------------

test('a fresh registry contains only the built-in default bot', (t) => {
  const { root, registry, store, registryFile } = setupBots(t);

  const bots = store.listBots();
  assert.equal(bots.length, 1);
  assert.deepEqual(bots[0], {
    id: DEFAULT_PROFILE_ID,
    title: DEFAULT_PROFILE_ID,
    description: '',
    model: null,
    isDefault: true,
    source: { kind: 'profile', profileId: DEFAULT_PROFILE_ID },
    storageProfileId: DEFAULT_PROFILE_ID,
    rolePrompt: '',
    archived: false,
    ready: true,
  });
  assert.equal(Object.hasOwn(bots[0], 'avatar'), false);
  assert.equal(store.existsBot(DEFAULT_PROFILE_ID), true);
  assert.equal(store.existsBot('missing'), false);
  assert.equal(store.existsBot('Bad Bot'), false);
  expectErrorWithCode(() => store.getBot('missing'), BOT_ERROR_CODES.BOT_NOT_FOUND);
  assert.equal(store.stateDirFor(DEFAULT_PROFILE_ID), path.resolve(root));

  const raw = readRegistryFile(registryFile);
  assert.equal(raw.schemaVersion, BOT_REGISTRY_SCHEMA_VERSION);
  assert.deepEqual(raw.bots.map((bot) => bot.id), [DEFAULT_PROFILE_ID]);
  assert.deepEqual(tmpFilesIn(root), []);

  // A Profile created later is not adopted by an already-initialised registry.
  registry.create({ id: 'fresh', description: 'A bare profile' });
  assert.deepEqual(store.listBots().map((bot) => bot.id), [DEFAULT_PROFILE_ID]);
  assert.equal(store.existsBot('fresh'), false);
  assert.equal(
    fs.existsSync(path.join(registry.resolve('fresh').home, BOT_METADATA_FILE)),
    false
  );
  assert.equal(registry.exists('fresh'), true);
  assert.equal(store.stateDirFor('fresh'), registry.resolve('fresh').stateDir);
  expectErrorWithCode(
    () => store.stateDirFor('missing'),
    PROFILE_ERROR_CODES.PROFILE_NOT_FOUND
  );

  // A second store on the same file sees the same one-time snapshot.
  const reopened = createBotStore({ profileRegistry: registry });
  assert.deepEqual(reopened.listBots().map((bot) => bot.id), [DEFAULT_PROFILE_ID]);
  assert.equal(fs.existsSync(path.join(root, 'profiles', 'default')), false);
});

test('one Profile can back multiple distinct bots', (t) => {
  const { root, registry, store } = setupBots(t);
  registry.create({ id: 'alpha', description: 'Alpha profile', model: 'profile-model' });

  store.listBots(); // initialise before creating identities
  const writer = store.createBot({
    id: 'writer',
    title: '  Writer  ',
    description: 'Writes things',
    model: 'model-a',
    rolePrompt: 'Be concise.',
    source: { kind: 'profile', profileId: 'alpha' },
  });
  const reviewer = store.createBot({
    id: 'reviewer',
    title: 'Reviewer',
    model: { modelId: 'model-b' },
    source: { kind: 'profile', profileId: 'alpha' },
  });

  assert.equal(writer.id, 'writer');
  assert.equal(writer.title, 'Writer');
  assert.equal(writer.description, 'Writes things');
  assert.equal(writer.model, 'model-a');
  assert.equal(writer.rolePrompt, 'Be concise.');
  assert.deepEqual(writer.source, { kind: 'profile', profileId: 'alpha' });
  assert.equal(writer.storageProfileId, 'alpha');
  assert.equal(writer.isDefault, false);
  assert.equal(writer.archived, false);
  assert.equal(writer.ready, true);
  assert.deepEqual(reviewer.source, writer.source);
  assert.equal(reviewer.storageProfileId, 'alpha');
  assert.equal(reviewer.title, 'Reviewer');
  assert.deepEqual(reviewer.model, { modelId: 'model-b' });

  assert.deepEqual(
    store.listBots().map((bot) => bot.id),
    [DEFAULT_PROFILE_ID, 'writer', 'reviewer']
  );
  assert.equal(registry.list().filter((profile) => profile.id === 'alpha').length, 1);
  assert.equal(registry.exists('writer'), false);
  assert.equal(registry.exists('reviewer'), false);
  assert.equal(fs.existsSync(path.join(root, 'profiles', 'writer')), false);

  const updated = store.updateBot('writer', {
    title: 'Lead Writer',
    rolePrompt: 'R'.repeat(MAX_BOT_ROLE_PROMPT_CHARS + 10),
  });
  assert.equal(updated.title, 'Lead Writer');
  assert.equal(updated.rolePrompt.length, MAX_BOT_ROLE_PROMPT_CHARS);
  assert.equal(store.getBot('reviewer').title, 'Reviewer');
  assert.equal(store.getBot('reviewer').rolePrompt, '');
  assert.deepEqual(updated.source, { kind: 'profile', profileId: 'alpha' });
  assert.equal(updated.storageProfileId, 'alpha');
  expectErrorWithCode(
    () =>
      store.createBot({
        id: 'writer',
        source: { kind: 'profile', profileId: 'alpha' },
      }),
    BOT_ERROR_CODES.BOT_EXISTS
  );
});

test('update keeps source/storage immutable and remove archives without deleting state', (t) => {
  const { registry, store } = setupBots(t);
  registry.create({ id: 'alpha' });
  registry.create({ id: 'beta' });
  store.listBots();
  store.createBot({
    id: 'keeper',
    title: 'Keeper',
    source: { kind: 'profile', profileId: 'alpha' },
  });

  expectErrorWithCode(
    () => store.updateBot('keeper', { source: { kind: 'profile', profileId: 'beta' } }),
    BOT_ERROR_CODES.IMMUTABLE_FIELD
  );
  expectErrorWithCode(
    () => store.updateBot('keeper', { storageProfileId: 'beta' }),
    BOT_ERROR_CODES.IMMUTABLE_FIELD
  );
  expectErrorWithCode(
    () => store.updateBot('keeper', { isDefault: true }),
    BOT_ERROR_CODES.IMMUTABLE_FIELD
  );

  const alpha = registry.resolve('alpha');
  const chatFile = path.join(alpha.stateDir, 'conversations.json');
  fs.writeFileSync(
    chatFile,
    JSON.stringify({ sessions: [{ id: 'bot-keeper', messages: [{ id: 'm1' }] }] })
  );
  const metaFile = path.join(alpha.home, BOT_METADATA_FILE);
  fs.writeFileSync(metaFile, '{"title":"Legacy"}');

  expectErrorWithCode(
    () => store.removeBot('keeper', { confirm: 'other' }),
    BOT_ERROR_CODES.CONFIRMATION_REQUIRED
  );
  assert.equal(store.removeBot('keeper', { confirm: 'keeper' }), true);
  assert.equal(registry.exists('alpha'), true);
  assert.equal(fs.existsSync(metaFile), true);
  assert.equal(fs.readFileSync(chatFile, 'utf8').includes('bot-keeper'), true);
  assert.equal(store.existsBot('keeper'), false);
  assert.equal(store.getBot('keeper').archived, true);
  assert.equal(store.getBot('keeper').ready, false);
  assert.deepEqual(
    store.listBots().map((bot) => bot.id),
    [DEFAULT_PROFILE_ID, 'keeper']
  );
  expectErrorWithCode(
    () => store.removeBot('missing', { confirm: 'missing' }),
    BOT_ERROR_CODES.BOT_NOT_FOUND
  );

  const restored = store.updateBot('keeper', { archived: false });
  assert.equal(restored.archived, false);
  assert.equal(restored.ready, true);
  assert.equal(store.existsBot('keeper'), true);

  // The built-in default can be archived, but never removed or recreated.
  assert.equal(store.removeBot(DEFAULT_PROFILE_ID, { confirm: DEFAULT_PROFILE_ID }), true);
  assert.equal(store.getBot(DEFAULT_PROFILE_ID).archived, true);
  assert.equal(store.existsBot(DEFAULT_PROFILE_ID), false);
  assert.equal(registry.exists(DEFAULT_PROFILE_ID), true);
  expectErrorWithCode(
    () =>
      store.createBot({
        id: DEFAULT_PROFILE_ID,
        source: { kind: 'profile', profileId: DEFAULT_PROFILE_ID },
      }),
    PROFILE_ERROR_CODES.DEFAULT_PROFILE_IMMUTABLE
  );
});

test('purgeArchivedBotsForProfile drops only archived storage owners and can roll back', (t) => {
  const { registry, store, registryFile } = setupBots(t);
  registry.create({ id: 'alpha' });
  registry.create({ id: 'beta' });
  store.listBots();
  store.createBot({
    id: 'alpha-live',
    title: 'Alpha Live',
    source: { kind: 'profile', profileId: 'alpha' },
  });
  store.createBot({
    id: 'alpha-archived',
    title: 'Alpha Archived',
    source: { kind: 'profile', profileId: 'alpha' },
  });
  store.createBot({
    id: 'beta-archived',
    title: 'Beta Archived',
    source: { kind: 'profile', profileId: 'beta' },
  });
  store.removeBot('alpha-archived', { confirm: 'alpha-archived' });
  store.removeBot('beta-archived', { confirm: 'beta-archived' });

  // Live identities are always reported, never silently purged.
  const alphaNoArchivedLive = store.purgeArchivedBotsForProfile('alpha');
  assert.deepEqual(alphaNoArchivedLive.removed, [
    { id: 'alpha-archived', title: 'Alpha Archived', archived: true },
  ]);
  assert.deepEqual(alphaNoArchivedLive.live, [{ id: 'alpha-live', title: 'Alpha Live' }]);
  assert.deepEqual(
    store.listBots().map((bot) => bot.id).sort(),
    [DEFAULT_PROFILE_ID, 'alpha-live', 'beta-archived'].sort()
  );

  // Rollback restores the exact registry so a failed Profile removal does not
  // destroy the archived identities.
  alphaNoArchivedLive.restore();
  assert.deepEqual(
    store.listBots().map((bot) => bot.id).sort(),
    [DEFAULT_PROFILE_ID, 'alpha-archived', 'alpha-live', 'beta-archived'].sort()
  );
  assert.doesNotThrow(() => JSON.parse(fs.readFileSync(registryFile, 'utf8')));

  // Other Profiles' archived identities are not touched.
  const beta = store.purgeArchivedBotsForProfile('beta');
  assert.deepEqual(beta.removed.map((bot) => bot.id), ['beta-archived']);
  assert.deepEqual(
    store.listBots().map((bot) => bot.id).sort(),
    [DEFAULT_PROFILE_ID, 'alpha-archived', 'alpha-live'].sort()
  );

  // A profile with no archived identities is a no-op and has nothing to
  // restore.
  const none = store.purgeArchivedBotsForProfile('missing-profile');
  assert.deepEqual(none.removed, []);
  assert.equal(none.restore, null);

  // Live-only storage owners are never purged.
  const liveOnly = store.purgeArchivedBotsForProfile('alpha');
  assert.deepEqual(liveOnly.removed.map((bot) => bot.id), ['alpha-archived']);
  assert.deepEqual(liveOnly.live.map((bot) => bot.id), ['alpha-live']);

  expectErrorWithCode(
    () => store.purgeArchivedBotsForProfile('Bad Profile'),
    BOT_ERROR_CODES.INVALID_ARGUMENT
  );
});

test('deleting and restoring a Profile is independent of its bot identities', (t) => {
  const { registry, store } = setupBots(t);
  registry.create({ id: 'alpha' });
  store.listBots();
  store.createBot({
    id: 'survivor',
    title: 'Survivor',
    source: { kind: 'profile', profileId: 'alpha' },
  });

  registry.remove('alpha', { confirm: 'alpha' });
  assert.equal(registry.exists('alpha'), false);
  const deleted = store.getBot('survivor');
  assert.equal(deleted.archived, false);
  assert.equal(deleted.ready, false);
  assert.equal(deleted.source.profileId, 'alpha');
  assert.equal(store.existsBot('survivor'), true);
  assert.deepEqual(
    store.listBots().map((bot) => bot.id),
    [DEFAULT_PROFILE_ID, 'survivor']
  );

  registry.create({ id: 'alpha' });
  const restored = store.getBot('survivor');
  assert.equal(restored.ready, true);
  assert.equal(restored.title, 'Survivor');
  assert.equal(restored.source.profileId, 'alpha');
});

// ---------------------------------------------------------------------------
// Bots: sources / migration / registry persistence
// ---------------------------------------------------------------------------

test('createBot validates explicit sources and unsupported refs stay readable', (t) => {
  const { registry, store, registryFile } = setupBots(t);
  registry.create({ id: 'alpha' });
  store.listBots();
  const before = fs.readFileSync(registryFile, 'utf8');

  expectErrorWithCode(
    () => store.createBot({ id: 'no-source' }),
    BOT_ERROR_CODES.INVALID_ARGUMENT
  );
  expectErrorWithCode(
    () => store.createBot({ id: 'bad-kind', source: { kind: 'magic' } }),
    BOT_ERROR_CODES.INVALID_ARGUMENT
  );
  expectErrorWithCode(
    () =>
      store.createBot({
        id: 'gone',
        source: { kind: 'profile', profileId: 'missing' },
      }),
    BOT_ERROR_CODES.SOURCE_NOT_FOUND
  );
  expectErrorWithCode(
    () =>
      store.createBot({
        id: 'bad-id',
        source: { kind: 'profile', profileId: 'Bad Id' },
      }),
    PROFILE_ERROR_CODES.INVALID_PROFILE_ID
  );
  expectErrorWithCode(
    () =>
      store.createBot({
        id: 'no-owner',
        source: { kind: 'external', agentId: 'conn' },
      }),
    BOT_ERROR_CODES.INVALID_ARGUMENT
  );
  expectErrorWithCode(
    () =>
      store.createBot({
        id: 'bad-owner',
        source: { kind: 'external', agentId: 'conn' },
        ownerProfileId: 'missing',
      }),
    BOT_ERROR_CODES.SOURCE_NOT_FOUND
  );
  assert.equal(
    fs.readFileSync(registryFile, 'utf8'),
    before,
    'failed creates leave the registry intact'
  );

  const connected = createBotStore({
    profileRegistry: registry,
    canUseConnection: (agentId) => agentId === 'conn',
  });
  expectErrorWithCode(
    () =>
      connected.createBot({
        id: 'rejected',
        source: { kind: 'external', agentId: 'offline' },
        ownerProfileId: 'alpha',
      }),
    BOT_ERROR_CODES.SOURCE_NOT_FOUND
  );

  const external = connected.createBot({
    id: 'external-bot',
    title: 'External',
    source: { kind: 'external', agentId: 'conn' },
    ownerProfileId: 'alpha',
    model: 'model-e',
  });
  assert.deepEqual(external.source, { kind: 'external', agentId: 'conn' });
  assert.equal(external.storageProfileId, 'alpha');
  assert.equal(external.ready, true);

  // The same connection and owner can back another unique identity.
  const second = connected.createBot({
    id: 'external-bot-2',
    source: { kind: 'external', agentId: 'conn' },
    ownerProfileId: 'alpha',
  });
  assert.deepEqual(second.source, external.source);
  assert.equal(second.storageProfileId, 'alpha');

  // A store that cannot verify the connection still reads the identity.
  const unverified = createBotStore({ profileRegistry: registry });
  const read = unverified.getBot('external-bot');
  assert.deepEqual(read.source, { kind: 'external', agentId: 'conn' });
  assert.equal(read.ready, false);
  assert.equal(unverified.existsBot('external-bot'), true);

  const offline = createBotStore({
    profileRegistry: registry,
    canUseConnection: () => false,
  });
  assert.equal(offline.getBot('external-bot').ready, false);
  assert.equal(
    offline.listBots().some((bot) => bot.id === 'external-bot'),
    true
  );
});

test('legacy migration is explicit, preserves metadata, and runs once', (t) => {
  const root = makeTempDir(t, 'cortex-bots-migration-test-');
  const registry = createProfileRegistry({ rootDir: root });

  const alphaCtx = registry.create({
    id: 'alpha',
    description: 'Alpha profile',
    model: 'alpha-model',
  });
  registry.create({ id: 'beta' });
  registry.create({ id: 'gamma' });
  registry.create({ id: 'delta' });
  registry.create({ id: 'epsilon' });

  const validPng = `data:image/png;base64,${'A'.repeat(64)}`;
  fs.writeFileSync(
    path.join(alphaCtx.home, BOT_METADATA_FILE),
    JSON.stringify({
      schemaVersion: 1,
      title: 'Legacy Alpha',
      description: 'Legacy description',
      avatar: validPng,
      rolePrompt: 'Act as alpha.',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
    })
  );

  writeConversations(registry.resolve('beta'), [
    {
      id: 'bot-beta',
      title: BOT_CHAT_TITLE,
      messages: [{ id: 'beta-1', role: 'user', content: 'hello' }],
    },
  ]);

  // An empty canonical chat is not "used" and must not create a bot.
  writeConversations(registry.resolve('delta'), [
    { id: 'bot-delta', title: BOT_CHAT_TITLE, messages: [] },
  ]);

  fs.writeFileSync(
    path.join(root, BOT_METADATA_FILE),
    JSON.stringify({
      schemaVersion: 1,
      title: 'Home Bot',
      description: 'Default description',
    })
  );

  let membershipCalls = 0;
  const store = createBotStore({
    profileRegistry: registry,
    getLegacyRoomMemberIds: () => {
      membershipCalls += 1;
      return new Set(['gamma', 'ghost']);
    },
    now: () => 1_700_000_000_000,
  });
  const bots = store.listBots();
  assert.deepEqual(
    bots.map((bot) => bot.id),
    ['default', 'alpha', 'beta', 'gamma', 'ghost']
  );
  assert.equal(membershipCalls, 1);

  const byId = new Map(bots.map((bot) => [bot.id, bot]));
  assert.equal(byId.get('default').title, 'Home Bot');
  assert.equal(byId.get('default').description, 'Default description');
  assert.equal(byId.get('default').isDefault, true);

  const alpha = byId.get('alpha');
  assert.equal(alpha.title, 'Legacy Alpha');
  assert.equal(alpha.description, 'Legacy description');
  assert.equal(alpha.avatar, validPng);
  assert.equal(alpha.rolePrompt, 'Act as alpha.');
  assert.equal(alpha.model, 'alpha-model');
  assert.deepEqual(alpha.source, { kind: 'profile', profileId: 'alpha' });
  assert.equal(alpha.storageProfileId, 'alpha');
  assert.equal(alpha.ready, true);

  assert.equal(byId.get('beta').title, 'beta');
  assert.equal(byId.get('beta').ready, true);
  assert.equal(byId.get('gamma').title, 'gamma');
  // A membership-only identity keeps its unsupported source readable.
  assert.equal(byId.get('ghost').ready, false);
  assert.equal(byId.get('ghost').archived, false);
  assert.deepEqual(byId.get('ghost').source, { kind: 'profile', profileId: 'ghost' });
  assert.equal(byId.get('ghost').storageProfileId, 'ghost');
  assert.equal(store.existsBot('ghost'), true);
  assert.equal(store.existsBot('epsilon'), false);
  assert.equal(store.existsBot('delta'), false);

  const registryFile = path.join(root, BOT_REGISTRY_FILE);
  const raw = readRegistryFile(registryFile);
  assert.equal(raw.schemaVersion, BOT_REGISTRY_SCHEMA_VERSION);
  assert.deepEqual(
    raw.bots.map((bot) => bot.id),
    ['default', 'alpha', 'beta', 'gamma', 'ghost']
  );
  assert.equal(
    raw.bots.find((bot) => bot.id === 'alpha').createdAt,
    '2026-01-01T00:00:00.000Z'
  );
  assert.equal(
    raw.bots.find((bot) => bot.id === 'alpha').updatedAt,
    '2026-01-02T00:00:00.000Z'
  );
  assert.deepEqual(tmpFilesIn(root), []);

  const reopened = createBotStore({
    profileRegistry: registry,
    getLegacyRoomMemberIds: () => {
      throw new Error('migration must not run twice');
    },
  });
  assert.deepEqual(
    reopened.listBots().map((bot) => bot.id),
    ['default', 'alpha', 'beta', 'gamma', 'ghost']
  );
  assert.equal(membershipCalls, 1);

  // A future Profile - even one with bot.json and a used chat - never becomes a
  // bot once the registry exists.
  const epsilonCtx = registry.resolve('epsilon');
  fs.writeFileSync(
    path.join(epsilonCtx.home, BOT_METADATA_FILE),
    JSON.stringify({ title: 'Too Late' })
  );
  writeConversations(epsilonCtx, [
    { id: 'bot-epsilon', title: BOT_CHAT_TITLE, messages: [{ id: 'e1' }] },
  ]);
  assert.deepEqual(
    store.listBots().map((bot) => bot.id),
    ['default', 'alpha', 'beta', 'gamma', 'ghost']
  );
});

test('a malformed registry raises and is never overwritten', (t) => {
  const { store, registryFile } = setupBots(t);
  assert.equal(store.listBots().length, 1);
  const validText = fs.readFileSync(registryFile, 'utf8');

  fs.writeFileSync(registryFile, '{ not json');
  const parseError = expectErrorWithCode(
    () => store.listBots(),
    BOT_ERROR_CODES.BOT_REGISTRY_INVALID
  );
  assert.ok(parseError instanceof BotError);
  assert.equal(parseError.path, registryFile);
  assert.match(parseError.message, /invalid/);

  for (const action of [
    () => store.getBot(DEFAULT_PROFILE_ID),
    () => store.existsBot(DEFAULT_PROFILE_ID),
    () =>
      store.createBot({
        id: 'new-bot',
        source: { kind: 'profile', profileId: DEFAULT_PROFILE_ID },
      }),
    () => store.updateBot(DEFAULT_PROFILE_ID, { title: 'Nope' }),
    () => store.removeBot(DEFAULT_PROFILE_ID, { confirm: DEFAULT_PROFILE_ID }),
  ]) {
    expectErrorWithCode(action, BOT_ERROR_CODES.BOT_REGISTRY_INVALID);
  }
  assert.equal(fs.readFileSync(registryFile, 'utf8'), '{ not json');

  fs.writeFileSync(registryFile, JSON.stringify({ schemaVersion: 99, bots: [] }));
  expectErrorWithCode(() => store.listBots(), BOT_ERROR_CODES.BOT_REGISTRY_INVALID);

  const valid = JSON.parse(validText);
  fs.writeFileSync(
    registryFile,
    JSON.stringify({ schemaVersion: 1, bots: [valid.bots[0], valid.bots[0]] })
  );
  expectErrorWithCode(() => store.listBots(), BOT_ERROR_CODES.BOT_REGISTRY_INVALID);

  fs.writeFileSync(registryFile, '');
  expectErrorWithCode(() => store.listBots(), BOT_ERROR_CODES.BOT_REGISTRY_INVALID);
  assert.equal(fs.readFileSync(registryFile, 'utf8'), '');

  fs.rmSync(registryFile);
  assert.deepEqual(store.listBots().map((bot) => bot.id), [DEFAULT_PROFILE_ID]);
});

// ---------------------------------------------------------------------------
// Bots: legacy metadata helpers / canonical chat
// ---------------------------------------------------------------------------

test('legacy bot.json helpers remain atomic and mirror the same-id registry bot', (t) => {
  const { registry, clock, store } = setupBots(t);
  registry.create({ id: 'meta' });
  store.listBots();
  store.createBot({
    id: 'meta',
    title: 'Meta',
    source: { kind: 'profile', profileId: 'meta' },
  });
  const ctx = registry.resolve('meta');

  const first = writeBotMetadata(
    ctx,
    {
      title: `  Line one\nLine two\t${'T'.repeat(200)}  `,
      description: 'D'.repeat(MAX_BOT_DESCRIPTION_CHARS + 500),
      avatar: 'javascript:alert(1)',
    },
    { now: clock.value }
  );
  assert.equal(first.title.length, MAX_BOT_TITLE_CHARS);
  assert.equal(first.title, first.title.replace(/[\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim());
  assert.ok(!first.title.includes('\n'));
  assert.equal(first.description.length, MAX_BOT_DESCRIPTION_CHARS);
  assert.equal(first.avatar, null);

  const validPng = `data:image/png;base64,${'A'.repeat(64)}`;
  const withAvatar = writeBotMetadata(
    ctx,
    { title: 'Meta', description: 'desc', avatar: validPng },
    { now: clock.value }
  );
  assert.equal(withAvatar.avatar, validPng);
  assert.equal(withAvatar.createdAt, first.createdAt);

  clock.advance(1000);
  const second = store.writeBotMetadata('meta', { title: 'Renamed' });
  assert.equal(second.createdAt, first.createdAt, 'createdAt is preserved across writes');
  assert.notEqual(second.updatedAt, first.updatedAt, 'updatedAt is bumped');
  assert.equal(store.getBot('meta').title, 'Renamed');

  const https = store.writeBotMetadata('meta', { avatar: 'https://example.com/a.png' });
  assert.equal(https.avatar, 'https://example.com/a.png');
  const blocked = store.writeBotMetadata('meta', { avatar: 'file:///etc/passwd' });
  assert.equal(blocked.avatar, null);
  const huge = store.writeBotMetadata('meta', {
    avatar: `data:image/png;base64,${'A'.repeat(MAX_BOT_AVATAR_CHARS)}`,
  });
  assert.equal(huge.avatar, null);

  expectErrorWithCode(
    () => store.writeBotMetadata('meta', { title: 42 }),
    BOT_ERROR_CODES.BOT_METADATA_INVALID
  );
  expectErrorWithCode(
    () => store.writeBotMetadata('meta', { description: 42 }),
    BOT_ERROR_CODES.BOT_METADATA_INVALID
  );
  assert.deepEqual(tmpFilesIn(ctx.home), []);
});

test('corrupt bot.json is advisory and never hides a registered bot', (t) => {
  const { registry, store } = setupBots(t);
  registry.create({ id: 'rough', description: 'Profile description' });
  store.listBots();
  store.createBot({
    id: 'rough',
    title: 'Rough',
    description: 'Registered description',
    source: { kind: 'profile', profileId: 'rough' },
  });
  const ctx = registry.resolve('rough');
  fs.writeFileSync(path.join(ctx.home, BOT_METADATA_FILE), '{ this is not json');

  assert.deepEqual(readBotMetadata(ctx), {
    title: '',
    description: '',
    avatar: null,
    createdAt: null,
    updatedAt: null,
  });

  const listed = store.getBot('rough');
  assert.equal(listed.title, 'Rough');
  assert.equal(listed.description, 'Registered description');
  assert.equal(listed.isDefault, false);

  // A later legacy write recovers with a fresh, valid file.
  const recovered = store.writeBotMetadata('rough', { title: 'Rough Again' });
  assert.equal(recovered.title, 'Rough Again');
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(ctx.home, BOT_METADATA_FILE), 'utf8')).title,
    'Rough Again'
  );
  assert.equal(store.getBot('rough').title, 'Rough Again');
});

test('canonicalChat is deterministic and writes no conversation state', (t) => {
  const { root, registry, store } = setupBots(t);

  assert.deepEqual(canonicalChat('researcher'), {
    sessionId: 'bot-researcher',
    title: BOT_CHAT_TITLE,
    botId: 'researcher',
  });
  assert.deepEqual(canonicalChat('researcher'), canonicalChat('researcher'));
  assert.deepEqual(store.canonicalChat(DEFAULT_PROFILE_ID), {
    sessionId: `bot-${DEFAULT_PROFILE_ID}`,
    title: BOT_CHAT_TITLE,
    botId: DEFAULT_PROFILE_ID,
  });
  assert.deepEqual(Object.keys(canonicalChat('alpha')).sort(), [
    'botId',
    'sessionId',
    'title',
  ]);

  expectErrorWithCode(
    () => canonicalChat('Bad Bot'),
    PROFILE_ERROR_CODES.INVALID_PROFILE_ID
  );

  registry.create({ id: 'researcher' });
  store.listBots();
  store.createBot({
    id: 'researcher',
    source: { kind: 'profile', profileId: 'researcher' },
  });
  assert.equal(fs.existsSync(path.join(root, 'conversations.json')), false);
  assert.equal(
    fs.existsSync(path.join(root, 'profiles', 'researcher', 'state', 'conversations.json')),
    false
  );
});

// ---------------------------------------------------------------------------
// Rooms: create / list / delete
// ---------------------------------------------------------------------------

test('room creation enforces 2-6 unique valid members and a capped name', (t) => {
  const { store, filePath } = setupRooms(t);

  expectErrorWithCode(
    () => store.createRoom({ name: 'Solo', members: ['alpha'] }),
    BOT_ROOM_ERROR_CODES.ROOM_MEMBER_LIMIT
  );
  expectErrorWithCode(
    () =>
      store.createRoom({
        name: 'Seven',
        members: ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta'],
      }),
    BOT_ROOM_ERROR_CODES.ROOM_MEMBER_LIMIT
  );
  expectErrorWithCode(
    () => store.createRoom({ name: 'Dup', members: ['alpha', 'alpha'] }),
    BOT_ROOM_ERROR_CODES.DUPLICATE_MEMBER
  );
  expectErrorWithCode(
    () => store.createRoom({ name: 'Unknown', members: ['alpha', 'ghost'] }),
    BOT_ROOM_ERROR_CODES.UNKNOWN_MEMBER
  );
  expectErrorWithCode(
    () => store.createRoom({ name: 'Bad', members: ['alpha', 'Bad Id'] }),
    BOT_ROOM_ERROR_CODES.INVALID_MEMBER
  );
  expectErrorWithCode(
    () => store.createRoom({ name: '', members: ['alpha', 'beta'] }),
    BOT_ROOM_ERROR_CODES.INVALID_ROOM_NAME
  );
  expectErrorWithCode(
    () =>
      store.createRoom({
        name: 'N'.repeat(MAX_ROOM_NAME_CHARS + 1),
        members: ['alpha', 'beta'],
      }),
    BOT_ROOM_ERROR_CODES.INVALID_ROOM_NAME
  );
  expectErrorWithCode(
    () => store.createRoom({ name: 'Not array', members: 'alpha,beta' }),
    BOT_ROOM_ERROR_CODES.INVALID_MEMBERS
  );

  assert.deepEqual(store.listRooms(), []);

  const room = store.createRoom({
    name: '  Team   Room  ',
    members: ['alpha', 'beta', 'gamma'],
  });
  assert.deepEqual(Object.keys(room).sort(), [
    'createdAt', 'dissolvedAt', 'id', 'leaderId', 'members', 'messages', 'name',
    'round', 'roundLimit', 'updatedAt', 'workspacePath',
  ]);
  assert.match(room.id, /^room_[0-9a-f]{16}$/);
  assert.equal(room.name, 'Team Room');
  assert.deepEqual(room.members, ['alpha', 'beta', 'gamma']);
  assert.deepEqual(room.messages, []);
  assert.equal(room.round, 0);
  assert.equal(room.createdAt, new Date(1_700_000_000_000).toISOString());
  assert.deepEqual(store.getRoom(room.id), room);
  assert.deepEqual(store.listRooms(), [room]);

  const six = store.createRoom({
    name: 'Six',
    members: ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta'],
  });
  assert.equal(six.members.length, ROOM_MAX_MEMBERS);
  assert.equal(ROOM_MIN_MEMBERS, 2);

  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.equal(parsed.schemaVersion, 1);
  assert.equal(parsed.profile, 'alpha');
  assert.equal(parsed.rooms.length, 2);
  assert.deepEqual(parsed.idempotency, {});
  assert.deepEqual(tmpFilesIn(path.dirname(filePath)), []);
  assert.equal(fs.existsSync(path.join(path.dirname(filePath), BOT_ROOMS_LOCK_FILE)), false);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
  }
});

test('a store without known-bot verification accepts syntactically valid ids', (t) => {
  const dir = makeTempDir(t, 'cortex-bot-rooms-syntax-test-');
  const store = createRoomStore({ stateDir: dir });
  const room = store.createRoom({ name: 'Local', members: ['alpha', 'ghost'] });
  assert.deepEqual(room.members, ['alpha', 'ghost']);

  // Registry/bot-store hooks are accepted by the controller wiring.
  const dirRegistry = makeTempDir(t, 'cortex-bot-rooms-hook-registry-');
  const fromRegistry = createRoomStore({
    stateDir: dirRegistry,
    profileRegistry: { exists: (id) => id === 'alpha' || id === 'beta' },
  });
  expectErrorWithCode(
    () => fromRegistry.createRoom({ name: 'Hook', members: ['alpha', 'ghost'] }),
    BOT_ROOM_ERROR_CODES.UNKNOWN_MEMBER
  );
  assert.ok(fromRegistry.createRoom({ name: 'Hook', members: ['alpha', 'beta'] }).id);

  const dirBotStore = makeTempDir(t, 'cortex-bot-rooms-hook-botstore-');
  const fromBotStore = createRoomStore({
    stateDir: dirBotStore,
    botStore: { existsBot: (id) => id === 'gamma' || id === 'delta' },
  });
  expectErrorWithCode(
    () => fromBotStore.createRoom({ name: 'Hook', members: ['gamma', 'ghost'] }),
    BOT_ROOM_ERROR_CODES.UNKNOWN_MEMBER
  );
  assert.ok(fromBotStore.createRoom({ name: 'Hook', members: ['gamma', 'delta'] }).id);
});

test('deleteRoom removes the log and its idempotency journal', (t) => {
  const { store, filePath } = setupRooms(t);

  expectErrorWithCode(
    () => store.deleteRoom('room_missing'),
    BOT_ROOM_ERROR_CODES.ROOM_NOT_FOUND
  );

  const room = store.createRoom({ name: 'Delete', members: ['alpha', 'beta'] });
  store.appendMessage(room.id, { text: 'hello', idempotencyKey: 'evt-delete' });
  const removed = store.deleteRoom(room.id);
  assert.equal(removed.id, room.id);
  assert.deepEqual(store.listRooms(), []);
  expectErrorWithCode(
    () => store.getRoom(room.id),
    BOT_ROOM_ERROR_CODES.ROOM_NOT_FOUND
  );
  expectErrorWithCode(
    () => store.deleteRoom(room.id),
    BOT_ROOM_ERROR_CODES.ROOM_NOT_FOUND
  );
  expectErrorWithCode(
    () => store.appendMessage(room.id, { text: 'after delete' }),
    BOT_ROOM_ERROR_CODES.ROOM_NOT_FOUND
  );

  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.deepEqual(parsed.rooms, []);
  assert.deepEqual(parsed.idempotency, {});
});

// ---------------------------------------------------------------------------
// Rooms: messages / idempotency / caps / secrets
// ---------------------------------------------------------------------------

test('appendMessage validates authors/roles/text and listMessages supports cursors', (t) => {
  const { clock, store } = setupRooms(t);
  const room = store.createRoom({ name: 'Chat', members: ['alpha', 'beta'] });

  clock.advance(500);
  const first = store.appendMessage(room.id, {
    author: 'user',
    role: 'user',
    text: '  Hello\nworld  ',
  });
  assert.match(first.id, /^msg_[0-9a-f]{24}$/);
  assert.equal(first.author, 'user');
  assert.equal(first.role, 'user');
  assert.equal(first.text, 'Hello\nworld');
  assert.equal(first.createdAt, new Date(clock.value).toISOString());

  clock.advance(1000);
  const second = store.appendMessage(room.id, {
    author: 'beta',
    role: 'bot',
    text: '@alpha please check',
  });
  const third = store.appendMessage(room.id, {
    role: 'system',
    text: 'Round settled.',
  });
  assert.equal(third.author, 'system');

  const defaults = store.appendMessage(room.id, { text: 'plain user message' });
  assert.equal(defaults.author, 'user');
  assert.equal(defaults.role, 'user');

  const all = store.listMessages(room.id);
  assert.deepEqual(all.map((message) => message.id), [first.id, second.id, third.id, defaults.id]);
  assert.deepEqual(
    store.listMessages(room.id, first.id).map((message) => message.id),
    [second.id, third.id, defaults.id]
  );
  assert.deepEqual(
    store.listMessages(room.id, { afterId: second.id, limit: 1 }).map((message) => message.id),
    [third.id]
  );
  expectErrorWithCode(
    () => store.listMessages(room.id, 'msg_missing'),
    BOT_ROOM_ERROR_CODES.MESSAGE_NOT_FOUND
  );

  expectErrorWithCode(
    () => store.appendMessage(room.id, { author: 'beta', role: 'bot' }),
    BOT_ROOM_ERROR_CODES.INVALID_MESSAGE
  );
  expectErrorWithCode(
    () => store.appendMessage(room.id, { author: 'zeta', role: 'bot', text: 'hi' }),
    BOT_ROOM_ERROR_CODES.AUTHOR_NOT_MEMBER
  );
  expectErrorWithCode(
    () => store.appendMessage(room.id, { author: 'beta', role: 'admin', text: 'hi' }),
    BOT_ROOM_ERROR_CODES.INVALID_ROLE
  );
  expectErrorWithCode(
    () => store.appendMessage(room.id, { text: '   ' }),
    BOT_ROOM_ERROR_CODES.INVALID_MESSAGE
  );
  expectErrorWithCode(
    () => store.appendMessage(room.id, { text: 42 }),
    BOT_ROOM_ERROR_CODES.INVALID_MESSAGE
  );
  expectErrorWithCode(
    () => store.appendMessage(room.id, { text: 'x'.repeat(MAX_MESSAGE_CHARS + 1) }),
    BOT_ROOM_ERROR_CODES.MESSAGE_TOO_LONG
  );

  const exactCap = store.appendMessage(room.id, { text: 'y'.repeat(MAX_MESSAGE_CHARS) });
  assert.equal(exactCap.text.length, MAX_MESSAGE_CHARS);

  // Messages are durable across store instances pointed at the same stateDir.
  const reopened = createRoomStore({
    stateDir: store.stateDir,
    profileId: 'alpha',
    isKnownBot: (id) => KNOWN_BOTS.includes(id),
    now: () => clock.value,
  });
  assert.equal(reopened.listMessages(room.id).length, 5);
  assert.equal(reopened.getRoom(room.id).messages.length, 5);
});

test('appendMessage is idempotent by key and by explicit message id', (t) => {
  const { store } = setupRooms(t);
  const room = store.createRoom({ name: 'Idempotent', members: ['alpha', 'beta'] });

  const first = store.appendMessage(room.id, {
    text: 'retry me',
    idempotencyKey: 'evt-1',
  });
  const retry = store.appendMessage(room.id, {
    text: 'retry me',
    idempotencyKey: 'evt-1',
  });
  assert.equal(retry.id, first.id);
  assert.equal(store.getRoom(room.id).messages.length, 1);
  expectErrorWithCode(
    () =>
      store.appendMessage(room.id, {
        text: 'different words',
        idempotencyKey: 'evt-1',
      }),
    BOT_ROOM_ERROR_CODES.IDEMPOTENCY_CONFLICT
  );

  // Hermes-style event_id aliases are accepted.
  const aliased = store.appendMessage(room.id, { text: 'alias', eventId: 'evt-2' });
  const aliasedRetry = store.appendMessage(room.id, { text: 'alias', event_id: 'evt-2' });
  assert.equal(aliasedRetry.id, aliased.id);

  const explicit = store.appendMessage(room.id, {
    id: 'client-message-1',
    text: 'explicit id',
  });
  assert.equal(explicit.id, 'client-message-1');
  const explicitRetry = store.appendMessage(room.id, {
    id: 'client-message-1',
    text: 'explicit id',
  });
  assert.equal(explicitRetry.id, explicit.id);
  assert.equal(store.getRoom(room.id).messages.length, 3);
  expectErrorWithCode(
    () =>
      store.appendMessage(room.id, {
        id: 'client-message-1',
        text: 'changed payload',
      }),
    BOT_ROOM_ERROR_CODES.MESSAGE_ID_CONFLICT
  );

  const parsed = JSON.parse(fs.readFileSync(store.filePath, 'utf8'));
  assert.equal(Object.keys(parsed.idempotency).length, 2);
});

test('room and per-message caps are hard limits and retries do not bypass them', (t) => {
  const { store } = setupRooms(t, { maxMessagesPerRoom: 2 });
  assert.equal(MAX_MESSAGES_PER_ROOM, 5000);

  const room = store.createRoom({ name: 'Tiny', members: ['alpha', 'beta'] });
  const first = store.appendMessage(room.id, {
    text: 'first',
    idempotencyKey: 'evt-first',
  });
  store.appendMessage(room.id, { text: 'second' });

  expectErrorWithCode(
    () => store.appendMessage(room.id, { text: 'third' }),
    BOT_ROOM_ERROR_CODES.ROOM_MESSAGE_LIMIT
  );
  assert.equal(store.getRoom(room.id).messages.length, 2);

  // Replaying an already-journaled intent is still a no-op at the cap.
  const retry = store.appendMessage(room.id, {
    text: 'first',
    idempotencyKey: 'evt-first',
  });
  assert.equal(retry.id, first.id);
  assert.equal(store.getRoom(room.id).messages.length, 2);
});

test('credential-looking text is rejected and never persisted', (t) => {
  const { store, filePath } = setupRooms(t);
  const room = store.createRoom({ name: 'Secrets', members: ['alpha', 'beta'] });

  for (const text of [
    `sk-proj-${'A'.repeat(32)}`,
    `api_key = ${'b'.repeat(24)}`,
    '-----BEGIN OPENSSH PRIVATE KEY-----',
    `Authorization: Bearer ${'c'.repeat(30)}`,
  ]) {
    expectErrorWithCode(
      () => store.appendMessage(room.id, { text }),
      BOT_ROOM_ERROR_CODES.MESSAGE_CONTAINS_SECRET
    );
  }
  assert.deepEqual(store.getRoom(room.id).messages, []);
  const disk = fs.readFileSync(filePath, 'utf8');
  assert.ok(!disk.includes('sk-proj-'));
  assert.ok(!disk.includes('BEGIN OPENSSH'));

  // Placeholders are allowed so documentation can be discussed.
  const placeholder = store.appendMessage(room.id, {
    text: 'Set sk-xxxxxxxxxxxxxxxxxxxxxxxx in your env, never commit it.',
  });
  assert.match(placeholder.text, /sk-x+/);
});

// ---------------------------------------------------------------------------
// Rooms: rounds / pure planning
// ---------------------------------------------------------------------------

test('planRound routes mentions, broadcasts, unknown mentions, and @user', (t) => {
  const room = makePlainRoom();

  const everyone = planRound({ room, userMessage: 'Hello team' });
  assert.deepEqual(everyone.responders, ['alpha', 'beta', 'gamma']);
  assert.equal(everyone.rounds, DEFAULT_ROUND_LIMIT);
  assert.equal(MAX_ROUNDS, 20);
  assert.deepEqual(everyone.mentions, []);
  assert.equal(everyone.escalateToUser, false);
  assert.deepEqual(everyone.notes, []);
  assert.equal(everyone.maxMessagesPerRound, MAX_MESSAGES_PER_ROUND);
  assert.equal(MAX_MESSAGES_PER_ROUND, 10);

  const one = planRound({ room, userMessage: '@Beta please review' });
  assert.deepEqual(one.responders, ['beta']);
  assert.deepEqual(one.mentions, ['beta']);
  assert.equal(one.rounds, DEFAULT_ROUND_LIMIT);

  const two = planRound({ room, userMessage: '@gamma and @alpha look at this' });
  assert.deepEqual(two.responders, ['gamma', 'alpha']);
  assert.deepEqual(two.mentions, ['gamma', 'alpha']);

  // Email addresses are not mentions.
  const email = planRound({
    room,
    userMessage: 'Mail name@example.com, then @alpha checks it.',
  });
  assert.deepEqual(email.responders, ['alpha']);

  // Unknown mentions are ignored with a note, and the room falls back to all.
  const unknown = planRound({ room, userMessage: '@ghost hello' });
  assert.deepEqual(unknown.responders, ['alpha', 'beta', 'gamma']);
  assert.deepEqual(unknown.mentions, []);
  assert.equal(unknown.notes.length, 1);
  assert.match(unknown.notes[0], /@ghost/);

  // A known bot that is not a member is also ignored.
  const nonMember = planRound({ room, userMessage: '@delta hi' });
  assert.deepEqual(nonMember.responders, ['alpha', 'beta', 'gamma']);
  assert.equal(nonMember.notes.length, 1);
  assert.match(nonMember.notes[0], /@delta/);

  // A known mention plus an unknown one keeps the valid routing and the note.
  const mixed = planRound({ room, userMessage: '@beta @nobody ping' });
  assert.deepEqual(mixed.responders, ['beta']);
  assert.equal(mixed.notes.length, 1);

  const broadcast = planRound({ room, userMessage: '@everyone sync up' });
  assert.deepEqual(broadcast.responders, ['alpha', 'beta', 'gamma']);
  assert.deepEqual(broadcast.mentions, ['alpha', 'beta', 'gamma']);
  const all = planRound({ room, userMessage: '@all sync up' });
  assert.deepEqual(all.responders, ['alpha', 'beta', 'gamma']);

  const escalation = planRound({ room, userMessage: '@user should we ship?' });
  assert.equal(escalation.escalateToUser, true);
  assert.deepEqual(escalation.responders, []);
  assert.equal(escalation.rounds, 0);
  assert.ok(escalation.notes.some((note) => /@user/.test(note) && /stopped/.test(note)));

  // @user wins even when a bot is also addressed.
  const mixedEscalation = planRound({
    room,
    userMessage: '@alpha @user decide',
  });
  assert.equal(mixedEscalation.escalateToUser, true);
  assert.deepEqual(mixedEscalation.responders, []);
  assert.deepEqual(mixedEscalation.mentions, ['alpha']);
  assert.equal(mixedEscalation.rounds, 0);
});

test('planRound subtracts consumed rounds and never mutates its input', (t) => {
  const room = makePlainRoom({ round: 1, roundLimit: 3 });
  const snapshot = JSON.stringify(room);

  assert.equal(planRound({ room, userMessage: '@alpha' }).rounds, 2);
  assert.equal(planRound({ room: { ...room, round: 2 }, userMessage: '@alpha' }).rounds, 1);
  assert.equal(planRound({ room: { ...room, round: 3 }, userMessage: '@alpha' }).rounds, 0);
  assert.equal(planRound({ room: { ...room, round: 99 }, userMessage: '@alpha' }).rounds, 0);
  assert.equal(JSON.stringify(room), snapshot, 'planRound must be pure');

  expectErrorWithCode(() => planRound({}), BOT_ROOM_ERROR_CODES.INVALID_ARGUMENT);
  expectErrorWithCode(
    () => planRound({ room, userMessage: 42 }),
    BOT_ROOM_ERROR_CODES.INVALID_ARGUMENT
  );
  expectErrorWithCode(
    () => planRound({ room: { members: 'nope' }, userMessage: 'hi' }),
    BOT_ROOM_ERROR_CODES.INVALID_ARGUMENT
  );
  // Object form is supported.
  assert.deepEqual(
    planRound({ room, userMessage: { text: '@beta hi' } }).responders,
    ['beta']
  );
});

test('parseMentions exposes the routing primitives used by planRound', () => {
  assert.deepEqual(parseMentions('@all @user @alpha @nope', ['alpha', 'beta']), {
    mentions: ['alpha'],
    broadcast: true,
    escalateToUser: true,
    notes: ['Unknown mention @nope ignored (not a room member).'],
  });
  assert.deepEqual(parseMentions('nothing here', ['alpha']), {
    mentions: [],
    broadcast: false,
    escalateToUser: false,
    notes: [],
  });
});

test('recordRound supports expanded limits and compare-and-set', (t) => {
  const { store } = setupRooms(t);
  const room = store.createRoom({ name: 'Rounds', members: ['alpha', 'beta'] });

  assert.equal(store.recordRound(room.id).round, 1);
  assert.equal(store.recordRound(room.id, 2).round, 2);
  assert.equal(store.recordRound(room.id, { round: 0 }).round, 0);
  assert.equal(store.recordRound(room.id, { reset: true }).round, 0);
  assert.equal(store.recordRound(room.id, { round: MAX_ROUNDS }).round, MAX_ROUNDS);

  expectErrorWithCode(() => store.recordRound(room.id), BOT_ROOM_ERROR_CODES.INVALID_ROUND);
  expectErrorWithCode(
    () => store.recordRound(room.id, { round: MAX_ROUNDS + 1 }),
    BOT_ROOM_ERROR_CODES.INVALID_ROUND
  );
  expectErrorWithCode(
    () => store.recordRound(room.id, -1),
    BOT_ROOM_ERROR_CODES.INVALID_ROUND
  );
  expectErrorWithCode(
    () => store.recordRound(room.id, 1.5),
    BOT_ROOM_ERROR_CODES.INVALID_ROUND
  );
  assert.equal(store.getRoom(room.id).round, MAX_ROUNDS);

  assert.equal(store.recordRound(room.id, { round: 1, expectedRound: MAX_ROUNDS }).round, 1);
  expectErrorWithCode(
    () => store.recordRound(room.id, { round: 2, expectedRound: 0 }),
    BOT_ROOM_ERROR_CODES.ROUND_CONFLICT
  );
  assert.equal(store.recordRound(room.id, { round: 2, expectedRound: 1 }).round, 2);
});

test('a full orchestration loop stays within round and message budgets', (t) => {
  const { store } = setupRooms(t);
  const room = store.createRoom({ name: 'Loop', members: ['alpha', 'beta'] });

  store.appendMessage(room.id, { role: 'user', author: 'user', text: '@alpha @beta go' });
  store.recordRound(room.id, 0);
  const plan = store.planRound({
    room: store.getRoom(room.id),
    userMessage: '@alpha @beta go',
  });
  assert.deepEqual(plan.responders, ['alpha', 'beta']);
  assert.equal(plan.rounds, DEFAULT_ROUND_LIMIT);

  let posted = 0;
  let round = 0;
  while (round < plan.rounds) {
    round += 1;
    for (const responder of plan.responders.slice(0, plan.maxMessagesPerRound)) {
      store.appendMessage(room.id, {
        role: 'bot',
        author: responder,
        text: `round ${round} from ${responder}`,
        idempotencyKey: `loop-${round}-${responder}`,
      });
      posted += 1;
    }
    store.recordRound(room.id, round);
  }

  assert.equal(posted, DEFAULT_ROUND_LIMIT * 2);
  assert.equal(store.getRoom(room.id).round, DEFAULT_ROUND_LIMIT);
  assert.equal(store.listMessages(room.id).length, 1 + posted);
  // Once the round budget is spent, a re-plan yields zero automatic rounds.
  assert.equal(
    store.planRound({ room: store.getRoom(room.id), userMessage: '@alpha again' }).rounds,
    0
  );
});

// ---------------------------------------------------------------------------
// Rooms: persistence failure / corrupt file / locking / isolation
// ---------------------------------------------------------------------------

test('a corrupt room file raises a structured error and is never overwritten', (t) => {
  const { store, filePath } = setupRooms(t);

  fs.writeFileSync(filePath, '{ not json');
  const parseError = expectErrorWithCode(
    () => store.listRooms(),
    BOT_ROOM_ERROR_CODES.STORE_CORRUPT
  );
  assert.ok(parseError instanceof BotRoomError);
  assert.equal(parseError.path, filePath);
  assert.match(parseError.message, /corrupt/);

  const before = fs.readFileSync(filePath, 'utf8');
  expectErrorWithCode(
    () => store.createRoom({ name: 'Nope', members: ['alpha', 'beta'] }),
    BOT_ROOM_ERROR_CODES.STORE_CORRUPT
  );
  assert.equal(fs.readFileSync(filePath, 'utf8'), before, 'corrupt data is not clobbered');

  fs.writeFileSync(filePath, JSON.stringify({ schemaVersion: 99, rooms: [] }));
  expectErrorWithCode(() => store.listRooms(), BOT_ROOM_ERROR_CODES.STORE_CORRUPT);

  fs.writeFileSync(
    filePath,
    JSON.stringify({ schemaVersion: 1, rooms: [{ id: 'room_short' }] })
  );
  expectErrorWithCode(() => store.listRooms(), BOT_ROOM_ERROR_CODES.STORE_CORRUPT);

  fs.writeFileSync(filePath, '');
  expectErrorWithCode(() => store.listRooms(), BOT_ROOM_ERROR_CODES.STORE_CORRUPT);

  fs.rmSync(filePath);
  assert.deepEqual(store.listRooms(), [], 'a missing file is an empty store');
});

test('a failed atomic rename leaves the previous store intact', (t) => {
  const { store, filePath, dir } = setupRooms(t);
  const room = store.createRoom({ name: 'Atomic', members: ['alpha', 'beta'] });
  store.appendMessage(room.id, { text: 'before' });
  const before = fs.readFileSync(filePath, 'utf8');

  const originalRename = fs.renameSync;
  let failed = false;
  fs.renameSync = function patchedRename(from, to) {
    if (!failed && to === filePath) {
      failed = true;
      const error = new Error('simulated rename failure');
      error.code = 'EIO';
      throw error;
    }
    return originalRename.call(fs, from, to);
  };
  let caught;
  try {
    store.appendMessage(room.id, { text: 'after' });
  } catch (error) {
    caught = error;
  } finally {
    fs.renameSync = originalRename;
  }

  assert.ok(caught, 'append should fail');
  assert.equal(caught.code, BOT_ROOM_ERROR_CODES.STORE_WRITE_FAILED);
  assert.equal(fs.readFileSync(filePath, 'utf8'), before);
  assert.deepEqual(
    store.listMessages(room.id).map((message) => message.text),
    ['before']
  );
  assert.deepEqual(tmpFilesIn(dir), []);
  assert.equal(fs.existsSync(path.join(dir, BOT_ROOMS_LOCK_FILE)), false);
});

test('the single-writer lock blocks a live holder and recovers a stale one', (t) => {
  const { store, dir } = setupRooms(t, { lockTimeoutMs: 60, lockRetryMs: 5 });
  const lockPath = path.join(dir, BOT_ROOMS_LOCK_FILE);

  fs.writeFileSync(
    lockPath,
    JSON.stringify({
      pid: process.pid,
      hostname: os.hostname(),
      createdAt: Date.now(),
      token: 'other-writer',
    })
  );
  const locked = expectErrorWithCode(
    () => store.createRoom({ name: 'Locked', members: ['alpha', 'beta'] }),
    BOT_ROOM_ERROR_CODES.STORE_LOCKED
  );
  assert.match(locked.message, /locked/);
  assert.deepEqual(store.listRooms(), [], 'nothing was written while locked');
  fs.rmSync(lockPath);

  const room = store.createRoom({ name: 'After lock', members: ['alpha', 'beta'] });
  assert.ok(room.id);

  // A dead-PID lock older than the stale window is reclaimed.
  const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']).pid;
  assert.ok(Number.isInteger(dead) && dead > 0);
  fs.writeFileSync(
    lockPath,
    JSON.stringify({
      pid: dead,
      hostname: os.hostname(),
      createdAt: Date.now() - 60_000,
      token: 'dead-writer',
    })
  );
  const recovered = store.createRoom({ name: 'Recovered', members: ['beta', 'gamma'] });
  assert.ok(recovered.id);
  assert.equal(fs.existsSync(lockPath), false);
});

test('room stores are isolated per profile stateDir with no cross-reads or cache', (t) => {
  const dirA = makeTempDir(t, 'cortex-bot-rooms-a-');
  const dirB = makeTempDir(t, 'cortex-bot-rooms-b-');
  const clock = makeClock();
  const storeOptions = {
    now: () => clock.value,
    isKnownBot: (id) => KNOWN_BOTS.includes(id),
  };
  const alpha = createRoomStore({ ...storeOptions, stateDir: dirA, profileId: 'alpha' });
  const beta = createRoomStore({ ...storeOptions, stateDir: dirB, profileId: 'beta' });

  const roomA = alpha.createRoom({ name: 'Alpha Room', members: ['alpha', 'beta'] });
  assert.deepEqual(beta.listRooms(), []);
  assert.equal(fs.existsSync(path.join(dirB, BOT_ROOMS_FILE)), false);
  assert.ok(fs.existsSync(path.join(dirA, BOT_ROOMS_FILE)));

  const roomB = beta.createRoom({ name: 'Beta Room', members: ['beta', 'gamma'] });
  alpha.appendMessage(roomA.id, { text: 'alpha only' });
  assert.deepEqual(beta.listMessages(roomB.id), []);
  alpha.appendMessage(roomA.id, { text: 'alpha still only' });
  assert.deepEqual(beta.listRooms().map((room) => room.name), ['Beta Room']);
  assert.deepEqual(alpha.listRooms().map((room) => room.name), ['Alpha Room']);
  assert.notEqual(roomA.id, roomB.id);

  // A second store on the same profile stateDir sees committed data (no cache).
  const alphaAgain = createRoomStore({ ...storeOptions, stateDir: dirA, profileId: 'alpha' });
  assert.equal(alphaAgain.listMessages(roomA.id).length, 2);

  // Reusing alpha's stateDir with a different profileId fails closed.
  const wrongProfile = createRoomStore({
    ...storeOptions,
    stateDir: dirA,
    profileId: 'beta',
  });
  expectErrorWithCode(
    () => wrongProfile.listRooms(),
    BOT_ROOM_ERROR_CODES.STORE_CORRUPT
  );
});

test('group settings persist and dissolved groups keep a read-only transcript', (t) => {
  const stateDir = makeTempDir(t, 'cortex-room-settings-');
  const group = createRoomStore({ stateDir, knownBots: KNOWN_BOTS });
  const room = group.createRoom({ name: 'Planning', members: ['alpha', 'beta'], leaderId: 'alpha',
    workspacePath: stateDir, roundLimit: 2 });
  assert.deepEqual(planRound({ room, userMessage: 'Plan this' }).responders, ['alpha']);
  assert.deepEqual(planRound({ room, userMessage: '@beta Review' }).responders, ['beta']);
  const changed = group.updateRoom(room.id, { leaderId: 'beta', members: ['beta', 'gamma'], roundLimit: 1 });
  assert.equal(changed.workspacePath, fs.realpathSync(stateDir));
  assert.equal(planRound({ room: changed, userMessage: 'Plan this' }).rounds, 1);
  group.appendMessage(room.id, { text: 'Keep this message' });
  group.dissolveRoom(room.id);
  const reopened = createRoomStore({ stateDir, knownBots: KNOWN_BOTS }).getRoom(room.id);
  assert.ok(reopened.dissolvedAt);
  assert.equal(reopened.messages[0].text, 'Keep this message');
  expectErrorWithCode(() => group.appendMessage(room.id, { text: 'Too late' }), BOT_ROOM_ERROR_CODES.ROOM_DISSOLVED);
  expectErrorWithCode(() => group.updateRoom(room.id, { name: 'Closed' }), BOT_ROOM_ERROR_CODES.ROOM_DISSOLVED);
});
