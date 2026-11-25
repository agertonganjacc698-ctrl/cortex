import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  createWorkflowProfileAccess,
  setWorkflowInboundAccess,
  workflowInboundAccess,
} from '../server/profile-capabilities.mjs';
import { createProfileRegistry } from '../server/profiles.mjs';
import { resolveRequestProfile } from '../server/profile-scope.mjs';
import { createStagedWorkflowService } from '../server/staged-workflow.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const serverDir = path.join(here, '..', 'server');
const srcDir = path.join(here, '..', 'src');
const capabilityRoute = '/api/workbench/capabilities';
const appHeader = { 'x-cortex-workbench': '1' };

function tempDir(t, label) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `cortex-workflow-access-${label}-`)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeEnv(t, ids = ['alpha', 'beta', 'gamma']) {
  const root = tempDir(t, 'env');
  const workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(workspaceDir);
  const registry = createProfileRegistry({ rootDir: root });
  for (const id of ids) {
    registry.create({ id });
    assert.equal(registry.exists(id), true, `profile ${id} exists in ${root}`);
  }
  const access = createWorkflowProfileAccess({
    resolveProfile: (id) => registry.resolve(id),
    listProfiles: () => registry.list(),
  });
  const profileIds = Object.fromEntries([['default', 'default'], ...ids.map((id) => [id, id])]);
  const profiles = Object.fromEntries(
    Object.entries(profileIds).map(([key, id]) => [key, registry.resolve(id)])
  );
  return { root, registry, workspaceDir, access, profiles };
}

function grantFile(profile) {
  return path.join(profile.stateDir, 'workflow-access.json');
}

function readGrantFile(profile) {
  return JSON.parse(fs.readFileSync(grantFile(profile), 'utf8'));
}

// ---------------------------------------------------------------------------
// Profile-scoped grant persistence
// ---------------------------------------------------------------------------

test('receiver grants bind the checked source identities and revoke cleanly', (t) => {
  const env = makeEnv(t);
  const { default: owner, alpha, beta } = env.profiles;

  assert.deepEqual(workflowInboundAccess(beta), []);
  assert.deepEqual(
    setWorkflowInboundAccess(beta, [alpha.id, alpha.id, owner.id], env.registry.resolve),
    [alpha.id, owner.id]
  );
  const stored = readGrantFile(beta);
  assert.equal(stored.schemaVersion, 1);
  assert.deepEqual(stored.grants.map(({ id }) => id), [alpha.id, owner.id]);
  for (const entry of stored.grants) {
    assert.deepEqual(Object.keys(entry).sort(), ['id', 'identity']);
    assert.match(entry.identity, /^v1:[0-9a-f]{64}$/);
  }
  assert.equal(fs.existsSync(grantFile(alpha)), false, 'another Profile owns no grant file');
  assert.deepEqual(workflowInboundAccess(beta), [alpha.id, owner.id]);
  assert.deepEqual(env.access.inboundProfileIds(beta), [alpha.id, owner.id]);

  // Receiver-side grant: alpha may use beta, but beta may not use alpha.
  assert.equal(env.access.authorize(alpha, beta.id).id, beta.id);
  assert.throws(() => env.access.authorize(beta, alpha.id), (error) => error.status === 403);
  // Same-Profile work is always allowed, with or without a grant.
  assert.equal(env.access.authorize(beta, beta.id).id, beta.id);
  assert.equal(env.access.authorize(beta, undefined).id, beta.id);
  assert.equal(env.access.authorize(alpha, alpha.id).id, alpha.id);

  // Revocation is an explicit replacement; the next dispatch is denied.
  assert.deepEqual(env.access.setInboundProfileIds(beta, []), []);
  assert.deepEqual(readGrantFile(beta), { schemaVersion: 1, grants: [] });
  assert.throws(() => env.access.authorize(alpha, beta.id), (error) => error.status === 403);
});

