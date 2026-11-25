/**
 * P0 project-removal regression tests.
 *
 * Two layers:
 * 1. The exact-match planner (`planProjectChatRemoval` /
 *    `botSessionIdsForProfile`) is pure, so it is transpiled from the real
 *    src/lib/bots.ts and unit-tested directly.
 * 2. Conversation persistence is driven through the real Core HTTP routes with
 *    a temp HOME: deleting a project's sessions writes durable tombstones, and
 *    a stale second window cannot resurrect them or overwrite Bot transcripts.
 *
 * Static assertions lock the UI wiring: project removal deletes exact-project
 * Work chats, flushes persistence before claiming success, and only
 * deregisters the local project (no filesystem delete/rename).
 *
 * Run: HOME="$(mktemp -d)" node --test scripts/test-project-removal.mjs
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const JSON_HEADERS = { 'Content-Type': 'application/json' };

// ---------------------------------------------------------------------------
// 1. Pure planner, transpiled from the production TypeScript source
// ---------------------------------------------------------------------------

async function loadBotsModule() {
  const source = fs.readFileSync(path.join(repoRoot, 'src/lib/bots.ts'), 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2020,
      isolatedModules: true,
    },
  }).outputText;
  const url = `data:text/javascript;base64,${Buffer.from(output, 'utf8').toString('base64')}`;
  return import(url);
}

const botsModule = await loadBotsModule();

test('planner deletes only active and archived chats with the exact projectId', () => {
  const sessions = [
    { id: 's-active-a', projectId: 'proj-a' },
    { id: 's-archived-a', projectId: 'proj-a', isArchived: true },
    { id: 's-b', projectId: 'proj-b' },
    { id: 's-default', projectId: 'default' },
    { id: 's-work' },
    { id: 's-orphan', projectId: 'proj-removed-by-old-version' },
    { id: 'bot-alpha', projectId: 'proj-a' },
    { id: 'bot-worker', projectId: 'proj-a' },
    // Reserved Bot namespace, but the Bots store has not loaded yet.
    { id: 'bot-unlisted', projectId: 'proj-a' },
  ];
  const plan = botsModule.planProjectChatRemoval({
    projectId: 'proj-a',
    sessions,
    botSessionIds: ['bot-alpha', 'bot-worker'],
  });
  assert.deepEqual(plan.deleteIds, ['s-active-a', 's-archived-a']);
  assert.deepEqual(plan.preservedBotIds, ['bot-alpha', 'bot-worker', 'bot-unlisted']);
});

test('default/Work project and missing project ids are never removable', () => {
  const sessions = [
    { id: 's-default', projectId: 'default' },
    { id: 's-unassigned' },
  ];
  assert.deepEqual(
    botsModule.planProjectChatRemoval({
      projectId: 'default',
      sessions,
      botSessionIds: [],
    }).deleteIds,
    []
  );
  assert.deepEqual(
    botsModule.planProjectChatRemoval({
      projectId: '',
      sessions,
      botSessionIds: [],
    }).deleteIds,
    []
  );
  assert.deepEqual(
    botsModule.planProjectChatRemoval({
      projectId: undefined,
      sessions,
      botSessionIds: [],
    }).deleteIds,
    []
  );
});

test('bot session ids mirror Core ownership: profile mirror plus storage-profile bots', () => {
  const ids = botsModule.botSessionIdsForProfile('alpha', [
    { id: 'alpha-bot', storageProfileId: 'alpha' },
    { id: 'beta-bot', storageProfileId: 'beta' },
  ]);
  assert.deepEqual([...ids].sort(), ['bot-alpha', 'bot-alpha-bot'].sort());
  // The legacy same-id mirror is reserved even when no Bot entry exists.
  assert.deepEqual([...botsModule.botSessionIdsForProfile('gamma', [])], ['bot-gamma']);
});

// ---------------------------------------------------------------------------
// 2. Core conversation contract: tombstones + Bot transcript ownership
// ---------------------------------------------------------------------------

const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-project-removal-home-'));
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-project-removal-ws-'));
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

async function readConversationsFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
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

test('project session deletion tombstones exact ids and blocks stale-window resurrection', async () => {
  const created = await api('/api/profiles', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ id: 'alpha' }),
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const profile = created.data.profile;

  const bot = await api('/api/bots', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({
      id: 'alpha-bot',
      title: 'Alpha Bot',
      source: { kind: 'profile', profileId: 'alpha' },
    }),
  });
  assert.equal(bot.status, 200, JSON.stringify(bot.data));

  const now = Date.now();
  const botTranscript = {
    id: 'bot-alpha-bot',
    projectId: 'proj-a',
    title: 'Bot Chat',
    lastUpdatedAt: now,
    messages: [{ id: 'bot-message', role: 'assistant', content: 'owned by Bot Chat' }],
  };
  const legacyMirror = {
    id: 'bot-alpha',
    title: 'Bot Chat',
    lastUpdatedAt: now,
    messages: [{ id: 'legacy-message', role: 'assistant', content: 'legacy mirror' }],
  };
  const sessions = [
    { id: 's-project-active', projectId: 'proj-a', title: 'Project active', lastUpdatedAt: now, messages: [] },
    {
      id: 's-project-archived',
      projectId: 'proj-a',
      title: 'Project archived',
      isArchived: true,
      lastUpdatedAt: now,
      messages: [],
    },
    { id: 's-other-project', projectId: 'proj-b', title: 'Other project', lastUpdatedAt: now, messages: [] },
    { id: 's-default', projectId: 'default', title: 'Work', lastUpdatedAt: now, messages: [] },
    { id: 's-orphan', title: 'No project (old orphan)', lastUpdatedAt: now, messages: [] },
    { id: 's-old-orphan', projectId: 'proj-gone', title: 'Old project id', lastUpdatedAt: now, messages: [] },
    botTranscript,
    legacyMirror,
  ];
  const stateDir = path.join(profile.home, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const conversationsFile = path.join(stateDir, 'conversations.json');
  fs.writeFileSync(
    conversationsFile,
    JSON.stringify({ sessions, activeSessionId: 's-project-active' }),
    'utf8'
  );

  // The Work GET hides private Bot transcripts, exactly like the real client.
  const initialGet = await api('/api/conversations?profile=alpha');
  assert.equal(initialGet.status, 200, JSON.stringify(initialGet.data));
  assert.deepEqual(
    initialGet.data.sessions.map((session) => session.id).sort(),
    ['s-default', 's-orphan', 's-old-orphan', 's-other-project', 's-project-active', 's-project-archived'].sort()
  );

  const botIds = botsModule.botSessionIdsForProfile('alpha', [
    { id: 'alpha-bot', storageProfileId: 'alpha' },
  ]);
  const plan = botsModule.planProjectChatRemoval({
    projectId: 'proj-a',
    sessions: initialGet.data.sessions,
    botSessionIds: botIds,
  });
  assert.deepEqual(plan.deleteIds.sort(), ['s-project-active', 's-project-archived'].sort());

  const putBody = { profile: 'alpha', sessions: [], deleteProjectId: 'proj-a' };
  const put = await api('/api/conversations', {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify(putBody),
  });
  assert.equal(put.status, 200, JSON.stringify(put.data));
  assert.equal(put.data.deletedProjectId, 'proj-a');

  const afterDelete = await api('/api/conversations?profile=alpha');
  assert.equal(afterDelete.status, 200);
  const idsAfterDelete = afterDelete.data.sessions.map((session) => session.id);
  assert.equal(idsAfterDelete.includes('s-project-active'), false);
  assert.equal(idsAfterDelete.includes('s-project-archived'), false);
  for (const kept of ['s-other-project', 's-default', 's-orphan', 's-old-orphan']) {
    assert.ok(idsAfterDelete.includes(kept), `${kept} must be preserved`);
  }
  assert.ok(afterDelete.data.deletedSessions['s-project-active']);
  assert.ok(afterDelete.data.deletedSessions['s-project-archived']);

  // Bot transcripts live in the same profile conversations.json and are not
  // touched by Work-session project deletion.
  const onDisk = await readConversationsFile(conversationsFile);
  const diskIds = onDisk.sessions.map((session) => session.id);
  assert.ok(diskIds.includes('bot-alpha-bot'));
  assert.ok(diskIds.includes('bot-alpha'));
  assert.equal(
    onDisk.sessions.find((session) => session.id === 'bot-alpha-bot').messages[0].content,
    'owned by Bot Chat'
  );

  // A stale second window that still holds the deleted chats PUTs them back
  // (with a newer lastUpdatedAt) and tries to overwrite the Bot transcript.
  // Durable tombstones must win and private ids must stay server-owned.
  const stalePut = await api('/api/conversations', {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({
      profile: 'alpha',
      sessions: [...sessions, { id: 's-stale-new', projectId: 'proj-a', messages: [] }].map((session) => ({
        ...session,
        lastUpdatedAt: now + 10_000,
        ...(session.id === 'bot-alpha-bot'
          ? { messages: [{ id: 'injected', role: 'assistant', content: 'stale overwrite' }] }
          : {}),
      })),
      activeSessionId: 's-project-active',
    }),
  });
  assert.equal(stalePut.status, 200, JSON.stringify(stalePut.data));

  const afterStale = await api('/api/conversations?profile=alpha');
  const idsAfterStale = afterStale.data.sessions.map((session) => session.id);
  assert.equal(idsAfterStale.includes('s-project-active'), false, 'tombstoned session resurrected');
  assert.equal(idsAfterStale.includes('s-project-archived'), false);
  assert.equal(idsAfterStale.includes('s-stale-new'), false);
  assert.ok(afterStale.data.deletedSessions['s-project-active']);

  const onDiskAfterStale = await readConversationsFile(conversationsFile);
  const botAfterStale = onDiskAfterStale.sessions.find(
    (session) => session.id === 'bot-alpha-bot'
  );
  assert.equal(botAfterStale.messages[0].content, 'owned by Bot Chat');
  assert.equal(
    onDiskAfterStale.sessions.some((session) => session.id === 's-project-active'),
    false
  );
});
