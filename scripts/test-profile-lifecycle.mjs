/**
 * P0 Profile lifecycle integration tests.
 *
 * These tests drive the real `DELETE /api/profiles/:id` route in
 * server/cortex-core.mjs against a temp HOME. They cover the lifecycle
 * regression where an archived (soft-deleted) Bot kept its storage Profile
 * undeletable, plus the surrounding invariants:
 *
 * - live (non-archived) Bots still block and are reported with remediation;
 * - archived Bots are purged atomically with the Profile, including the legacy
 *   same-id mirror entry, so no restorable record points at a missing Profile;
 * - room history still blocks deletion and reports the rooms;
 * - the built-in default Profile stays immutable;
 * - other Profiles and their Bots are untouched.
 *
 * Run: HOME="$(mktemp -d)" node --test scripts/test-profile-lifecycle.mjs
 *
 * No real user data, provider, or network access is used. The core process is
 * started with a fixture HOME and a fixture workspace; the fake engine is never
 * prompted.
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const JSON_HEADERS = { 'Content-Type': 'application/json' };

const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-profile-lifecycle-home-'));
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-profile-lifecycle-ws-'));
const mockEngine = path.join(tempHome, 'fixture-engine.mjs');
fs.writeFileSync(
  mockEngine,
  "process.stdin.resume();\nprocess.stdin.on('end', () => process.exit(0));\n",
  'utf8'
);

let base = '';
let child = null;
let serverLog = '';

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function api(pathname, options = {}) {
  const response = await fetch(`${base}${pathname}`, options);
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data };
}

function jsonRequest(method, pathname, body) {
  return api(pathname, {
    method,
    headers: JSON_HEADERS,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function createProfile(id) {
  const created = await jsonRequest('POST', '/api/profiles', { id });
  assert.equal(created.status, 200, `create profile ${id}: ${JSON.stringify(created.data)}`);
  return created.data.profile;
}

async function getProfile(id) {
  return api(`/api/profiles/${encodeURIComponent(id)}`);
}

async function createBot(id, profileId, title) {
  const created = await jsonRequest('POST', '/api/bots', {
    id,
    title,
    source: { kind: 'profile', profileId },
  });
  assert.equal(created.status, 200, `create bot ${id}: ${JSON.stringify(created.data)}`);
  return created.data.bot;
}

async function archiveBot(id) {
  const patched = await jsonRequest('PATCH', `/api/bots/${encodeURIComponent(id)}`, {
    archived: true,
  });
  assert.equal(patched.status, 200, `archive bot ${id}: ${JSON.stringify(patched.data)}`);
}

async function listBots() {
  const listed = await api('/api/bots');
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  return listed.data.bots;
}

async function deleteProfile(id, confirm = id) {
  return jsonRequest('DELETE', `/api/profiles/${encodeURIComponent(id)}`, { confirm });
}

function writeProfileConversations(profile, sessions) {
  // POST /api/profiles returns { id, home, isDefault }; named profile state
  // lives in <home>/state (the default profile uses <home> directly).
  const stateDir = profile.isDefault ? profile.home : path.join(profile.home, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, 'conversations.json'),
    JSON.stringify({ sessions, activeSessionId: sessions[0]?.id ?? null }),
    'utf8'
  );
}

async function waitForHealth(timeoutMs = 20_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(`${base}/health`);
      if (response.ok) return;
    } catch {
      // core is not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`core health timeout; log tail:\n${serverLog.slice(-3000)}`);
}

before(async () => {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [path.join(repoRoot, 'server/cortex-core.mjs')], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: tempHome,
      CORTEX_PORT: String(port),
      CORTEX_WORKSPACE: workspace,
      CORTEX_ENGINE_ENTRY: mockEngine,
      CORTEX_KANBAN_AUTOSTART: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => {
    serverLog += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    serverLog += chunk.toString();
  });
  await waitForHealth();
});

after(async () => {
  if (child) {
    const exited = new Promise((resolve) => child.once('exit', resolve));
    try {
      child.kill('SIGTERM');
    } catch {
      // already gone
    }
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2000))]);
  }
  fs.rmSync(tempHome, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

test('archived Bot no longer blocks Profile deletion and is purged with its transcript', async () => {
  const profile = await createProfile('archive-only');
  const bot = await createBot('archive-only-bot', 'archive-only', 'Archived Keeper');
  assert.equal(bot.storageProfileId, 'archive-only');
  writeProfileConversations(profile, [
    {
      id: 'bot-archive-only-bot',
      title: 'Bot Chat',
      lastUpdatedAt: Date.now(),
      messages: [{ id: 'm-bot', role: 'assistant', content: 'owned by profile' }],
    },
    {
      id: 'session-work-kept',
      projectId: 'default',
      title: 'Work chat',
      lastUpdatedAt: Date.now(),
      messages: [],
    },
  ]);
  await archiveBot('archive-only-bot');

  // Confirmation is validated before any mutation: the archived registry entry
  // must survive a missing/wrong confirmation.
  const unconfirmed = await deleteProfile('archive-only', 'wrong');
  assert.equal(unconfirmed.status, 400, JSON.stringify(unconfirmed.data));
  assert.equal(unconfirmed.data.code, 'CONFIRMATION_REQUIRED');
  assert.ok((await listBots()).some((entry) => entry.id === 'archive-only-bot'));
  assert.equal((await getProfile('archive-only')).status, 200);

  const deleted = await deleteProfile('archive-only');
  assert.equal(deleted.status, 200, JSON.stringify(deleted.data));
  assert.equal(deleted.data.ok, true);
  assert.deepEqual(
    (deleted.data.purgedArchivedBots || []).map((entry) => entry.id),
    ['archive-only-bot']
  );

  assert.equal((await getProfile('archive-only')).status, 404);
  assert.equal(fs.existsSync(profile.home), false, 'profile tree including conversations is gone');
  assert.equal(
    (await listBots()).some((entry) => entry.id === 'archive-only-bot'),
    false,
    'no stale restorable registry entry remains'
  );
  const registryText = fs.readFileSync(path.join(tempHome, '.cortex', 'bots.json'), 'utf8');
  assert.doesNotThrow(() => JSON.parse(registryText));
});

test('live Bots still block with actionable details and archived Bots are not partially purged', async () => {
  await createProfile('mixed');
  await createBot('mixed-live', 'mixed', 'Mixed Live');
  await createBot('mixed-archived', 'mixed', 'Mixed Archived');
  await archiveBot('mixed-archived');

  const blocked = await deleteProfile('mixed');
  assert.equal(blocked.status, 409, JSON.stringify(blocked.data));
  assert.equal(blocked.data.code, 'PROFILE_IN_USE');
  assert.equal(blocked.data.dependency, 'bots');
  assert.match(blocked.data.error, /Mixed Live/);
  assert.match(blocked.data.error, /mixed-live/);
  assert.match(blocked.data.error, /Bot 管理/);
  assert.deepEqual(
    (blocked.data.bots || []).map((entry) => entry.id),
    ['mixed-live']
  );

  // Nothing was mutated: both identities remain, including the archived one.
  const botsAfterBlock = await listBots();
  assert.equal(botsAfterBlock.find((entry) => entry.id === 'mixed-live')?.archived, false);
  assert.equal(botsAfterBlock.find((entry) => entry.id === 'mixed-archived')?.archived, true);
  assert.equal((await getProfile('mixed')).status, 200);

  await archiveBot('mixed-live');
  const deleted = await deleteProfile('mixed');
  assert.equal(deleted.status, 200, JSON.stringify(deleted.data));
  assert.deepEqual(
    (deleted.data.purgedArchivedBots || []).map((entry) => entry.id).sort(),
    ['mixed-archived', 'mixed-live']
  );
  assert.equal((await getProfile('mixed')).status, 404);
  assert.equal(
    (await listBots()).some((entry) => entry.id === 'mixed-live' || entry.id === 'mixed-archived'),
    false
  );
});

test('a failed Profile removal restores archived Bot registry entries', async () => {
  const profile = await createProfile('locked');
  await createBot('locked-archived', 'locked', 'Locked Archived');
  await archiveBot('locked-archived');

  const lockPath = path.join(profile.home, 'agent', 'engine.lock');
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  fs.writeFileSync(
    lockPath,
    JSON.stringify({
      schemaVersion: 1,
      pid: process.pid,
      time: Date.now(),
      acquiredAt: new Date().toISOString(),
      profile: 'locked',
    }),
    'utf8'
  );

  const blocked = await deleteProfile('locked');
  assert.equal(blocked.status, 409, JSON.stringify(blocked.data));
  assert.equal(blocked.data.code, 'PROFILE_LOCKED');
  assert.equal((await getProfile('locked')).status, 200);
  // The purge happens before remove(); a lock failure must roll the registry
  // back instead of leaving the user with a half-deleted Profile.
  const botAfterFailure = (await listBots()).find((entry) => entry.id === 'locked-archived');
  assert.equal(botAfterFailure?.archived, true);
  assert.equal(fs.existsSync(profile.home), true);

  fs.unlinkSync(lockPath);
  const deleted = await deleteProfile('locked');
  assert.equal(deleted.status, 200, JSON.stringify(deleted.data));
  assert.equal((await getProfile('locked')).status, 404);
  assert.equal((await listBots()).some((entry) => entry.id === 'locked-archived'), false);
});

test('legacy same-id mirror Bot is purged instead of leaving a restorable ghost', async () => {
  const profile = await createProfile('mirror');
  await createBot('mirror', 'mirror', 'Mirror Legacy');
  writeProfileConversations(profile, [
    {
      id: 'bot-mirror',
      title: 'Bot Chat',
      lastUpdatedAt: Date.now(),
      messages: [],
    },
  ]);
  await archiveBot('mirror');

  assert.equal((await getProfile('mirror')).status, 200);
  const deleted = await deleteProfile('mirror');
  assert.equal(deleted.status, 200, JSON.stringify(deleted.data));
  assert.deepEqual(
    (deleted.data.purgedArchivedBots || []).map((entry) => entry.id),
    ['mirror']
  );
  assert.equal((await getProfile('mirror')).status, 404);
  assert.equal(fs.existsSync(profile.home), false);
  assert.equal((await listBots()).some((entry) => entry.id === 'mirror'), false);
});

test('a live Bot stored under another Profile does not block deletion', async () => {
  await createProfile('host');
  await createProfile('elsewhere');
  await createBot('elsewhere-live', 'elsewhere', 'Elsewhere Live');

  const deleted = await deleteProfile('host');
  assert.equal(deleted.status, 200, JSON.stringify(deleted.data));
  assert.equal((await getProfile('host')).status, 404);
  const elsewhereBot = (await listBots()).find((entry) => entry.id === 'elsewhere-live');
  assert.equal(elsewhereBot?.archived, false);
  assert.equal(elsewhereBot?.storageProfileId, 'elsewhere');
});

test('room history still blocks deletion, lists the rooms, and keeps archived Bots', async () => {
  await createProfile('roomy');
  await createBot('roomy-a', 'roomy', 'Roomy A');
  await createBot('roomy-b', 'roomy', 'Roomy B');
  const room = await jsonRequest('POST', '/api/bot-rooms?profile=roomy', {
    name: 'Room History',
    members: ['roomy-a', 'roomy-b'],
  });
  assert.equal(room.status, 200, JSON.stringify(room.data));
  assert.ok(room.data.room?.id);

  // Archived Bots would be purged, but room protection is evaluated first and
  // must leave the registry untouched when it blocks.
  await archiveBot('roomy-a');
  await archiveBot('roomy-b');

  const blocked = await deleteProfile('roomy');
  assert.equal(blocked.status, 409, JSON.stringify(blocked.data));
  assert.equal(blocked.data.code, 'PROFILE_IN_USE');
  assert.equal(blocked.data.dependency, 'rooms');
  assert.match(blocked.data.error, /Room History/);
  assert.match(blocked.data.error, new RegExp(room.data.room.id));
  assert.match(blocked.data.error, /群聊/);
  assert.deepEqual(
    (blocked.data.rooms || []).map((entry) => entry.id),
    [room.data.room.id]
  );
  assert.equal((await getProfile('roomy')).status, 200);
  const botsAfter = await listBots();
  assert.ok(botsAfter.some((entry) => entry.id === 'roomy-a'));
  assert.ok(botsAfter.some((entry) => entry.id === 'roomy-b'));

  const dissolved = await jsonRequest('POST', `/api/bot-rooms/${room.data.room.id}/dissolve?profile=roomy`, {});
  assert.equal(dissolved.status, 200, JSON.stringify(dissolved.data));
  const removed = await deleteProfile('roomy');
  assert.equal(removed.status, 200, JSON.stringify(removed.data));
  assert.equal((await getProfile('roomy')).status, 404);
});

test('the built-in default Profile remains immutable', async () => {
  const blocked = await deleteProfile('default');
  assert.equal(blocked.status, 409, JSON.stringify(blocked.data));
  assert.equal(blocked.data.code, 'DEFAULT_PROFILE_IMMUTABLE');
});

test('deleting a dependency-free Profile succeeds', async () => {
  await createProfile('plain');
  const deleted = await deleteProfile('plain');
  assert.equal(deleted.status, 200, JSON.stringify(deleted.data));
  assert.equal((await getProfile('plain')).status, 404);
});