test('invalid, stale and tombstoned ids are refused or filtered without fallback', (t) => {
  const env = makeEnv(t);
  const { alpha, beta, gamma } = env.profiles;

  for (const value of [
    undefined,
    'alpha',
    ['../escape'],
    ['Alpha'],
    [''],
    [7],
    ['ghost-profile'],
    [alpha.id, 'ghost-profile'],
  ]) {
    assert.throws(
      () => env.access.setInboundProfileIds(beta, value),
      (error) => error.status === 400,
      JSON.stringify(value)
    );
  }
  assert.equal(fs.existsSync(grantFile(beta)), false, 'refused writes persist nothing');

  env.access.setInboundProfileIds(beta, [alpha.id, gamma.id]);
  env.registry.remove(gamma.id, { confirm: gamma.id });
  // A deleted identity keeps no grant and cannot be re-granted.
  assert.deepEqual(env.access.inboundProfileIds(beta), [alpha.id]);
  assert.throws(() => env.access.authorize(beta, gamma.id), (error) => error.status === 403);
  assert.throws(
    () => env.access.setInboundProfileIds(beta, [gamma.id]),
    (error) => error.status === 400
  );
  // A stale/tombstoned *receiver* transaction is refused before any write.
  assert.throws(() => env.access.inboundProfileIds(gamma), (error) => error.status === 403);
  assert.throws(
    () => env.access.setInboundProfileIds(gamma, [alpha.id]),
    (error) => error.status === 403
  );
  assert.equal(fs.existsSync(gamma.stateDir), false, 'no resurrected receiver directory');

  // Old junk entries in an existing file never grant anything.
  fs.writeFileSync(grantFile(beta), JSON.stringify(['alpha', 'deleted-profile', 5, '../x']));
  assert.throws(() => workflowInboundAccess(beta), (error) => error.status === 409);
  assert.throws(() => env.access.inboundProfileIds(beta), (error) => error.status === 409);
  assert.throws(() => env.access.authorize(alpha, beta.id), (error) => error.status === 403);
  assert.throws(
    () => env.access.authorize(beta, 'deleted-profile'),
    (error) => error.status === 403
  );

  // An unreadable grant file fails closed rather than falling back.
  fs.writeFileSync(grantFile(beta), '{"inboundProfileIds":["alpha"]}');
  assert.equal(env.access.allows(beta, alpha.id), false);
  assert.throws(() => env.access.inboundProfileIds(beta), (error) => error.status === 409);
});

test('a deleted and recreated source requires a new receiver grant', (t) => {
  const env = makeEnv(t);
  const { alpha, beta } = env.profiles;
  env.access.setInboundProfileIds(alpha, [beta.id]);
  assert.throws(() => env.access.authorize(alpha, beta.id), (error) => error.status === 403);
  env.access.setInboundProfileIds(beta, [alpha.id]);
  assert.equal(env.access.authorize(alpha, beta.id).id, beta.id);
  env.registry.remove(alpha.id, { confirm: alpha.id });
  assert.throws(() => env.access.authorize(alpha, beta.id), (error) => error.status === 403);
  const replacement = env.registry.create({ id: alpha.id });
  assert.throws(() => env.access.authorize(replacement, beta.id), (error) => error.status === 403);
  assert.deepEqual(env.access.inboundProfileIds(beta), []);
  assert.ok(!env.access.choices(replacement).some(({ id }) => id === beta.id));
  env.access.setInboundProfileIds(beta, [alpha.id]);
  assert.equal(env.access.authorize(replacement, beta.id).id, beta.id);
});

test('allowed choices list only live receivers that granted the caller', (t) => {
  const env = makeEnv(t);
  const { default: owner, alpha, beta, gamma } = env.profiles;
  assert.deepEqual(env.access.choices(alpha), [{ id: alpha.id, isDefault: false }]);

  env.access.setInboundProfileIds(beta, [alpha.id]);
  env.access.setInboundProfileIds(gamma, [alpha.id, owner.id]);
  assert.deepEqual(env.access.choices(alpha), [
    { id: alpha.id, isDefault: false },
    { id: beta.id, isDefault: false },
    { id: gamma.id, isDefault: false },
  ]);
  assert.deepEqual(env.access.choices(owner), [
    { id: owner.id, isDefault: true },
    { id: gamma.id, isDefault: false },
  ]);
  assert.deepEqual(env.access.choices(beta), [{ id: beta.id, isDefault: false }]);

  env.registry.remove(gamma.id, { confirm: gamma.id });
  assert.deepEqual(env.access.choices(alpha).map(({ id }) => id), [alpha.id, beta.id]);

  // Self is always a choice even though no grant entry is needed.
  env.access.setInboundProfileIds(alpha, [alpha.id]);
  assert.deepEqual(env.access.inboundProfileIds(alpha), [alpha.id]);
});

// ---------------------------------------------------------------------------
// Workbench module loading (missing sibling modules are stubbed)
// ---------------------------------------------------------------------------

function dataUrl(source) {
  return 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
}

const fixture = {
  createService: () => {
    throw new Error('ledger service must not be constructed');
  },
  agentAccess: () => [],
};
globalThis.__workflowAccessFixture = fixture;

