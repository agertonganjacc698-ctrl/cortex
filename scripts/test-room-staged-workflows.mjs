/**
 * Section C fixture tests: Bots-group staged collaboration.
 *
 * The repository snapshot ships only the files under review, so the real
 * bot-room-capabilities / room-tasks / room-staged-workflows modules are loaded
 * with the missing `bot-rooms.mjs` secret scanner stubbed through a data URL.
 * The staged-workflow ledger itself is replaced by a fixture service so these
 * tests cover the room adapter contract (confirmation, scoping, authorization,
 * metadata-only responses) without depending on the concurrent ledger work.
 *
 * Run: node --test scripts/test-room-staged-workflows.mjs
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const serverDir = path.join(here, '..', 'server');
const srcDir = path.join(here, '..', 'src');

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-room-workflows-')));
after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function realDir(name) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  return fs.realpathSync(dir);
}

const projectA = realDir('project-a');
const projectB = realDir('project-b');

// ---------------------------------------------------------------------------
// Module loader (same technique as scripts/test-workbench-workflows.mjs)
// ---------------------------------------------------------------------------

function dataUrl(source) {
  return 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
}

function loadSource(relativeFile, replacements) {
  let source = fs.readFileSync(path.join(serverDir, relativeFile), 'utf8');
  for (const [specifier, replacement] of Object.entries(replacements)) {
    const needle = `from '${specifier}'`;
    assert.ok(source.includes(needle), `${relativeFile} should import ${specifier}`);
    source = source.split(needle).join(`from '${replacement}'`);
  }
  assert.doesNotMatch(source, /from '\.\//, `${relativeFile} has an unresolved relative import`);
  return dataUrl(source);
}

globalThis.__roomWorkflowFixture = { scan: () => [] };
const scannerStub = dataUrl(`
  export function scanRoomTextForSecrets(text) {
    return globalThis.__roomWorkflowFixture.scan(text);
  }
`);
const profileScopeUrl = pathToFileURL(path.join(serverDir, 'profile-scope.mjs')).href;
const roomTasksUrl = loadSource('room-tasks.mjs', {
  './profile-scope.mjs': profileScopeUrl,
  './bot-rooms.mjs': scannerStub,
});
const roomWorkflowsUrl = loadSource('room-staged-workflows.mjs', {
  './bot-rooms.mjs': scannerStub,
});
const botRoomCapabilitiesUrl = loadSource('bot-room-capabilities.mjs', {
  './room-tasks.mjs': roomTasksUrl,
  './room-staged-workflows.mjs': roomWorkflowsUrl,
  './profile-capabilities.mjs': pathToFileURL(path.join(serverDir, 'profile-capabilities.mjs')).href,
});
const { createBotRoomCapabilities } = await import(botRoomCapabilitiesUrl);
const { createStagedWorkflowService } = await import(
  pathToFileURL(path.join(serverDir, 'staged-workflow.mjs')).href
);
const { createWorkflowProfileAccess } = await import(
  pathToFileURL(path.join(serverDir, 'profile-capabilities.mjs')).href
);

// ---------------------------------------------------------------------------
// HTTP fixtures
// ---------------------------------------------------------------------------

const appHeader = { 'x-cortex-workbench': '1' };

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return { __invalidJson: true };
  }
}

function fakeRequest(headers, body) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
  req.method = 'POST';
  req.headers = headers;
  return req;
}

function fakeResponse() {
  return {
    statusCode: 0,
    headers: {},
    payload: '',
    headersSent: false,
    destroyed: false,
    writeHead(status, headers) {
      this.statusCode = status;
      this.headers = headers;
      this.headersSent = true;
    },
    end(chunk) {
      this.payload = chunk == null ? '' : String(chunk);
    },
    once() {},
  };
}

async function call(capabilities, {
  method = 'GET', room = 'room-1', action = '', query = {}, headers = {}, body,
} = {}) {
  const url = new URL(`http://127.0.0.1/api/workbench/bot-rooms/${encodeURIComponent(room)}/${action}`);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  const req = fakeRequest(headers, body);
  req.method = method;
  const res = fakeResponse();
  const handled = await capabilities.handle(req, res, url);
  assert.equal(handled, true, 'the room route should be handled');
  return {
    status: res.statusCode,
    headers: res.headers,
    data: res.payload ? JSON.parse(res.payload) : null,
    raw: res.payload,
  };
}

const workflowsCall = (capabilities, options = {}) => call(capabilities, { action: 'workflows', ...options });
const tasksCall = (capabilities, options = {}) => call(capabilities, { action: 'tasks', ...options });

// ---------------------------------------------------------------------------
// Profile / bot / room fixtures
// ---------------------------------------------------------------------------

function profileFixture(id) {
  const home = realDir(`home-${id}`);
  return {
    id,
    isDefault: id === 'owner',
    home,
    stateDir: id === 'owner' ? home : path.join(home, 'state'),
  };
}

const profiles = new Map([
  ['owner', profileFixture('owner')],
  ['p-leader', profileFixture('p-leader')],
  ['p-alpha', profileFixture('p-alpha')],
  ['p-beta', profileFixture('p-beta')],
  ['p-gamma', profileFixture('p-gamma')],
]);
const owner = profiles.get('owner');
const leaderProfile = profiles.get('p-leader');
const alphaProfile = profiles.get('p-alpha');

function localBot(id, title, profileId, overrides = {}) {
  return {
    id,
    title,
    ready: true,
    archived: false,
    rolePrompt: '',
    source: { kind: 'profile', profileId },
    ...overrides,
  };
}

function externalBot(id, title) {
  return { id, title, ready: true, archived: false, rolePrompt: '', source: { kind: 'external', agentId: 'agent-1' } };
}

const baseBots = new Map([
  ['bot-leader', localBot('bot-leader', 'Lead', 'p-leader')],
  ['bot-alpha', localBot('bot-alpha', 'Alpha', 'p-alpha')],
  ['bot-beta', localBot('bot-beta', 'Beta', 'p-beta')],
]);

function makeRoom(overrides = {}) {
  return {
    id: 'room-1',
    name: 'Fixture Room',
    members: ['bot-leader', 'bot-alpha'],
    leaderId: 'bot-leader',
    workspacePath: projectA,
    dissolvedAt: null,
    messages: [{ id: 'm1', author: 'user', role: 'user', text: '机密历史 HISTORY-SECRET', createdAt: '2026-11-23T00:00:00.000Z' }],
    ...overrides,
  };
}

function makeHarness({
  room = makeRoom(),
  extraRooms = [],
  bots = baseBots,
  workflowsService = fakeWorkflowService(),
  runBotTurn = fakeRunBotTurn(),
  authorize = allowAllAuthorizer(),
  activeProfiles = profiles,
  scan = () => [],
} = {}) {
  const rooms = new Map([[`${owner.id}|${room.id}`, room]]);
  for (const extra of extraRooms) rooms.set(`${(extra.owner || owner).id}|${extra.room.id}`, extra.room);
  const appended = [];
  globalThis.__roomWorkflowFixture.scan = scan;

  const capabilitiesDouble = {
    available: () => [],
    issue: () => ({ token: 'lease', revoke() {} }),
    images: {
      settings: () => ({ provider: '', hasKey: {} }),
      get: () => null,
      list: () => [],
    },
    imageResponse: () => { throw new Error('not used'); },
    delegate: async () => { throw new Error('not used'); },
  };

  const capabilities = createBotRoomCapabilities({
    capabilities: capabilitiesDouble,
    resolveProfile(id) {
      const profile = activeProfiles.get(id);
      if (!profile) throw Object.assign(new Error('unknown profile'), { code: 'PROFILE_NOT_FOUND' });
      return profile;
    },
    profileForRequest(url, body) {
      const requested = url?.searchParams?.get('profile') || body?.profile || owner.id;
      const profile = activeProfiles.get(requested);
      if (!profile) throw Object.assign(new Error('unknown profile'), { status: 404 });
      return profile;
    },
    roomsFor(profile) {
      return {
        getRoom(id) {
          const found = rooms.get(`${profile.id}|${id}`);
          if (!found) throw Object.assign(new Error('room not found'), { code: 'ROOM_NOT_FOUND' });
          return found;
        },
        appendMessage(roomId, message) {
          appended.push({ ownerId: profile.id, roomId, message });
        },
      };
    },
    readBody,
    runBotTurn: runBotTurn.fn,
    findBot: (id) => bots.get(id) || null,
    workflows: workflowsService.service,
    authorizeWorkflowProfile: authorize.fn,
  });
  return { capabilities, room, rooms, appended, workflowsService, runBotTurn, authorize };
}

// ---------------------------------------------------------------------------
// Ledger / model fixtures
// ---------------------------------------------------------------------------

function metadataFixture(overrides = {}) {
  return {
    id: 'gwf-fixture',
    title: '整理样本',
    status: 'RUNNING',
    stages: [{
      id: 's1',
      label: '整理',
      status: 'RUNNING',
      tasks: [{
        id: 't1',
        title: '提取字段',
        required: true,
        status: 'REVIEWING',
        attempts: 1,
        inputs: [{ key: 'goal', version: 1 }],
        output: { key: 'fields', version: 1 },
        workerProfileId: 'p-leader',
        reviewerProfileId: 'p-alpha',
      }],
    }],
    artifacts: [{ key: 'summary', version: 2 }],
    updatedAt: '2026-11-23T00:00:00.000Z',
    ...overrides,
  };
}

function fakeWorkflowService({ prepare, run, list, metadata = [metadataFixture()] } = {}) {
  const calls = { prepare: [], run: [], list: [] };
  const service = {
    prepare(scope, plan) {
      calls.prepare.push({ scope, plan });
      if (prepare) return prepare(scope, plan);
      for (const stage of plan.stages) {
        for (const task of stage.tasks) {
          if (task.workerProfileId) scope.assertRoomParticipant(task.workerProfileId);
          if (task.reviewerProfileId) scope.assertRoomParticipant(task.reviewerProfileId);
        }
      }
      return plan;
    },
    run(scope, plan, signal) {
      calls.run.push({ scope, plan, signal });
      if (run) return run(scope, plan, signal);
      return new Promise((resolve) => {
        const finish = () => resolve({ workflow: metadataFixture(), artifacts: [] });
        if (signal.aborted) finish();
        else signal.addEventListener('abort', finish, { once: true });
      });
    },
    list(scope) {
      calls.list.push(scope);
      if (list) return list(scope);
      return { workflows: metadata };
    },
  };
  return { service, calls };
}

function modelPlan(overrides = {}) {
  return {
    title: '整理样本',
    stages: [{
      id: 's1',
      label: '整理',
      tasks: [{
        id: 't1',
        title: '提取字段',
        instruction: '从目标中提取结构化字段。',
        required: true,
        inputs: [{ key: 'goal', version: 1 }],
        output: { key: 'fields', version: 1 },
        criteria: [{ id: 'c1', description: '字段完整且可核对' }],
      }],
    }],
    ...overrides,
  };
}

function fakeRunBotTurn({ result, plan = modelPlan() } = {}) {
  const calls = [];
  const fn = async (request) => {
    calls.push(request);
    if (result) return result;
    return { text: JSON.stringify(plan), error: null, cancelled: false };
  };
  return { fn, calls };
}

function allowAllAuthorizer() {
  const calls = [];
  return {
    calls,
    fn(scope, profileId) {
      calls.push({ scope, profileId });
      scope.assertRoomParticipant(profileId);
      return { id: profileId };
    },
  };
}

function denyAuthorizer(denied) {
  const calls = [];
  return {
    calls,
    fn(scope, profileId) {
      calls.push({ scope, profileId });
      if (denied.has(profileId)) throw Object.assign(new Error('未授权此成员参与阶段协作。'), { status: 403 });
      return { id: profileId };
    },
  };
}

async function proposeOk(harness, body = { goal: '整理这份样本并复核关键字段' }) {
  const response = await workflowsCall(harness.capabilities, {
    method: 'POST', headers: appHeader, body: { action: 'propose', ...body },
  });
  assert.equal(response.status, 200, JSON.stringify(response.data));
  return response.data.proposal;
}

// ---------------------------------------------------------------------------
// 1. Explicit goal, app header and project binding
// ---------------------------------------------------------------------------

test('propose requires the app header, a bound project and an explicit bounded goal', async () => {
  const harness = makeHarness();
  const runBotTurn = harness.runBotTurn;

  const noHeader = await workflowsCall(harness.capabilities, {
    method: 'POST', body: { action: 'propose', goal: '整理' },
  });
  assert.equal(noHeader.status, 403);

  const unknownRoom = await workflowsCall(harness.capabilities, {
    method: 'POST', room: 'missing', headers: appHeader, body: { action: 'propose', goal: '整理' },
  });
  assert.equal(unknownRoom.status, 404);

  const noProject = makeHarness({ room: makeRoom({ workspacePath: null }) });
  const project = await workflowsCall(noProject.capabilities, {
    method: 'POST', headers: appHeader, body: { action: 'propose', goal: '整理' },
  });
  assert.equal(project.status, 409);
  assert.match(project.data.error, /绑定项目/);

  for (const goal of [undefined, '', '   ']) {
    const response = await workflowsCall(harness.capabilities, {
      method: 'POST', headers: appHeader, body: { action: 'propose', ...(goal === undefined ? {} : { goal }) },
    });
    assert.equal(response.status, 400, `goal ${JSON.stringify(goal)} must be rejected`);
  }

  const oversized = await workflowsCall(harness.capabilities, {
    method: 'POST', headers: appHeader, body: { action: 'propose', goal: 'a'.repeat(4097) },
  });
  assert.equal(oversized.status, 413);

  const leakedGoal = makeHarness({ scan: (text) => (String(text).includes('sk-live') ? ['credential'] : []) });
  const credential = await workflowsCall(leakedGoal.capabilities, {
    method: 'POST', headers: appHeader, body: { action: 'propose', goal: 'use sk-live-123456 for this' },
  });
  assert.equal(credential.status, 422);
  assert.equal(leakedGoal.runBotTurn.calls.length, 0);
  assert.equal(leakedGoal.workflowsService.calls.prepare.length, 0);

  assert.equal(runBotTurn.calls.length, 0, 'invalid requests never start a model call');
});

// ---------------------------------------------------------------------------
// 2. Stateless, isolated leader prompt and metadata-only proposal
// ---------------------------------------------------------------------------

test('propose drafts on the leader with stateless workflowIsolation and only goal/names/schema', async () => {
  // The leader role prompt and ordinary room history must not reach the draft.
  const bots = new Map(baseBots);
  bots.set('bot-leader', localBot('bot-leader', 'Lead', 'p-leader', { rolePrompt: 'ROLE-SECRET prompt' }));
  const isolated = makeHarness({
    bots,
    room: makeRoom({ messages: [{ id: 'm1', role: 'user', text: 'HISTORY-SECRET should never be sent' }] }),
  });
  const proposal = await proposeOk(isolated, { goal: '整理样本并抽取关键字段' });

  assert.match(proposal.token, /^[a-f0-9]{64}$/);
  assert.ok(proposal.expiresAt > Date.now());
  assert.match(proposal.workflow.id, /^gwf-[a-f0-9]{20}$/);

  assert.equal(isolated.runBotTurn.calls.length, 1);
  const request = isolated.runBotTurn.calls[0];
  assert.equal(request.profile, leaderProfile);
  assert.match(request.sessionId, /^(group-workflow:room-1|group-workflow-planner-)/);
  assert.equal(request.cwd, projectA);
  assert.equal(request.stateless, true);
  assert.equal(request.workflowIsolation, true);
  assert.equal(request.tools, undefined, 'workflow drafting must not request tools');
  assert.equal(request.capability, undefined, 'workflow drafting must not lease capabilities');
  assert.match(request.prompt, /整理样本并抽取关键字段/);
  assert.match(request.prompt, /Alpha/);
  assert.match(request.prompt, /profileId: p-alpha/);
  assert.match(request.prompt, /workerProfileId/);
  assert.match(request.prompt, /reviewerProfileId/);
  assert.match(request.prompt, /criteria/);
  assert.doesNotMatch(request.prompt, /HISTORY-SECRET/);
  assert.doesNotMatch(request.prompt, /ROLE-SECRET/);
  assert.doesNotMatch(request.prompt, /messages|roundLimit|discussion/);

  assert.equal(isolated.workflowsService.calls.prepare.length, 1);
  const prepared = isolated.workflowsService.calls.prepare[0];
  assert.equal(prepared.scope.sessionId, 'group-workflow:room-1');
  assert.equal(prepared.scope.cwd, projectA);
  assert.equal(prepared.scope.profile.id, owner.id);
  assert.equal(typeof prepared.scope.assertRoomParticipant, 'function');
  assert.ok(prepared.plan.seeds.some((seed) => seed.key === 'goal' && seed.value === '整理样本并抽取关键字段'));
  const assigned = new Set();
  for (const stage of prepared.plan.stages) {
    for (const task of stage.tasks) {
      assigned.add(task.workerProfileId);
      assigned.add(task.reviewerProfileId);
      assert.notEqual(task.workerProfileId, task.reviewerProfileId);
    }
  }
  assert.deepEqual([...assigned].sort(), ['p-alpha', 'p-leader']);

  // The HTTP preview carries names and metadata, never instructions, seeds or values.
  assert.equal(proposal.workflow.stages[0].tasks[0].worker.name, 'Lead');
  assert.equal(proposal.workflow.stages[0].tasks[0].reviewer.name, 'Alpha');
  assert.doesNotMatch(JSON.stringify(proposal), /instruction|"seeds"|"value"|从目标中提取/);
  assert.equal(isolated.appended.length, 0, 'nothing is posted to ordinary group chat');
});

// ---------------------------------------------------------------------------
// 3. Explicit confirmation and token scoping
// ---------------------------------------------------------------------------

test('start requires the confirmed token, is one-time, and stays room/owner/project scoped', async () => {
  const harness = makeHarness();
  const proposal = await proposeOk(harness);
  assert.equal(harness.workflowsService.calls.run.length, 0, 'propose never starts work');

  const missing = await workflowsCall(harness.capabilities, {
    method: 'POST', headers: appHeader, body: { action: 'start' },
  });
  assert.equal(missing.status, 400);
  const unknown = await workflowsCall(harness.capabilities, {
    method: 'POST', headers: appHeader, body: { action: 'start', token: 'f'.repeat(64) },
  });
  assert.equal(unknown.status, 409);

  const started = await workflowsCall(harness.capabilities, {
    method: 'POST', headers: appHeader, body: { action: 'start', token: proposal.token },
  });
  assert.equal(started.status, 200, JSON.stringify(started.data));
  assert.equal(started.data.started, true);
  assert.equal(started.data.workflowId, proposal.workflow.id);
  assert.equal(harness.workflowsService.calls.run.length, 1);
  const runCall = harness.workflowsService.calls.run[0];
  assert.ok(runCall.signal instanceof AbortSignal);
  assert.equal(typeof runCall.scope.assertRoomParticipant, 'function');
  assert.equal(harness.capabilities.hasActive(owner, harness.room), true);
  assert.equal(harness.capabilities.hasRunning(), true);
  assert.equal(harness.appended.length, 0);

  const replay = await workflowsCall(harness.capabilities, {
    method: 'POST', headers: appHeader, body: { action: 'start', token: proposal.token },
  });
  assert.equal(replay.status, 409);
  assert.equal(harness.workflowsService.calls.run.length, 1, 'a token starts work at most once');

  harness.capabilities.cancelRoom(owner, harness.room);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(harness.capabilities.hasActive(owner, harness.room), false);

  // Another room never accepts this room's token.
  const otherRoom = makeRoom({ id: 'room-2' });
  const isolated = makeHarness({ room: makeRoom(), extraRooms: [{ room: otherRoom }] });
  const first = await proposeOk(isolated);
  const crossRoom = await workflowsCall(isolated.capabilities, {
    method: 'POST', room: 'room-2', headers: appHeader, body: { action: 'start', token: first.token },
  });
  assert.equal(crossRoom.status, 409);
  assert.equal(isolated.workflowsService.calls.run.length, 0);

  // A different owner cannot see the room, so the token is owner-scoped.
  const foreign = await workflowsCall(isolated.capabilities, {
    method: 'POST', query: { profile: 'p-gamma' }, headers: appHeader,
    body: { action: 'start', token: first.token },
  });
  assert.equal(foreign.status, 404);

  // Expired confirmations are refused.
  const expiring = makeHarness();
  const expiredProposal = await proposeOk(expiring);
  const realNow = Date.now;
  Date.now = () => realNow() + 3 * 60 * 1000;
  try {
    const expired = await workflowsCall(expiring.capabilities, {
      method: 'POST', headers: appHeader, body: { action: 'start', token: expiredProposal.token },
    });
    assert.equal(expired.status, 409);
    assert.match(expired.data.error, /过期|失效/);
    assert.equal(expiring.workflowsService.calls.run.length, 0);
  } finally {
    Date.now = realNow;
  }

  // A changed room project invalidates the frozen confirmation.
  const changed = makeHarness();
  const changedProposal = await proposeOk(changed);
  changed.room.workspacePath = projectB;
  const projectChanged = await workflowsCall(changed.capabilities, {
    method: 'POST', headers: appHeader, body: { action: 'start', token: changedProposal.token },
  });
  assert.equal(projectChanged.status, 409);
  assert.equal(changed.workflowsService.calls.run.length, 0);
});

// ---------------------------------------------------------------------------
// 4. Eligibility and authorization
// ---------------------------------------------------------------------------

test('propose requires two distinct ready local member Profiles with grants', async () => {
  const onlyLeader = new Map([
    ['bot-leader', baseBots.get('bot-leader')],
    ['bot-ext', externalBot('bot-ext', 'External')],
  ]);
  for (const [label, bots, room] of [
    ['external member only', onlyLeader, makeRoom({ members: ['bot-leader', 'bot-ext'] })],
    ['archived member', new Map([
      ['bot-leader', baseBots.get('bot-leader')],
      ['bot-alpha', localBot('bot-alpha', 'Alpha', 'p-alpha', { archived: true })],
    ]), makeRoom()],
    ['not-ready member', new Map([
      ['bot-leader', baseBots.get('bot-leader')],
      ['bot-alpha', localBot('bot-alpha', 'Alpha', 'p-alpha', { ready: false })],
    ]), makeRoom()],
    ['duplicate Profile member', new Map([
      ['bot-leader', baseBots.get('bot-leader')],
      ['bot-leader-2', localBot('bot-leader-2', 'Lead Two', 'p-leader')],
    ]), makeRoom({ members: ['bot-leader', 'bot-leader-2'] })],
  ]) {
    const harness = makeHarness({ bots, room });
    const response = await workflowsCall(harness.capabilities, {
      method: 'POST', headers: appHeader, body: { action: 'propose', goal: '整理样本' },
    });
    assert.equal(response.status, 409, `${label}: ${JSON.stringify(response.data)}`);
    assert.equal(harness.runBotTurn.calls.length, 0, `${label} must not reach the model`);
  }

  // A revoked/denied grant excludes that member, leaving only one eligible.
  const denied = makeHarness({ authorize: denyAuthorizer(new Set(['p-alpha'])) });
  const deniedResponse = await workflowsCall(denied.capabilities, {
    method: 'POST', headers: appHeader, body: { action: 'propose', goal: '整理样本' },
  });
  assert.equal(deniedResponse.status, 409);
  assert.equal(denied.runBotTurn.calls.length, 0);

  // Leader must be a defined local Profile-backed, ready member.
  for (const [label, room] of [
    ['no leader', makeRoom({ leaderId: null })],
    ['external leader', makeRoom({ members: ['bot-leader', 'bot-alpha', 'bot-ext'], leaderId: 'bot-ext' })],
    ['leader not a member', makeRoom({ members: ['bot-alpha'], leaderId: 'bot-leader' })],
  ]) {
    const bots = new Map(baseBots);
    bots.set('bot-ext', externalBot('bot-ext', 'External'));
    const harness = makeHarness({ bots, room });
    const response = await workflowsCall(harness.capabilities, {
      method: 'POST', headers: appHeader, body: { action: 'propose', goal: '整理样本' },
    });
    assert.equal(response.status, 409, label);
    assert.equal(harness.runBotTurn.calls.length, 0, label);
  }

  // A valid granted pair reaches the model and prepare with both identities.
  const valid = makeHarness();
  await proposeOk(valid);
  assert.ok(valid.authorize.calls.length >= 1);
  assert.deepEqual([...new Set(valid.authorize.calls.map(({ profileId }) => profileId))].sort(), ['p-alpha', 'p-leader']);
  assert.equal(valid.authorize.calls[0].scope.profile.id, owner.id);
  assert.equal(valid.workflowsService.calls.prepare.length, 1);
});

test('explicit assignments must resolve to eligible room members; reviewer must differ', async () => {
  async function attempt(taskOverrides) {
    const plan = modelPlan({
      stages: [{
        id: 's1', label: '整理', tasks: [{
          id: 't1', title: '提取字段', instruction: '提取字段', required: true,
          inputs: [{ key: 'goal', version: 1 }], output: { key: 'fields', version: 1 },
          criteria: [{ id: 'c1', description: '字段完整' }],
          ...taskOverrides,
        }],
      }],
    });
    const harness = makeHarness({ runBotTurn: fakeRunBotTurn({ plan }) });
    const response = await workflowsCall(harness.capabilities, {
      method: 'POST', headers: appHeader, body: { action: 'propose', goal: '整理样本' },
    });
    return { response, harness };
  }

  const intruder = await attempt({ workerProfileId: 'p-intruder' });
  assert.equal(intruder.response.status, 403);
  assert.equal(intruder.harness.workflowsService.calls.prepare.length, 0);
  assert.equal(intruder.harness.workflowsService.calls.run.length, 0);

  const samePerson = await attempt({ workerProfileId: 'p-leader', reviewerProfileId: 'p-leader' });
  assert.equal(samePerson.response.status, 409);
  assert.equal(samePerson.harness.workflowsService.calls.run.length, 0);

  const valid = await attempt({ workerProfileId: 'p-alpha', reviewerProfileId: 'p-leader' });
  assert.equal(valid.response.status, 200);
  const plan = valid.harness.workflowsService.calls.prepare[0].plan;
  assert.equal(plan.stages[0].tasks[0].workerProfileId, 'p-alpha');
  assert.equal(plan.stages[0].tasks[0].reviewerProfileId, 'p-leader');
});

test('model output with credentials or malformed plans is refused before prepare', async () => {
  const credential = makeHarness({
    runBotTurn: fakeRunBotTurn({ plan: modelPlan({ title: 'use sk-live-999 now' }) }),
    scan: (text) => (String(text).includes('sk-live') ? ['credential'] : []),
  });
  const credentialResponse = await workflowsCall(credential.capabilities, {
    method: 'POST', headers: appHeader, body: { action: 'propose', goal: '整理样本' },
  });
  assert.equal(credentialResponse.status, 422);
  assert.equal(credential.workflowsService.calls.prepare.length, 0);

  for (const [label, result] of [
    ['not json', { text: 'I will not comply', error: null }],
    ['engine error', { text: '', error: 'provider exploded' }],
    ['cancelled', { text: '', error: null, cancelled: true }],
  ]) {
    const harness = makeHarness({ runBotTurn: fakeRunBotTurn({ result }) });
    const response = await workflowsCall(harness.capabilities, {
      method: 'POST', headers: appHeader, body: { action: 'propose', goal: '整理样本' },
    });
    assert.ok([409, 502].includes(response.status), `${label}: ${response.status}`);
    assert.equal(harness.workflowsService.calls.prepare.length, 0, label);
  }

  const unknownField = makeHarness({
    runBotTurn: fakeRunBotTurn({
      plan: modelPlan({
        stages: [{
          id: 's1', label: '整理', tasks: [{
            id: 't1', title: '提取字段', instruction: '提取字段', required: true,
            inputs: [], output: { key: 'fields', version: 1 },
            criteria: [{ id: 'c1', description: '完整' }],
            tool: 'run_command',
          }],
        }],
      }),
    }),
  });
  const unknownResponse = await workflowsCall(unknownField.capabilities, {
    method: 'POST', headers: appHeader, body: { action: 'propose', goal: '整理样本' },
  });
  assert.equal(unknownResponse.status, 422);
  assert.equal(unknownField.workflowsService.calls.prepare.length, 0);
});

test('Core requireWorkflowProfile that re-enters the room hook does not recurse', async () => {
  // Mirrors Core's wiring: requireWorkflowProfile calls
  // scope.assertRoomParticipant for every target (including the owner) before
  // checking the receiver grant. The hook checks only room membership and project.
  const allowed = new Set(['p-alpha', 'p-leader']);
  const dispatch = [];
  function requireWorkflowProfile(scope, requested) {
    const owner = scope.profile;
    const id = requested || owner.id;
    if (typeof scope.assertRoomParticipant === 'function') scope.assertRoomParticipant(id);
    if (id === owner.id) return profiles.get(id);
    if (!allowed.has(id)) {
      throw Object.assign(new Error('此 Profile 未授权参与阶段协作'), { status: 403 });
    }
    return profiles.get(id);
  }

  const service = fakeWorkflowService({
    run(scope, plan) {
      dispatch.push(scope.assertRoomParticipant(plan.stages[0].tasks[0].workerProfileId));
      dispatch.push(scope.assertRoomParticipant(plan.stages[0].tasks[0].reviewerProfileId));
      return Promise.resolve({ workflow: metadataFixture(), artifacts: [] });
    },
  });
  const harness = makeHarness({ workflowsService: service, authorize: { calls: [], fn: requireWorkflowProfile } });
  const proposal = await proposeOk(harness);
  assert.match(proposal.token, /^[a-f0-9]{64}$/);
  const start = await workflowsCall(harness.capabilities, {
    method: 'POST', headers: appHeader, body: { action: 'start', token: proposal.token },
  });
  assert.equal(start.status, 200, JSON.stringify(start.data));
  assert.equal(dispatch.length, 2);
  assert.ok(dispatch.every((profile) => profile && typeof profile.id === 'string'));

  // A missing receiver grant is still a denial, never a fallback.
  allowed.delete('p-alpha');
  const denied = makeHarness({ authorize: { calls: [], fn: requireWorkflowProfile } });
  const deniedResponse = await workflowsCall(denied.capabilities, {
    method: 'POST', headers: appHeader, body: { action: 'propose', goal: '整理样本' },
  });
  assert.equal(deniedResponse.status, 409);
});

// ---------------------------------------------------------------------------
// 5. Start-time revalidation through scope.assertRoomParticipant
// ---------------------------------------------------------------------------

test('start revalidates current membership, project and grants for every participant', async () => {
  const revoked = makeHarness();
  const proposal = await proposeOk(revoked);
  const scope = revoked.workflowsService.calls.prepare[0].scope;
  // The exact scope handed to the ledger re-fetches the room each call.
  revoked.room.members = ['bot-leader'];
  assert.throws(() => scope.assertRoomParticipant('p-alpha'), /不在当前群聊/);
  revoked.room.members = ['bot-leader', 'bot-alpha'];

  const granted = makeHarness();
  const grantedProposal = await proposeOk(granted);
  granted.room.members = ['bot-leader']; // alpha leaves after confirmation
  const deniedStart = await workflowsCall(granted.capabilities, {
    method: 'POST', headers: appHeader, body: { action: 'start', token: grantedProposal.token },
  });
  assert.equal(deniedStart.status, 403);
  assert.equal(granted.workflowsService.calls.run.length, 0);
  const consumed = await workflowsCall(granted.capabilities, {
    method: 'POST', headers: appHeader, body: { action: 'start', token: grantedProposal.token },
  });
  assert.equal(consumed.status, 409, 'a failed start still consumes the one-time token');

  const deniedSet = new Set();
  const grantRevoked = makeHarness({ authorize: denyAuthorizer(deniedSet) });
  const grantProposal = await proposeOk(grantRevoked);
  deniedSet.add('p-alpha');
  const grantStart = await workflowsCall(grantRevoked.capabilities, {
    method: 'POST', headers: appHeader, body: { action: 'start', token: grantProposal.token },
  });
  assert.equal(grantStart.status, 403);
  assert.equal(grantRevoked.workflowsService.calls.run.length, 0);

  const projectChanged = makeHarness();
  const projectProposal = await proposeOk(projectChanged);
  projectChanged.room.workspacePath = projectB;
  const projectStart = await workflowsCall(projectChanged.capabilities, {
    method: 'POST', headers: appHeader, body: { action: 'start', token: projectProposal.token },
  });
  assert.equal(projectStart.status, 409);
  assert.equal(projectChanged.workflowsService.calls.run.length, 0);

  // The ledger scope callback also rejects a changed project at invocation time.
  const scopeCheck = makeHarness();
  await proposeOk(scopeCheck);
  const ledgerScope = scopeCheck.workflowsService.calls.prepare[0].scope;
  scopeCheck.room.workspacePath = projectB;
  assert.throws(() => ledgerScope.assertRoomParticipant('p-alpha'), /项目已变更/);

  // A valid start still revalidates before the (fixture) run is invoked.
  const valid = makeHarness();
  const validProposal = await proposeOk(valid);
  const validStart = await workflowsCall(valid.capabilities, {
    method: 'POST', headers: appHeader, body: { action: 'start', token: validProposal.token },
  });
  assert.equal(validStart.status, 200);
  assert.equal(valid.workflowsService.calls.run.length, 1);
  valid.capabilities.cancelRoom(owner, valid.room);
});

// ---------------------------------------------------------------------------
// 6. Cancellation hooks and room isolation
// ---------------------------------------------------------------------------

test('cancelRoom aborts active workflows and clears pending confirmations for that room only', async () => {
  const room = makeRoom();
  const otherRoom = makeRoom({ id: 'room-2' });
  const harness = makeHarness({ room, extraRooms: [{ room: otherRoom }] });

  const proposal = await proposeOk(harness);
  const start = await workflowsCall(harness.capabilities, {
    method: 'POST', headers: appHeader, body: { action: 'start', token: proposal.token },
  });
  assert.equal(start.status, 200);
  const signal = harness.workflowsService.calls.run[0].signal;
  assert.equal(signal.aborted, false);

  // A pending confirmation in the same room is cleared by cancelRoom, while a
  // confirmation for another room survives untouched.
  const pendingAfterStart = await proposeOk(harness);
  const other = await workflowsCall(harness.capabilities, {
    method: 'POST', room: 'room-2', headers: appHeader, body: { action: 'propose', goal: '另一个任务' },
  });
  assert.equal(other.status, 200);

  harness.capabilities.cancelRoom(owner, room);
  assert.equal(signal.aborted, true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(harness.capabilities.hasActive(owner, room), false);

  const cleared = await workflowsCall(harness.capabilities, {
    method: 'POST', headers: appHeader, body: { action: 'start', token: pendingAfterStart.token },
  });
  assert.equal(cleared.status, 409, 'cancelRoom clears pending confirmations for the room');

  const leftover = await workflowsCall(harness.capabilities, {
    method: 'POST', room: 'room-2', headers: appHeader, body: { action: 'start', token: other.data.proposal.token },
  });
  assert.equal(leftover.status, 200, 'another room keeps its own confirmation');
  harness.capabilities.cancelRoom(owner, otherRoom);
});

test('cancel action aborts only the addressed workflow', async () => {
  const harness = makeHarness();
  const proposal = await proposeOk(harness);
  await workflowsCall(harness.capabilities, {
    method: 'POST', headers: appHeader, body: { action: 'start', token: proposal.token },
  });
  const unknown = await workflowsCall(harness.capabilities, {
    method: 'POST', headers: appHeader, body: { action: 'cancel', id: 'not-this-one' },
  });
  assert.equal(unknown.status, 200);
  assert.equal(unknown.data.cancelled, false);
  const signal = harness.workflowsService.calls.run[0].signal;
  assert.equal(signal.aborted, false);
  const cancelled = await workflowsCall(harness.capabilities, {
    method: 'POST', headers: appHeader, body: { action: 'cancel', id: proposal.workflow.id },
  });
  assert.equal(cancelled.data.cancelled, true);
  assert.equal(signal.aborted, true);
});

// ---------------------------------------------------------------------------
// 7. Metadata-only GET and no payload leakage
// ---------------------------------------------------------------------------

test('GET returns metadata and participant names only; it never exposes payloads or tokens', async () => {
  const harness = makeHarness();
  const missingHeader = await workflowsCall(harness.capabilities, { method: 'GET' });
  assert.equal(missingHeader.status, 403);

  const proposal = await proposeOk(harness);
  const listed = await workflowsCall(harness.capabilities, {
    method: 'GET', headers: appHeader,
  });
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.deepEqual(listed.data.workflows, [metadataFixture()]);
  assert.deepEqual(listed.data.participants.map((entry) => entry.profileId), ['p-leader', 'p-alpha']);
  assert.equal(listed.data.participants[0].name, 'Lead');
  assert.equal(listed.data.canPropose, true);
  assert.equal(listed.data.projectReady, true);
  assert.equal(listed.data.leaderReady, true);
  assert.doesNotMatch(listed.raw, new RegExp(proposal.token));
  assert.doesNotMatch(listed.raw, /"seeds"|"instruction"|"value"/);

  // A ledger regression that includes values is refused at the HTTP boundary.
  const malicious = fakeWorkflowService({
    metadata: [{ ...metadataFixture(), value: 'TOP-SECRET-ARTIFACT' }],
  });
  const leaky = makeHarness({ workflowsService: malicious });
  const leakyResponse = await workflowsCall(leaky.capabilities, { method: 'GET', headers: appHeader });
  assert.equal(leakyResponse.status, 502);
  assert.doesNotMatch(leakyResponse.raw, /TOP-SECRET-ARTIFACT/);
  assert.match(leakyResponse.data.error, /不可公开/);

  // Dissolved rooms still expose history, but never accept new work.
  const dissolved = makeHarness({ room: makeRoom({ dissolvedAt: '2026-11-23T01:00:00.000Z' }) });
  const history = await workflowsCall(dissolved.capabilities, { method: 'GET', headers: appHeader });
  assert.equal(history.status, 200);
  assert.equal(history.data.workflows.length, 1);
  const proposeDissolved = await workflowsCall(dissolved.capabilities, {
    method: 'POST', headers: appHeader, body: { action: 'propose', goal: '整理' },
  });
  assert.equal(proposeDissolved.status, 409);
  assert.equal(dissolved.appended.length, 0);

  // No service: polling stays readable and proposing fails closed.
  const unavailable = makeHarness({ workflowsService: { service: null, calls: { prepare: [], run: [], list: [] } } });
  const empty = await workflowsCall(unavailable.capabilities, { method: 'GET', headers: appHeader });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.data.workflows, []);
  assert.equal(empty.data.canPropose, false);
  assert.match(empty.data.notice, /尚未启用/);
  const refused = await workflowsCall(unavailable.capabilities, {
    method: 'POST', headers: appHeader, body: { action: 'propose', goal: '整理' },
  });
  assert.equal(refused.status, 503);
});

test('unknown actions, methods and JSON bodies fail without side effects', async () => {
  const harness = makeHarness();
  const action = await workflowsCall(harness.capabilities, {
    method: 'POST', headers: appHeader, body: { action: 'destroy' },
  });
  assert.equal(action.status, 400);
  const method = await workflowsCall(harness.capabilities, { method: 'PUT', headers: appHeader });
  assert.equal(method.status, 405);

  const url = new URL('http://127.0.0.1/api/workbench/bot-rooms/room-1/workflows?profile=owner');
  const req = Readable.from([Buffer.from('{not json')]);
  req.method = 'POST';
  req.headers = appHeader;
  const res = fakeResponse();
  assert.equal(await harness.capabilities.handle(req, res, url), true);
  assert.equal(res.statusCode, 400);
  assert.equal(harness.runBotTurn.calls.length, 0);
  assert.equal(harness.workflowsService.calls.run.length, 0);
});

test('shared ledger integration: real prepare/run accepts the room plan and keeps values out of HTTP', async () => {
  const access = createWorkflowProfileAccess({
    resolveProfile(id) {
      const profile = profiles.get(id);
      if (!profile) throw new Error('missing profile');
      return profile;
    },
    listProfiles: () => [...profiles.values()],
  });
  // Both participating receivers opt in to the owner of the room.
  access.setInboundProfileIds(alphaProfile, [owner.id]);
  access.setInboundProfileIds(leaderProfile, [owner.id]);

  const nodeCalls = [];
  const service = createStagedWorkflowService({
    containsSecret: (text) => String(text).includes('sk-live'),
    // Mirrors Core's requireWorkflowProfile: re-enters the room hook first.
    authorizeProfile(scope, profileId) {
      const owner = scope.profile;
      const requested = profileId === undefined || profileId === null || profileId === ''
        ? owner.id : profileId;
      if (typeof scope.assertRoomParticipant === 'function') {
        scope.assertRoomParticipant(requested);
      }
      return access.authorize(owner, requested);
    },
    runNode(request) {
      nodeCalls.push({ role: request.role, targetProfileId: request.targetProfileId });
      if (request.role === 'worker') {
        return Promise.resolve({
          text: JSON.stringify({ status: 'SUCCESS', summary: 'produced fields', value: { field: 'x' } }),
          error: null,
          cancelled: false,
        });
      }
      const parsed = JSON.parse(request.prompt);
      return Promise.resolve({
        text: JSON.stringify({
          verdict: 'PASS',
          summary: 'checked the draft',
          checks: parsed.task.criteria.map((criterion) => ({
            id: criterion.id,
            status: 'PASS',
            evidence: `Observed ${criterion.id} satisfied in the draft.`,
          })),
        }),
        error: null,
        cancelled: false,
      });
    },
  });

  function coreAuthorize(scope, profileId) {
    const owner = scope.profile;
    const requested = profileId === undefined || profileId === null || profileId === ''
      ? owner.id : profileId;
    if (typeof scope.assertRoomParticipant === 'function') scope.assertRoomParticipant(requested);
    return access.authorize(owner, requested);
  }

  const harness = makeHarness({
    workflowsService: { service },
    authorize: { calls: [], fn: coreAuthorize },
  });
  const proposal = await proposeOk(harness);
  assert.equal(proposal.workflow.stages[0].tasks[0].worker.name, 'Lead');
  assert.equal(proposal.workflow.stages[0].tasks[0].reviewer.name, 'Alpha');

  const started = await workflowsCall(harness.capabilities, {
    method: 'POST', headers: appHeader, body: { action: 'start', token: proposal.token },
  });
  assert.equal(started.status, 200, JSON.stringify(started.data));

  let workflow;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const listed = await workflowsCall(harness.capabilities, { method: 'GET', headers: appHeader });
    assert.equal(listed.status, 200, JSON.stringify(listed.data));
    workflow = listed.data.workflows.find((entry) => entry.id === proposal.workflow.id);
    if (workflow && ['COMPLETED', 'BLOCKED', 'CANCELLED', 'INTERRUPTED'].includes(workflow.status)) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(workflow?.status, 'COMPLETED', JSON.stringify(workflow));
  assert.deepEqual(workflow.artifacts, [{ key: 'fields', version: 1 }]);
  const listed = await workflowsCall(harness.capabilities, { method: 'GET', headers: appHeader });
  assert.doesNotMatch(listed.raw, /"value"|"draft"|"evidence"/);
  assert.equal(harness.appended.length, 0, 'verified values are never posted to group chat');

  const targets = new Set(nodeCalls.map((entry) => entry.targetProfileId));
  assert.deepEqual([...targets].sort(), ['p-alpha', 'p-leader']);
  harness.capabilities.cancelRoom(owner, harness.room);
});

// ---------------------------------------------------------------------------
// 8. Existing task route and UI wiring
// ---------------------------------------------------------------------------

test('the sibling task route and its app-header room checks stay intact', async () => {
  const harness = makeHarness();
  const listed = await tasksCall(harness.capabilities, { method: 'GET', headers: appHeader });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.data.tasks, []);
  assert.deepEqual(listed.data.members.map((entry) => entry.id), ['bot-leader', 'bot-alpha']);
  const noHeader = await tasksCall(harness.capabilities, { method: 'GET' });
  assert.equal(noHeader.status, 403, 'the existing task route keeps its app header check');
  assert.equal(harness.appended.length, 0);
});

test('RoomTasksPanel keeps group tasks and embeds the staged collaboration panel', () => {
  const tasksSource = fs.readFileSync(path.join(srcDir, 'components/bots/RoomTasksPanel.tsx'), 'utf8');
  assert.match(tasksSource, /import \{ RoomStagedWorkflows, roomStagedWorkflowKey \} from '\.\/RoomStagedWorkflows';/);
  assert.match(tasksSource, /<RoomStagedWorkflows key=\{roomStagedWorkflowKey\(profile, room, workspacePath\)\}\s+profile=\{profile\} room=\{room\} workspacePath=\{workspacePath\}/);
  for (const label of ['群任务', '新建群任务', '分配并执行', '通过验收', '退回任务']) {
    assert.ok(tasksSource.includes(label), `existing group-task UI keeps ${label}`);
  }
  assert.match(tasksSource, /action: 'cancel', id: task\.id/);
  assert.match(tasksSource, /action: 'review', id: task\.id, accepted: true/);
});

test('the staged panel confirms explicitly and polls only while visible', () => {
  const panel = fs.readFileSync(path.join(srcDir, 'components/bots/RoomStagedWorkflows.tsx'), 'utf8');
  const lib = fs.readFileSync(path.join(srcDir, 'lib/room-staged-workflows.ts'), 'utf8');

  assert.match(panel, /阶段协作/);
  assert.match(panel, /确认并开始/);
  assert.match(panel, /startRoomWorkflow\(profile, room, activeProposal\.token\)/);
  assert.match(panel, /proposeRoomWorkflow\(profile, room, text\)/);
  assert.match(panel, /document\.visibilityState/);
  assert.match(panel, /visibilitychange/);
  assert.match(panel, /addEventListener\('focus', wake\)/);
  assert.match(panel, /new AbortController\(\)/);
  assert.match(panel, /roomWorkflowPollApplies/);
  assert.match(panel, /stagedVersionLabel/);
  assert.match(panel, /task\.workerProfileId/);
  assert.match(panel, /task\.reviewerProfileId/);
  assert.match(panel, /maxLength=\{ROOM_WORKFLOW_GOAL_MAX\}/);
  assert.match(panel, /cancelRoomWorkflow\(profile, room, id\)/);

  assert.match(lib, /ROOM_WORKFLOW_GOAL_MAX = 4096/);
  assert.match(lib, /ROOM_WORKFLOW_TOKEN_TTL_MS = 2 \* 60 \* 1000/);
  assert.match(lib, /\/api\/workbench\/bot-rooms\/\$\{encodeURIComponent\(room\)\}\/workflows/);
  assert.match(lib, /normalizeRoomWorkflowFeed/);
  assert.match(lib, /normalizeRoomWorkflowProposal/);
  assert.match(lib, /roomWorkflowPollDelay/);
});