const stubs = {
  './image-service.mjs': `
    export function createImageService() {
      return { settings: () => ({}), update: () => {}, list: () => [], get: () => null,
        generate: async () => { throw new Error('image generation is not used'); } };
    }
  `,
  './bot-rooms.mjs': `
    export function scanRoomTextForSecrets(text) {
      return String(text).includes('credential') ? ['match'] : [];
    }
  `,
  './staged-workflow.mjs': `
    export function createStagedWorkflowService(options) {
      return globalThis.__workflowAccessFixture.createService(options);
    }
  `,
};

const localModules = {
  './profile-capabilities.mjs': pathToFileURL(path.join(serverDir, 'profile-capabilities.mjs')).href,
  './workbench-context.mjs': pathToFileURL(path.join(serverDir, 'workbench-context.mjs')).href,
  './turn-file-evidence.mjs': pathToFileURL(path.join(serverDir, 'turn-file-evidence.mjs')).href,
};

function loadServerModule(relativeFile) {
  let source = fs.readFileSync(path.join(serverDir, relativeFile), 'utf8');
  for (const [specifier, replacement] of Object.entries(localModules)) {
    const needle = `from '${specifier}'`;
    assert.ok(source.includes(needle), `${relativeFile} should import ${specifier}`);
    source = source.split(needle).join(`from '${replacement}'`);
  }
  for (const [specifier, stub] of Object.entries(stubs)) {
    const needle = `from '${specifier}'`;
    assert.ok(source.includes(needle), `${relativeFile} should import ${specifier}`);
    source = source.split(needle).join(`from '${dataUrl(stub)}'`);
  }
  assert.doesNotMatch(source, /from '\.\//, `${relativeFile} has an unresolved relative import`);
  return import(dataUrl(source));
}

const { createWorkbenchCapabilities } = await loadServerModule('workbench-capabilities.mjs');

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

async function call(capabilities, { method = 'POST', action = '/tool', query, headers = {}, body } = {}) {
  const url = new URL('http://127.0.0.1' + capabilityRoute + action);
  for (const [key, value] of Object.entries(query || {})) url.searchParams.set(key, value);
  const req = fakeRequest(headers, body);
  req.method = method;
  const res = fakeResponse();
  const handled = await capabilities.handle(req, res, url);
  assert.equal(handled, true, 'the capability route should be handled');
  return {
    status: res.statusCode,
    headers: res.headers,
    data: res.payload ? JSON.parse(res.payload) : null,
  };
}

const fakeExternalAgents = {
  connections: () => [],
  scanConnections: () => ({ connections: [] }),
  saveConnection: () => ({}),
  registerDetected: () => ({}),
  startDiskScan: () => {},
  stopDiskScan: () => {},
  removeConnection: () => true,
  testConnection: async () => ({}),
  start: () => {
    throw new Error('delegation is not used by this test');
  },
  result: async () => ({}),
};

function fakeService({ runImpl, listResult } = {}) {
  const calls = { run: [], list: [] };
  return {
    calls,
    service: {
      async run(scope, plan, signal) {
        calls.run.push({ scope, plan, signal });
        if (runImpl) return runImpl(scope, plan, signal);
        return {
          workflow: {
            id: plan.workflowId,
            title: plan.title,
            status: 'RUNNING',
            stages: [],
            artifacts: [],
            updatedAt: '2026-11-23T00:00:00.000Z',
          },
          artifacts: [],
        };
      },
      async list(scope) {
        calls.list.push(scope);
        return listResult ?? [];
      },
    },
  };
}

function buildCapabilities(env, {
  service,
  runWorkflowNode = async () => ({ text: '', error: null, cancelled: false }),
  authorizeProfile = env.access.authorize,
  workflowAccess = env.access,
} = {}) {
  const services = [];
  fixture.createService = (options) => {
    services.push(options);
    return service;
  };
  const capabilities = createWorkbenchCapabilities({
    externalAgents: fakeExternalAgents,
    resolveProfile: (url, body) => resolveRequestProfile(env.registry, url, body),
    resolveContext: (req, url) => {
      const requested = url.searchParams.get('profile');
      const profile = env.registry.resolve(requested === null ? 'default' : requested);
      return {
        profile,
        profileId: profile.id,
        sessionId: url.searchParams.get('sessionId') || 'session-1',
        cwd: url.searchParams.get('workspacePath') || env.workspaceDir,
        planning: false,
      };
    },
    readBody,
    workspace: env.workspaceDir,
    detectConnections: () => [],
    runWorkflowNode,
    authorizeProfile,
    workflowAccess,
  });
  return { capabilities, services };
}

function leasedScope(env, profileId, overrides = {}) {
  return {
    profile: env.registry.resolve(profileId),
    profileId,
    sessionId: 'session-1',
    cwd: env.workspaceDir,
    runId: 'run-1',
    signal: new AbortController().signal,
    limits: {},
    workflowEnabled: true,
    ...overrides,
  };
}

function samplePlan(overrides = {}) {
  return {
    workflowId: 'profile-check',
    title: '跨 Profile 阶段协作',
    seeds: [],
    stages: [{
      id: 'draft',
      label: '整理',
      tasks: [{
        id: 'a',
        title: '提取字段',
        instruction: 'Extract the sample fields',
        required: true,
        inputs: [],
        output: { key: 'fact', version: 1 },
        criteria: [{ id: 'schema', description: 'All explicit fields appear' }],
      }],
    }],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Settings route
// ---------------------------------------------------------------------------

test('GET/PATCH workflow-access is Profile-scoped, app-gated and validates ids', async (t) => {
  const env = makeEnv(t);
  const { alpha, beta, gamma } = env.profiles;
  const { capabilities } = buildCapabilities(env, { service: fakeService().service });

  const noHeader = await call(capabilities, {
    method: 'GET', action: '/workflow-access', query: { profile: beta.id },
  });
  assert.equal(noHeader.status, 403);

  // A model/capability lease is never accepted for the user-only grant route.
  const lease = capabilities.issue(() => leasedScope(env, alpha.id));
  const leasePatch = await call(capabilities, {
    method: 'PATCH', action: '/workflow-access',
    headers: { 'x-cortex-workbench': lease.token },
    query: { profile: beta.id }, body: { inboundProfileIds: [alpha.id] },
  });
  assert.equal(leasePatch.status, 403);
  assert.equal(fs.existsSync(grantFile(beta)), false, 'a lease cannot grant access');

  const empty = await call(capabilities, {
    method: 'GET', action: '/workflow-access', headers: appHeader, query: { profile: beta.id },
  });
  assert.equal(empty.status, 200, JSON.stringify(empty.data));
  assert.deepEqual(empty.data, { inboundProfileIds: [] });

  const saved = await call(capabilities, {
    method: 'PATCH', action: '/workflow-access', headers: appHeader,
    query: { profile: beta.id }, body: { inboundProfileIds: [alpha.id, gamma.id] },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.deepEqual(saved.data, { inboundProfileIds: [alpha.id, gamma.id] });
  assert.deepEqual(readGrantFile(beta).grants.map(({ id }) => id), [alpha.id, gamma.id]);
  assert.equal(fs.existsSync(grantFile(alpha)), false, 'the other Profile has no grant file');

  const scoped = await call(capabilities, {
    method: 'GET', action: '/workflow-access', headers: appHeader, query: { profile: alpha.id },
  });
  assert.deepEqual(scoped.data, { inboundProfileIds: [] }, 'other profiles are untouched');

  for (const body of [
    { inboundProfileIds: ['ghost-profile'] },
    { inboundProfileIds: ['../escape'] },
    { inboundProfileIds: 'alpha' },
    {},
  ]) {
    const refused = await call(capabilities, {
      method: 'PATCH', action: '/workflow-access', headers: appHeader,
      query: { profile: beta.id }, body,
    });
    assert.equal(refused.status, 400, JSON.stringify(body));
  }
  assert.deepEqual(readGrantFile(beta).grants.map(({ id }) => id), [alpha.id, gamma.id], 'refusals never mutate the grant');

  env.registry.remove(gamma.id, { confirm: gamma.id });
  const tombstoned = await call(capabilities, {
    method: 'PATCH', action: '/workflow-access', headers: appHeader,
    query: { profile: beta.id }, body: { inboundProfileIds: [gamma.id] },
  });
  assert.equal(tombstoned.status, 400);
  const staleGet = await call(capabilities, {
    method: 'GET', action: '/workflow-access', headers: appHeader, query: { profile: beta.id },
  });
  assert.deepEqual(staleGet.data, { inboundProfileIds: [alpha.id] }, 'stale ids are hidden');

  const conflict = await call(capabilities, {
    method: 'PATCH', action: '/workflow-access', headers: appHeader,
    query: { profile: beta.id }, body: { profile: alpha.id, inboundProfileIds: [] },
  });
  assert.equal(conflict.status, 400, 'conflicting selectors are refused');
  assert.deepEqual(readGrantFile(beta).grants.map(({ id }) => id), [alpha.id, gamma.id]);

  const missingReceiver = await call(capabilities, {
    method: 'GET', action: '/workflow-access', headers: appHeader, query: { profile: gamma.id },
  });
  assert.equal(missingReceiver.status, 400, 'deleted receivers never fall back');
});

test('workflow-access rejects unsupported Core wiring without leaking another scope', async (t) => {
  const env = makeEnv(t);
  const { capabilities } = buildCapabilities(env, { service: fakeService().service, workflowAccess: null });
  const response = await call(capabilities, {
    method: 'GET', action: '/workflow-access', headers: appHeader, query: { profile: 'beta' },
  });
  assert.equal(response.status, 409);
  assert.match(response.data.error, /不支持/);
});

// ---------------------------------------------------------------------------
// Leased list_workflow_profiles
// ---------------------------------------------------------------------------

test('leased list_workflow_profiles is main-scope only and returns allowed choices', async (t) => {
  const env = makeEnv(t);
  const { alpha, beta } = env.profiles;
  env.access.setInboundProfileIds(beta, [alpha.id]);
  const { capabilities, services } = buildCapabilities(env, { service: fakeService().service });
  assert.equal(services.length, 1);

  const lease = capabilities.issue(() => leasedScope(env, alpha.id));
  const listed = await call(capabilities, {
    headers: { 'x-cortex-workbench': lease.token },
    body: { tool: 'list_workflow_profiles' },
  });
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.deepEqual(listed.data, {
    profiles: [
      { id: alpha.id, isDefault: false },
      { id: beta.id, isDefault: false },
    ],
  });
  assert.deepEqual(Object.keys(listed.data.profiles[0]).sort(), ['id', 'isDefault']);

  env.access.setInboundProfileIds(beta, []);
  const revokedLease = capabilities.issue(() => leasedScope(env, alpha.id));
  assert.deepEqual((await call(capabilities, {
    headers: { 'x-cortex-workbench': revokedLease.token },
    body: { tool: 'list_workflow_profiles' },
  })).data, { profiles: [{ id: alpha.id, isDefault: false }] });

  for (const overrides of [
    { planning: true },
    { kind: 'delegate' },
    { directChat: true },
    { workflowEnabled: false },
  ]) {
    const blocked = capabilities.issue(() => leasedScope(env, alpha.id, overrides));
    const response = await call(capabilities, {
      headers: { 'x-cortex-workbench': blocked.token },
      body: { tool: 'list_workflow_profiles' },
    });
    assert.equal(response.status, 403, JSON.stringify(overrides));
  }

  // The app header alone is never a tool lease.
  assert.equal((await call(capabilities, {
    headers: appHeader, body: { tool: 'list_workflow_profiles' },
  })).status, 403);
});

test('leased list_workflow_profiles without Core access returns only the owner', async (t) => {
  const env = makeEnv(t);
  const { alpha, beta } = env.profiles;
  env.access.setInboundProfileIds(beta, [alpha.id]);
  const { capabilities } = buildCapabilities(env, {
    service: fakeService().service,
    workflowAccess: null,
  });
  const lease = capabilities.issue(() => leasedScope(env, alpha.id));
  assert.deepEqual((await call(capabilities, {
    headers: { 'x-cortex-workbench': lease.token },
    body: { tool: 'list_workflow_profiles' },
  })).data, { profiles: [{ id: alpha.id, isDefault: false }] });
});

// ---------------------------------------------------------------------------
// Plan fields and ledger wiring
// ---------------------------------------------------------------------------

test('task Profile ids pass through as identifiers and malformed ids are refused', async (t) => {
  const env = makeEnv(t);
  const { alpha, beta } = env.profiles;
  const authorizeProfile = env.access.authorize;
  const { service, calls } = fakeService();
  const { capabilities, services } = buildCapabilities(env, { service, authorizeProfile });

  assert.equal(services.length, 1);
  assert.equal(services[0].authorizeProfile, authorizeProfile, 'Core authorizer is injected');
  assert.equal(capabilities.workflows, service, 'the ledger service is exposed');

  const plan = samplePlan();
  plan.stages[0].tasks[0].workerProfileId = beta.id;
  plan.stages[0].tasks[0].reviewerProfileId = alpha.id;
  const lease = capabilities.issue(() => leasedScope(env, alpha.id));
  const result = await call(capabilities, {
    headers: { 'x-cortex-workbench': lease.token },
    body: { ...plan, tool: 'run_staged_workflow' },
  });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  assert.equal(calls.run.length, 1);
  assert.deepEqual(calls.run[0].plan, plan, 'task ids reach the ledger unchanged');

  for (const field of ['workerProfileId', 'reviewerProfileId']) {
    for (const value of ['../escape', 'Beta', '', 42, { id: 'beta' }]) {
      const malformed = samplePlan();
      malformed.stages[0].tasks[0][field] = value;
      const refused = await call(capabilities, {
        headers: { 'x-cortex-workbench': capabilities.issue(() => leasedScope(env, alpha.id)).token },
        body: { ...malformed, tool: 'run_staged_workflow' },
      });
      assert.equal(refused.status, 403, `${field}=${JSON.stringify(value)}`);
    }
  }
  assert.equal(calls.run.length, 1, 'invalid ids never reach the ledger');
});

test('Core-style authorization integrates with ledger prepare/run and room hooks', async (t) => {
  const env = makeEnv(t);
  const { alpha, beta } = env.profiles;
  env.access.setInboundProfileIds(beta, [alpha.id]);

  // Mirrors Core's requireWorkflowProfile: hook first, then grant and a fresh
  // Profile resolution. Returning the owner context is accepted by the ledger.
  function requireProfile(scope, profileId) {
    const owner = scope?.profile;
    if (!owner || typeof owner.id !== 'string') throw Object.assign(new Error('no profile'), { status: 403 });
    const requested = profileId === undefined || profileId === null || profileId === ''
      ? owner.id
      : profileId;
    if (typeof scope.assertRoomParticipant === 'function') scope.assertRoomParticipant(requested);
    return env.access.authorize(owner, requested);
  }

  const calls = [];
  const hooks = [];
  const service = createStagedWorkflowService({
    authorizeProfile: requireProfile,
    containsSecret: () => false,
    async runNode({ role, executionId, targetProfileId, prompt }) {
      calls.push({ role, executionId, targetProfileId });
      if (role === 'worker') {
        return {
          text: JSON.stringify({ status: 'SUCCESS', summary: 'Produced the result.', value: { ok: true } }),
          error: null,
          cancelled: false,
        };
      }
      const parsed = JSON.parse(prompt);
      return {
        text: JSON.stringify({
          verdict: 'PASS',
          summary: 'Draft satisfies the criteria.',
          checks: parsed.task.criteria.map((criterion) => ({
            id: criterion.id,
            status: 'PASS',
            evidence: `Observed the ${criterion.id} requirement in the draft.`,
          })),
        }),
        error: null,
        cancelled: false,
      };
    },
  });
  const scope = {
    profile: alpha,
    sessionId: 'session-1',
    cwd: env.workspaceDir,
    assertRoomParticipant: (profileId) => hooks.push(profileId),
  };
  const plan = samplePlan({ workflowId: 'profile-integration' });
  plan.stages[0].tasks[0].workerProfileId = beta.id;
  plan.stages[0].tasks[0].reviewerProfileId = alpha.id;

  const prepared = service.prepare(scope, plan);
  assert.equal(prepared.stages[0].tasks[0].workerProfileId, beta.id);
  assert.equal(prepared.stages[0].tasks[0].reviewerProfileId, alpha.id);
  assert.equal(calls.length, 0, 'prepare performs no model work');
  assert.deepEqual(hooks.slice(0, 2), [beta.id, alpha.id], 'hook checks owner and target');

  const result = await service.run(scope, plan);
  assert.equal(result.workflow.status, 'COMPLETED');
  assert.deepEqual(calls.map(({ role, targetProfileId }) => [role, targetProfileId]), [
    ['worker', beta.id],
    ['reviewer', alpha.id],
  ]);
  assert.notEqual(calls[0].executionId, calls[1].executionId, 'distinct calls and execution ids');
  assert.ok(hooks.filter((id) => id === beta.id).length >= 2, 'target is rechecked per dispatch');
  assert.ok(hooks.includes(alpha.id), 'owner is checked too');

  // Revoking the receiver grant denies prepare before any storage or model work.
  env.access.setInboundProfileIds(beta, []);
  const revoked = samplePlan({ workflowId: 'profile-integration-revoked' });
  revoked.stages[0].tasks[0].workerProfileId = beta.id;
  assert.throws(
    () => service.prepare(scope, revoked),
    (error) => error.status === 403 && error.code === 'WORKFLOW_FORBIDDEN'
  );
  assert.equal(calls.length, 2, 'no model work after revocation');
});

// ---------------------------------------------------------------------------
// Extension registration
// ---------------------------------------------------------------------------

const typeStub = `
const Type = {
  Object(properties) {
    return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
  },
  String(options = {}) { return { type: 'string', ...options }; },
  Integer(options = {}) { return { type: 'integer', ...options }; },
  Boolean(options = {}) { return { type: 'boolean', ...options }; },
  Unknown() { return {}; },
  Array(items, options = {}) { return { type: 'array', items, ...options }; },
  Union(variants) { return { anyOf: variants }; },
  Literal(value) { return { const: value, type: typeof value }; },
  Optional(schema) { return schema; },
};
`;

function loadExtensionModule() {
  const file = path.join(serverDir, 'extensions', 'cortex-workbench-capabilities.js');
  let source = fs.readFileSync(file, 'utf8');
  const needle = "import { Type } from 'typebox';";
  assert.ok(source.includes(needle), 'the extension imports TypeBox');
  source = source.replace(needle, typeStub);
  return import(dataUrl(source));
}

test('the extension exposes optional task Profile ids and a read-only choices tool', async () => {
  const registerCapabilities = (await loadExtensionModule()).default;
  const keys = ['CORTEX_CAPABILITY_TOKEN', 'CORTEX_CAPABILITY_URL', 'CORTEX_CAPABILITY_KIND', 'CORTEX_SUBAGENT'];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const setEnv = (values) => {
    for (const key of keys) {
      if (values[key] === undefined) delete process.env[key];
      else process.env[key] = values[key];
    }
  };
  const makeEngine = () => {
    const tools = [];
    return { tools, registerTool: (tool) => tools.push(tool), on: () => {} };
  };

  try {
    setEnv({
      CORTEX_CAPABILITY_TOKEN: 'capability-token',
      CORTEX_CAPABILITY_URL: 'http://127.0.0.1:9/api/workbench/capabilities/tool',
    });
    const main = makeEngine();
    registerCapabilities(main);
    const names = main.tools.map((tool) => tool.name);
    assert.equal(names.filter((name) => name === 'list_workflow_profiles').length, 1);
    assert.equal(names.filter((name) => name === 'run_staged_workflow').length, 1);

    const workflow = main.tools.find((tool) => tool.name === 'run_staged_workflow');
    const task = workflow.parameters.properties.stages.items.properties.tasks.items;
    assert.ok(task.properties.workerProfileId, 'workerProfileId is part of the task schema');
    assert.ok(task.properties.reviewerProfileId, 'reviewerProfileId is part of the task schema');
    assert.equal(task.properties.workerProfileId.maxLength, 64);
    assert.equal(task.properties.reviewerProfileId.maxLength, 64);

    const requests = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
      requests.push({ url: String(url), options });
      return { ok: true, status: 200, json: async () => ({ profiles: [{ id: 'alpha', isDefault: false }] }) };
    };
    try {
      const list = main.tools.find((tool) => tool.name === 'list_workflow_profiles');
      const result = await list.execute({}, {}, new AbortController().signal);
      assert.equal(requests.length, 1);
      assert.equal(JSON.parse(requests[0].options.body).tool, 'list_workflow_profiles');
      assert.equal(result.details.profiles[0].id, 'alpha');

      const plan = samplePlan();
      plan.stages[0].tasks[0].workerProfileId = 'beta';
      plan.stages[0].tasks[0].reviewerProfileId = 'alpha';
      await workflow.execute({}, plan, new AbortController().signal);
      const sent = JSON.parse(requests[1].options.body);
      assert.deepEqual(sent.stages[0].tasks[0].workerProfileId, 'beta');
      assert.deepEqual(sent.stages[0].tasks[0].reviewerProfileId, 'alpha');
    } finally {
      globalThis.fetch = realFetch;
    }

    const source = fs.readFileSync(
      path.join(serverDir, 'extensions', 'cortex-workbench-capabilities.js'),
      'utf8'
    );
    assert.match(source, /workerProfileId: Type\.Optional\(Type\.String\(/);
    assert.match(source, /reviewerProfileId: Type\.Optional\(Type\.String\(/);
    assert.doesNotMatch(source, /registerTool\(\{[\s\S]*name: 'grant_/);

    for (const kind of ['delegate', 'image', 'worker', 'reviewer', 'side']) {
      setEnv({
        CORTEX_CAPABILITY_TOKEN: 'capability-token',
        CORTEX_CAPABILITY_URL: 'http://127.0.0.1:9/api/workbench/capabilities/tool',
        CORTEX_CAPABILITY_KIND: kind,
      });
      const engine = makeEngine();
      registerCapabilities(engine);
      assert.equal(engine.tools.some((entry) => entry.name === 'list_workflow_profiles'), false, kind);
      assert.equal(engine.tools.some((entry) => entry.name === 'run_staged_workflow'), false, kind);
    }

    setEnv({
      CORTEX_CAPABILITY_TOKEN: 'capability-token',
      CORTEX_CAPABILITY_URL: 'http://127.0.0.1:9/api/workbench/capabilities/tool',
      CORTEX_SUBAGENT: '1',
    });
    const subagent = makeEngine();
    registerCapabilities(subagent);
    assert.equal(subagent.tools.length, 0);
  } finally {
    setEnv(previous);
  }
});

// ---------------------------------------------------------------------------
// Core wiring and UI source regressions
// ---------------------------------------------------------------------------

test('Core rechecks hook, grant and resolved Profile on every dispatch', () => {
  const core = fs.readFileSync(path.join(serverDir, 'cortex-core.mjs'), 'utf8');
  assert.match(core, /import \{ createWorkflowProfileAccess \} from '\.\/profile-capabilities\.mjs';/);
  assert.match(core, /const workflowProfiles = createWorkflowProfileAccess\(\{/);
  assert.match(core, /resolveProfile: \(id\) => profileRegistry\.resolve\(id\)/);
  assert.match(core, /listProfiles: \(\) => profileRegistry\.list\(\)/);
  assert.match(core, /function requireWorkflowProfile\(scope, profileId\)/);
  assert.match(core, /scope\.assertRoomParticipant\(requested\)/);
  assert.match(core, /workflowProfiles\.authorize\(owner, requested\)/);
  assert.match(
    core,
    /async function runWorkflowNode\(\{ scope, executionId, prompt, signal, targetProfileId \}\)/
  );
  assert.match(core, /requireWorkflowProfile\(scope, targetProfileId\)/);
  assert.match(core, /getDefaultTaskModel\(scope\.profile, scope\.workflowModel\)/);
  assert.match(core, /getDefaultTaskModel\(targetProfile\)/);
  assert.match(core, /profile: targetProfile/);
  assert.match(core, /workflowIsolation: true/);
  assert.match(core, /stateless: true/);
  assert.match(core, /authorizeProfile: requireWorkflowProfile/);
  assert.match(core, /workflowAccess: workflowProfiles/);
  assert.match(core, /workflows: capabilities\.workflows/);
  assert.match(core, /authorizeWorkflowProfile: requireWorkflowProfile/);
  assert.match(core, /runBotTurn: runProfileSessionPrompt/);

  const start = core.indexOf('async function runWorkflowNode(');
  const runtime = core.indexOf('const result = await runProfileSessionPrompt({', start);
  const end = core.indexOf('});', runtime);
  assert.ok(runtime > 0 && end > runtime);
  const runtimeCall = core.slice(runtime, end);
  assert.doesNotMatch(runtimeCall, /\b(extensions|tools|toolGrants|session|projectId|projectName|workspacePath|context)\s*:/);
  assert.doesNotMatch(runtimeCall, /allowTools|toolPolicy|mcp/i);
});

test('settings UI is opt-in, abort-safe and never collects secret values', () => {
  const panel = fs.readFileSync(
    path.join(srcDir, 'components', 'settings', 'WorkflowAccessSettings.tsx'),
    'utf8'
  );
  assert.match(panel, /readWorkflowAccess\(profileId, controller\.signal\)/);
  assert.match(panel, /controller\.abort\(\)/);
  assert.match(panel, /activeProfile\.current !== profileId/);
  assert.match(panel, /type="checkbox"/);
  assert.match(panel, /aria-label=\{`允许 \$\{profile\.id\} 将阶段协作任务交给此 Profile`\}/);
  assert.match(panel, /保存入站授权/);
  assert.match(panel, /撤销全部入站授权/);
  assert.match(panel, /不保存任何密钥/);
  assert.match(panel, /role="alert"/);
  assert.match(panel, /role="status"/);
  assert.doesNotMatch(panel, /type="password"|apiKey|secret/i);

  const wiring = fs.readFileSync(
    path.join(srcDir, 'components', 'settings', 'ProfileSettingsPanel.tsx'),
    'utf8'
  );
  assert.match(wiring, /import \{ WorkflowAccessSettings \}/);
  assert.match(wiring, /<WorkflowAccessSettings key=\{`workflow-\$\{profileId\}`\} profileId=\{profileId\} profiles=\{profiles\} \/>/);

  const api = fs.readFileSync(path.join(srcDir, 'lib', 'workflow-access.ts'), 'utf8');
  assert.match(api, /\/api\/workbench\/capabilities\/workflow-access/);
  assert.match(api, /new URLSearchParams\(\{ profile: profileId \}\)/);
  assert.match(api, /WORKBENCH_HEADERS/);
  assert.match(api, /cache: 'no-store'/);
  assert.match(api, /method: 'PATCH'/);
  assert.match(api, /inboundProfileIds: normalizeInboundProfileIds\(inboundProfileIds\)/);
  assert.match(api, /AbortSignal/);
});
