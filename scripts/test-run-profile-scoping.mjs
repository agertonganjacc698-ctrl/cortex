/**
 * P1c — Run / Goal profile boundary integration tests.
 *
 * These tests drive the real HTTP routes in server/cortex-core.mjs against a
 * temp HOME and temp workspace, with two named profiles plus the built-in
 * default profile. Run ids and session ids are deliberately shared across
 * profiles to prove every run route is scoped by profile.
 *
 * Run with: node --test scripts/test-run-profile-scoping.mjs
 *
 * Harness notes / assumptions:
 * - The server is spawned exactly like scripts/e2e-run-engine.mjs (temp HOME,
 *   temp CORTEX_WORKSPACE, free local port, mock engine entry). No real user
 *   home data and no external network are used.
 * - Fixture runs are seeded through the file-backed run store (the same helper
 *   the e2e uses) so Plan/Goal states can be exercised without model calls.
 * - "running" fixtures are seeded immediately after health and before any test
 *   creates a run: startup recovery intentionally pauses interrupted running
 *   runs, so they cannot be seeded before the server starts.
 * - The mock engine settles any accidentally started executor quickly. This
 *   keeps a test failure (e.g. an unscoped resume that really starts work)
 *   bounded instead of hanging on the real engine.
 * - Deterministic mid-request profile deletion cannot be forced through the
 *   public API without a test hook. Resolve-once is therefore asserted
 *   behaviorally: contradictory selectors must not re-route a request, and a
 *   request that awaits internally must still write to the profile resolved at
 *   its start.
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createRunStore, createRunRecord } from '../server/run-store.mjs';
import {
  criteriaFingerprint,
  canonicalWorkspacePath,
} from '../server/run-verifier.mjs';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ALPHA = 'alpha';
const BETA = 'beta';
const JSON_HEADERS = { 'Content-Type': 'application/json' };

const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-p1c-home-'));
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-p1c-workspace-'));
const cortexDir = path.join(tempHome, '.cortex');
fs.mkdirSync(cortexDir, { recursive: true });
const store = createRunStore(cortexDir);

let base = '';
let child = null;
let serverLog = '';

function iso() {
  return new Date().toISOString();
}

function makeTask(overrides = {}) {
  return {
    id: 'task-1',
    title: 'P1c 步骤',
    description: 'P1c 测试步骤',
    agentRole: 'worker',
    dependsOn: [],
    status: 'pending',
    attempts: 0,
    maxRetries: 0,
    ...overrides,
  };
}

function makePlan(id, { acceptance = [], tasks = [makeTask()] } = {}) {
  return {
    id: `plan-${id}`,
    version: 1,
    summary: 'P1c 种子计划',
    assumptions: [],
    openQuestions: [],
    acceptance,
    tasks,
    createdAt: iso(),
  };
}

function makeManualVerification() {
  return {
    at: iso(),
    status: 'manual',
    checks: [
      {
        id: 'crit-p1c',
        description: '人工确认 P1c 结果',
        type: 'manual',
        status: 'manual',
      },
    ],
    passed: 0,
    failed: 0,
    manual: 1,
    blocked: 0,
  };
}

/**
 * Seed one deterministic run directly into the file-backed store.
 * `profileId: null` deliberately omits the persisted field (legacy run).
 */
function seedRun({
  id,
  profileId = ALPHA,
  sessionId = 'seed-session',
  status = 'pending_approval',
  withPlan = true,
  approved = false,
  verification = null,
  acceptance = [],
  tasks,
} = {}) {
  const record = createRunRecord({
    id,
    mode: 'goal',
    prompt: `P1c ${id}`,
    sessionId,
    profileId: profileId ?? undefined,
    workspacePath: workspace,
    successCriteria: acceptance,
  });
  const plan = withPlan ? makePlan(id, { acceptance, tasks }) : null;
  let run = {
    ...record,
    status,
    plan,
    approvedPlanVersion: null,
    authorization: null,
    verification,
    stopReason: null,
    goal: { ...record.goal, status, successCriteria: acceptance },
  };
  if (approved) {
    run.approvedPlanVersion = 1;
    run.authorization = {
      approvedAt: iso(),
      planVersion: 1,
      approvedBy: 'user',
      permissionMode: 'full',
      criteriaHash: '',
      workspacePath: canonicalWorkspacePath(workspace),
    };
    run.authorization.criteriaHash = criteriaFingerprint(run);
  }
  if (profileId === null) delete run.profileId;
  store.createRun(run);
  return run;
}

// ---- Fixtures that are safe before startup recovery ------------------------
seedRun({
  id: 'run-legacy-default',
  profileId: null, // no persisted profileId: must belong to default only
  sessionId: 'legacy-default-session',
});
seedRun({
  id: 'run-default-list',
  profileId: 'default',
  sessionId: 'default-list-session',
});
seedRun({ id: 'run-alpha-list', profileId: ALPHA, sessionId: 'shared-list-session' });
seedRun({ id: 'run-beta-list', profileId: BETA, sessionId: 'shared-list-session' });

seedRun({ id: 'run-alpha-plan', sessionId: 'alpha-plan-session' });
seedRun({ id: 'run-alpha-approve', sessionId: 'alpha-approve-session' });
seedRun({
  id: 'run-alpha-resume',
  sessionId: 'alpha-resume-session',
  status: 'paused',
  approved: true,
});
seedRun({ id: 'run-alpha-pause', sessionId: 'alpha-pause-session' });
seedRun({ id: 'run-alpha-cancel', sessionId: 'alpha-cancel-session' });
seedRun({
  id: 'run-alpha-review',
  sessionId: 'alpha-review-session',
  status: 'awaiting_review',
  verification: makeManualVerification(),
});
seedRun({ id: 'run-alpha-subgoals', sessionId: 'alpha-subgoals-session' });
seedRun({ id: 'run-alpha-promote', sessionId: 'alpha-promote-session' });
seedRun({ id: 'run-alpha-g2', sessionId: 'alpha-g2-session' });
seedRun({ id: 'run-alpha-edit', sessionId: 'alpha-edit-session' });
seedRun({ id: 'run-alpha-resolve', sessionId: 'alpha-resolve-session' });

const mockEngine = `import fs from 'node:fs';
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  const lines = buffer.split('\\n');
  buffer = lines.pop() || '';
  for (const line of lines) {
    if (!line.trim()) continue;
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    if (message.type !== 'prompt') continue;
    const text = String(message.message || '');
    const plan = text.includes('执行计划生成器');
    const payload = plan
      ? { summary: 'p1c mock', acceptance: [{ description: '人工确认结果', type: 'manual' }], tasks: [] }
      : 'p1c mock task done';
    process.stdout.write(JSON.stringify({
      type: 'message_update',
      assistantMessageEvent: {
        type: 'text_delta',
        delta: plan ? JSON.stringify(payload) : payload,
      },
    }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');
    setTimeout(() => process.exit(0), 20);
  }
});
`;

const mockPath = path.join(tempHome, 'p1c-mock-engine.mjs');
fs.writeFileSync(mockPath, mockEngine, 'utf8');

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

async function api(pathname, options) {
  const response = await fetch(`${base}${pathname}`, options);
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data };
}

function postJson(pathname, body) {
  return api(pathname, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(body),
  });
}

function patchJson(pathname, body) {
  return api(pathname, {
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify(body),
  });
}

function withProfile(pathname, profile) {
  const separator = pathname.includes('?') ? '&' : '?';
  return `${pathname}${separator}profile=${encodeURIComponent(profile)}`;
}

function clone(value) {
  return structuredClone(value);
}

function assertNotFoundResponse(response, label) {
  const notFound =
    response.status === 404 ||
    (response.status === 400 && response.data?.code === 'not_found');
  assert.ok(
    notFound,
    `${label}: expected 404/not_found, got ${response.status} ${JSON.stringify(response.data)}`
  );
}

async function waitForHealth(timeoutMs = 15_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(`${base}/health`);
      if (response.ok) return;
    } catch {
      // server not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`core health timeout; log tail: ${serverLog.slice(-2000)}`);
}

before(async () => {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ['server/cortex-core.mjs'], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: tempHome,
      CORTEX_PORT: String(port),
      CORTEX_WORKSPACE: workspace,
      CORTEX_ENGINE_ENTRY: mockPath,
      CORTEX_DASHBOARD: '0',
      CORTEX_ALLOW_MULTI: '1',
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

  for (const id of [ALPHA, BETA]) {
    const created = await postJson('/api/profiles', { id });
    assert.equal(created.status, 200, `create profile ${id}: ${JSON.stringify(created.data)}`);
  }

  // Startup recovery must already have finished; running fixtures are seeded
  // now, before any test starts new plan generation writes.
  seedRun({
    id: 'run-alpha-running-shared',
    profileId: ALPHA,
    sessionId: 'shared-active-session',
    status: 'running',
    approved: true,
  });
  seedRun({
    id: 'run-alpha-running-create',
    profileId: ALPHA,
    sessionId: 'shared-create-session',
    status: 'running',
    approved: true,
  });
  seedRun({
    id: 'run-beta-running-shared',
    profileId: BETA,
    sessionId: 'shared-active-session',
    status: 'running',
    approved: true,
  });
  seedRun({
    id: 'run-default-running-shared',
    profileId: 'default',
    sessionId: 'default-shared-session',
    status: 'running',
    approved: true,
  });
  seedRun({
    id: 'run-beta-running-default-shared',
    profileId: BETA,
    sessionId: 'default-shared-session',
    status: 'running',
    approved: true,
  });
  seedRun({
    id: 'run-alpha-g1-hold',
    profileId: ALPHA,
    sessionId: 'g1-hold-session',
    status: 'running',
    approved: true,
  });
});

after(async () => {
  if (child) {
    const exited = new Promise((resolve) => child.once('exit', resolve));
    try {
      child.kill('SIGTERM');
    } catch {
      // already gone
    }
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 1500))]);
    try {
      child.kill('SIGKILL');
    } catch {
      // already gone
    }
  }
  for (const dir of [tempHome, workspace]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // best-effort temp cleanup
    }
  }
});

// ---------------------------------------------------------------------------
// 1. Lists
// ---------------------------------------------------------------------------
test('GET /api/runs scopes lists to one profile and defaults to default', async () => {
  // Identical sessionId in alpha and beta: the list must still split by profile.
  const alphaList = await api('/api/runs?profile=alpha&sessionId=shared-list-session');
  assert.equal(alphaList.status, 200);
  assert.deepEqual(
    alphaList.data.runs.map((run) => run.id),
    ['run-alpha-list']
  );

  const betaList = await api('/api/runs?profile=beta&sessionId=shared-list-session');
  assert.equal(betaList.status, 200);
  assert.deepEqual(
    betaList.data.runs.map((run) => run.id),
    ['run-beta-list']
  );

  // Missing ?profile defaults to the built-in profile.
  const defaultList = await api('/api/runs?sessionId=default-list-session');
  assert.equal(defaultList.status, 200);
  assert.deepEqual(
    defaultList.data.runs.map((run) => run.id),
    ['run-default-list']
  );
  const explicitDefault = await api(
    '/api/runs?profile=default&sessionId=default-list-session'
  );
  assert.deepEqual(
    explicitDefault.data.runs.map((run) => run.id),
    ['run-default-list']
  );

  // A persisted run with no profileId belongs to default only.
  const legacyDefault = await api('/api/runs?sessionId=legacy-default-session');
  assert.deepEqual(
    legacyDefault.data.runs.map((run) => run.id),
    ['run-legacy-default']
  );
  const legacyNamed = await api(
    '/api/runs?profile=alpha&sessionId=legacy-default-session'
  );
  assert.deepEqual(legacyNamed.data.runs, []);

  const alphaAll = await api('/api/runs?profile=alpha');
  assert.ok(
    !alphaAll.data.runs.some((run) => run.id === 'run-legacy-default'),
    'a run without profileId must not leak into a named profile list'
  );
  const defaultAll = await api('/api/runs');
  assert.ok(
    defaultAll.data.runs.every((run) => (run.profileId || 'default') === 'default'),
    'a list without ?profile must only return default-profile runs'
  );
  assert.ok(
    defaultAll.data.runs.some((run) => run.id === 'run-legacy-default'),
    'a run without profileId must appear in the default list'
  );
});

// ---------------------------------------------------------------------------
// 2. Detail
// ---------------------------------------------------------------------------
test('GET /api/runs/:id is visible only in its owning profile', async () => {
  const owning = await api('/api/runs/run-alpha-list?profile=alpha');
  assert.equal(owning.status, 200);
  assert.equal(owning.data.run.id, 'run-alpha-list');

  // Same run id under another named profile is not found.
  const cross = await api('/api/runs/run-alpha-list?profile=beta');
  assert.equal(cross.status, 404, JSON.stringify(cross.data));
  assert.match(JSON.stringify(cross.data), /not[ _-]?found|不存在/i);

  // Missing ?profile defaults to default, so a named-profile run is not found.
  const missing = await api('/api/runs/run-alpha-list');
  assert.equal(missing.status, 404, JSON.stringify(missing.data));

  // A default run is visible without a selector and hidden from a named profile.
  const defaultDetail = await api('/api/runs/run-default-list');
  assert.equal(defaultDetail.status, 200);
  assert.equal(defaultDetail.data.run.id, 'run-default-list');
  const defaultCross = await api('/api/runs/run-default-list?profile=beta');
  assert.equal(defaultCross.status, 404);
});

// ---------------------------------------------------------------------------
// 3. Create
// ---------------------------------------------------------------------------
test('POST /api/runs resolves the profile from query, legacy body, and rejects contradiction', async () => {
  // Query profile creates in that profile.
  const viaQuery = await postJson(withProfile('/api/runs', ALPHA), {
    mode: 'goal',
    prompt: '通过查询参数创建',
    sessionId: 'p1c-create-query-alpha',
  });
  assert.equal(viaQuery.status, 200, JSON.stringify(viaQuery.data));
  assert.equal(viaQuery.data.run.profileId, ALPHA);
  const queryDetail = await api(
    withProfile(`/api/runs/${viaQuery.data.run.id}`, ALPHA)
  );
  assert.equal(queryDetail.status, 200);
  const queryDetailOther = await api(
    withProfile(`/api/runs/${viaQuery.data.run.id}`, BETA)
  );
  assert.equal(queryDetailOther.status, 404);

  // Legacy client: body.profile without a query selector.
  const viaBody = await postJson('/api/runs', {
    mode: 'goal',
    prompt: '通过请求体 profile 创建',
    sessionId: 'p1c-create-legacy-body',
    profile: ALPHA,
  });
  assert.equal(viaBody.status, 200, JSON.stringify(viaBody.data));
  assert.equal(viaBody.data.run.profileId, ALPHA);

  // Contradictory query + body profiles are rejected, and nothing is created.
  const contradiction = await postJson(withProfile('/api/runs', ALPHA), {
    mode: 'goal',
    prompt: '相互矛盾的 profile',
    sessionId: 'p1c-create-contradiction',
    profile: BETA,
  });
  assert.ok(
    [400, 409].includes(contradiction.status),
    `contradictory profile selectors must be rejected, got ${contradiction.status} ${JSON.stringify(contradiction.data)}`
  );
  for (const [profile, label] of [
    [ALPHA, 'alpha'],
    [BETA, 'beta'],
    ['default', 'default'],
  ]) {
    const listed = await api(
      `/api/runs?sessionId=p1c-create-contradiction&profile=${profile}`
    );
    assert.deepEqual(listed.data.runs, [], `${label}: contradictory create must not persist a run`);
  }

  // Matching query and body profiles are accepted.
  const matching = await postJson(withProfile('/api/runs', ALPHA), {
    mode: 'goal',
    prompt: '两个选择器一致',
    sessionId: 'p1c-create-matching',
    profile: ALPHA,
  });
  assert.equal(matching.status, 200, JSON.stringify(matching.data));
  assert.equal(matching.data.run.profileId, ALPHA);
});

// ---------------------------------------------------------------------------
// 4. Mutations are scoped and side-effect free cross-profile
// ---------------------------------------------------------------------------
test('plan update, approve, resume, pause, cancel, review, subgoals and promote are profile-scoped', async () => {
  const cases = [
    {
      label: 'plan update',
      id: 'run-alpha-plan',
      request: () =>
        patchJson(withProfile('/api/runs/run-alpha-plan/plan', BETA), {
          summary: '越权计划修改',
          tasks: [{ title: '越权步骤', description: '不应写入' }],
        }),
    },
    {
      label: 'approve',
      id: 'run-alpha-approve',
      request: () =>
        postJson(withProfile('/api/runs/run-alpha-approve/approve', BETA), {
          planVersion: 1,
          permissionMode: 'full',
        }),
    },
    {
      label: 'resume',
      id: 'run-alpha-resume',
      request: () =>
        api(withProfile('/api/runs/run-alpha-resume/resume', BETA), {
          method: 'POST',
        }),
    },
    {
      label: 'pause',
      id: 'run-alpha-pause',
      request: () =>
        api(withProfile('/api/runs/run-alpha-pause/pause', BETA), {
          method: 'POST',
        }),
    },
    {
      label: 'cancel',
      id: 'run-alpha-cancel',
      request: () =>
        api(withProfile('/api/runs/run-alpha-cancel/cancel', BETA), {
          method: 'POST',
        }),
    },
    {
      label: 'review',
      id: 'run-alpha-review',
      request: () =>
        postJson(withProfile('/api/runs/run-alpha-review/review', BETA), {
          approved: true,
          note: '越权验收',
        }),
    },
    {
      label: 'subgoals',
      id: 'run-alpha-subgoals',
      request: () =>
        postJson(withProfile('/api/runs/run-alpha-subgoals/subgoals', BETA), {
          subgoals: ['越权子目标'],
        }),
    },
    {
      label: 'promote',
      id: 'run-alpha-promote',
      request: () =>
        api(withProfile('/api/runs/run-alpha-promote/promote', BETA), {
          method: 'POST',
        }),
    },
  ];

  for (const entry of cases) {
    const before = clone(store.getRun(entry.id));
    assert.ok(before, `${entry.label}: fixture ${entry.id} must exist`);
    const response = await entry.request();
    assertNotFoundResponse(response, entry.label);
    assert.deepEqual(
      store.getRun(entry.id),
      before,
      `${entry.label}: cross-profile request must leave the run byte-identical`
    );
  }
});

// ---------------------------------------------------------------------------
// 5. Identical session ids across profiles
// ---------------------------------------------------------------------------
test('identical sessionIds across profiles stay independent for create, pause and planning', async () => {
  const alphaRunningBefore = clone(store.getRun('run-alpha-running-shared'));
  const betaRunningBefore = clone(store.getRun('run-beta-running-shared'));
  assert.equal(alphaRunningBefore.status, 'running');
  assert.equal(betaRunningBefore.status, 'running');
  assert.equal(
    alphaRunningBefore.sessionId,
    betaRunningBefore.sessionId,
    'fixture precondition: identical sessionId across profiles'
  );

  // An active run in alpha must not block creation in beta with the same session.
  // A dedicated alpha-active session is used because beta also owns a running
  // fixture for the planning-pause half of this test.
  const createdBeta = await postJson(withProfile('/api/runs', BETA), {
    mode: 'goal',
    prompt: '同会话不同 profile 创建',
    sessionId: 'shared-create-session',
  });
  assert.equal(createdBeta.status, 200, JSON.stringify(createdBeta.data));
  assert.equal(createdBeta.data.run.profileId, BETA);

  // The one-active-goal guard still applies inside the same profile.
  const createdAlpha = await postJson(withProfile('/api/runs', ALPHA), {
    mode: 'goal',
    prompt: '同会话同 profile 创建',
    sessionId: 'shared-create-session',
  });
  assert.equal(createdAlpha.status, 409, JSON.stringify(createdAlpha.data));

  // A cross-profile pause must not touch beta's running run.
  const crossPause = await api(
    withProfile('/api/runs/run-beta-running-shared/pause', ALPHA),
    { method: 'POST' }
  );
  assertNotFoundResponse(crossPause, 'cross-profile pause');
  assert.deepEqual(store.getRun('run-beta-running-shared'), betaRunningBefore);

  // Entering planning in alpha pauses only alpha's same-session run.
  // The same profile is sent in both selectors so this works whether the route
  // reads body.profile (current G1 API) or the standard ?profile query.
  const enteredAlpha = await postJson(
    withProfile('/api/runs/planning-mode', ALPHA),
    {
      active: true,
      sessionId: 'shared-active-session',
      profile: ALPHA,
    }
  );
  assert.equal(enteredAlpha.status, 200, JSON.stringify(enteredAlpha.data));
  assert.equal(enteredAlpha.data.pausedRun.id, 'run-alpha-running-shared');
  const alphaPaused = store.getRun('run-alpha-running-shared');
  assert.equal(alphaPaused.status, 'paused');
  assert.ok(alphaPaused.planningHold, 'alpha run must be held for planning');
  assert.equal(alphaPaused.profileId, ALPHA);
  assert.deepEqual(
    store.getRun('run-beta-running-shared'),
    betaRunningBefore,
    'planning in alpha must not pause beta'
  );

  // Default and a named profile with the same sessionId are likewise independent.
  const defaultRunningBefore = clone(store.getRun('run-default-running-shared'));
  const betaDefaultBefore = clone(
    store.getRun('run-beta-running-default-shared')
  );
  assert.equal(defaultRunningBefore.status, 'running');
  assert.equal(betaDefaultBefore.status, 'running');
  const enteredDefault = await postJson(
    withProfile('/api/runs/planning-mode', 'default'),
    {
      active: true,
      sessionId: 'default-shared-session',
      profile: 'default',
    }
  );
  assert.equal(enteredDefault.status, 200, JSON.stringify(enteredDefault.data));
  assert.equal(enteredDefault.data.pausedRun.id, 'run-default-running-shared');
  assert.equal(store.getRun('run-default-running-shared').status, 'paused');
  assert.deepEqual(
    store.getRun('run-beta-running-default-shared'),
    betaDefaultBefore,
    'planning in default must not pause a named profile with the same session'
  );
  assert.equal(defaultRunningBefore.profileId, 'default');
});

// ---------------------------------------------------------------------------
// 6. profileId cannot be edited through PATCH
// ---------------------------------------------------------------------------
test('PATCH /plan cannot change run ownership to another profile', async () => {
  const before = clone(store.getRun('run-alpha-edit'));
  const response = await patchJson(
    withProfile('/api/runs/run-alpha-edit/plan', ALPHA),
    {
      profileId: BETA,
      summary: '尝试修改归属',
      tasks: [{ title: '修改后的步骤', description: '允许修改计划内容' }],
    }
  );
  assert.ok(
    response.status < 500,
    `profileId edit must be rejected or ignored, got ${response.status} ${JSON.stringify(response.data)}`
  );

  const after = store.getRun('run-alpha-edit');
  assert.equal(after.profileId, ALPHA, 'ownership must not change');
  if (response.status === 200) {
    assert.equal(response.data.run.profileId, ALPHA);
    assert.equal(after.plan.version, 2, 'ignored profileId edit may still update the plan');
  } else {
    assert.deepEqual(after, before, 'rejected profileId edit must not mutate the run');
  }

  const owningDetail = await api(
    withProfile('/api/runs/run-alpha-edit', ALPHA)
  );
  assert.equal(owningDetail.status, 200);
  const crossDetail = await api(withProfile('/api/runs/run-alpha-edit', BETA));
  assert.equal(crossDetail.status, 404, 'run must never become visible in beta');
});

// ---------------------------------------------------------------------------
// 7. Resolve-once behavior
// ---------------------------------------------------------------------------
test('a profile selected at request start stays bound for the whole request', async () => {
  // Contradictory selectors are rejected by the request before any write; the
  // request must not resolve to alpha, then re-resolve to beta or default.
  const contradiction = await postJson(withProfile('/api/runs', ALPHA), {
    prompt: 'resolve-once contradiction',
    sessionId: 'p1c-resolve-create',
    profile: BETA,
  });
  assert.ok([400, 409].includes(contradiction.status));
  for (const profile of [ALPHA, BETA, 'default']) {
    const listed = await api(
      `/api/runs?profile=${profile}&sessionId=p1c-resolve-create`
    );
    assert.deepEqual(
      listed.data.runs,
      [],
      `${profile}: a contradictory create must not fall back to another profile`
    );
  }

  // PATCH /plan awaits executor idleness internally. The run resolved from
  // ?profile=alpha must stay alpha even though the body names beta.
  const before = clone(store.getRun('run-alpha-resolve'));
  const edit = await patchJson(
    withProfile('/api/runs/run-alpha-resolve/plan', ALPHA),
    {
      profileId: BETA,
      summary: 'resolve-once 修改',
      tasks: [{ title: 'resolve-once 步骤', description: '保持 alpha 归属' }],
    }
  );
  assert.ok(
    edit.status < 500,
    `unexpected PATCH status ${edit.status} ${JSON.stringify(edit.data)}`
  );
  const after = store.getRun('run-alpha-resolve');
  assert.equal(after.profileId, ALPHA);
  if (edit.status === 200) {
    assert.equal(edit.data.run.profileId, ALPHA);
  } else {
    assert.ok(edit.status < 500, `unexpected PATCH error ${edit.status}`);
    assert.deepEqual(after, before);
  }
});

// ---------------------------------------------------------------------------
// 8. G1 regression
// ---------------------------------------------------------------------------
test('G1 regression: planning pause stays scoped and an explicit resume is required', async () => {
  // Explicit pause followed by a cross-profile resume: scoping survives the
  // pause, and resuming requires a fresh approval in the owning profile.
  const pausedByUser = await api(
    withProfile('/api/runs/run-alpha-pause/pause', ALPHA),
    { method: 'POST' }
  );
  assert.equal(pausedByUser.status, 200, JSON.stringify(pausedByUser.data));
  const userPaused = store.getRun('run-alpha-pause');
  assert.equal(userPaused.status, 'paused');
  assert.equal(userPaused.profileId, ALPHA);

  const crossUserResume = await api(
    withProfile('/api/runs/run-alpha-pause/resume', BETA),
    { method: 'POST' }
  );
  assertNotFoundResponse(crossUserResume, 'G1 post-pause cross-profile resume');
  assert.deepEqual(store.getRun('run-alpha-pause'), userPaused);

  const unapprovedResume = await api(
    withProfile('/api/runs/run-alpha-pause/resume', ALPHA),
    { method: 'POST' }
  );
  assert.equal(unapprovedResume.status, 409, JSON.stringify(unapprovedResume.data));
  assert.equal(store.getRun('run-alpha-pause').status, 'paused');
  assert.equal(store.getRun('run-alpha-pause').profileId, ALPHA);

  const before = clone(store.getRun('run-alpha-g1-hold'));
  assert.equal(before.status, 'running');
  assert.equal(before.profileId, ALPHA);

  const entered = await postJson(
    withProfile('/api/runs/planning-mode', ALPHA),
    {
      active: true,
      sessionId: 'g1-hold-session',
      profile: ALPHA,
    }
  );
  assert.equal(entered.status, 200, JSON.stringify(entered.data));
  assert.equal(entered.data.pausedRun.id, 'run-alpha-g1-hold');
  assert.ok(entered.data.pausedRun.planningHold, 'planningHold expected');
  const paused = store.getRun('run-alpha-g1-hold');
  assert.equal(paused.status, 'paused');
  assert.equal(paused.profileId, ALPHA);

  // A cross-profile resume is not found and cannot mutate the held run.
  const crossResume = await api(
    withProfile('/api/runs/run-alpha-g1-hold/resume', BETA),
    { method: 'POST' }
  );
  assertNotFoundResponse(crossResume, 'G1 cross-profile resume');
  assert.deepEqual(store.getRun('run-alpha-g1-hold'), paused);

  // Leaving planning never auto-resumes the held run.
  const exited = await postJson(
    withProfile('/api/runs/planning-mode', ALPHA),
    {
      active: false,
      sessionId: 'g1-hold-session',
      profile: ALPHA,
    }
  );
  assert.equal(exited.status, 200, JSON.stringify(exited.data));
  assert.equal(exited.data.heldRun.id, 'run-alpha-g1-hold');
  const stillPaused = store.getRun('run-alpha-g1-hold');
  assert.equal(stillPaused.status, 'paused');
  assert.ok(stillPaused.planningHold, 'hold is kept until an explicit resume');

  const owningDetail = await api(
    withProfile('/api/runs/run-alpha-g1-hold', ALPHA)
  );
  assert.equal(owningDetail.status, 200);
  const crossDetail = await api(
    withProfile('/api/runs/run-alpha-g1-hold', BETA)
  );
  assert.equal(crossDetail.status, 404);

  // Only an explicit, correctly scoped resume restarts the run.
  const resumed = await api(
    withProfile('/api/runs/run-alpha-g1-hold/resume', ALPHA),
    { method: 'POST' }
  );
  assert.equal(resumed.status, 200, JSON.stringify(resumed.data));
  assert.equal(resumed.data.run.profileId, ALPHA);
  assert.equal(resumed.data.run.planningHold, null);
});

// ---------------------------------------------------------------------------
// 9. G2 regression
// ---------------------------------------------------------------------------
test('G2 regression: approve requires pinned planVersion + permissionMode in the scoped profile', async () => {
  const id = 'run-alpha-g2';
  const before = clone(store.getRun(id));

  const invalidBodies = [
    ['empty body', {}, 400],
    ['missing permissionMode', { planVersion: 1 }, 400],
    ['missing planVersion', { permissionMode: 'full' }, 400],
    ['string planVersion', { planVersion: '1', permissionMode: 'full' }, 400],
    ['zero planVersion', { planVersion: 0, permissionMode: 'full' }, 400],
    ['invalid permissionMode', { planVersion: 1, permissionMode: 'root' }, 400],
    ['stale planVersion', { planVersion: 99, permissionMode: 'full' }, 409],
  ];

  for (const [label, body, expectedStatus] of invalidBodies) {
    const response = await postJson(
      withProfile(`/api/runs/${id}/approve`, ALPHA),
      body
    );
    assert.equal(
      response.status,
      expectedStatus,
      `${label}: ${JSON.stringify(response.data)}`
    );
    assert.deepEqual(
      store.getRun(id),
      before,
      `${label}: rejected approval must not persist any state`
    );
  }
  assert.equal(store.getRun(id).status, 'pending_approval');
  assert.equal(store.getRun(id).approvedPlanVersion, null);
  assert.equal(store.getRun(id).authorization, null);

  // A fully valid approval body is still not found under another profile.
  const cross = await postJson(
    withProfile(`/api/runs/${id}/approve`, BETA),
    { planVersion: 1, permissionMode: 'full' }
  );
  assertNotFoundResponse(cross, 'G2 cross-profile approve');
  assert.deepEqual(store.getRun(id), before);
});

// ---------------------------------------------------------------------------
// 10. Old-client compatibility
// ---------------------------------------------------------------------------
test('old clients without a profile selector default to the default profile', async () => {
  // List and detail without ?profile.
  const list = await api('/api/runs?sessionId=default-list-session');
  assert.deepEqual(
    list.data.runs.map((run) => run.id),
    ['run-default-list']
  );
  const detail = await api('/api/runs/run-default-list');
  assert.equal(detail.status, 200);
  const legacyDetail = await api('/api/runs/run-legacy-default');
  assert.equal(legacyDetail.status, 200);
  assert.equal(legacyDetail.data.run.id, 'run-legacy-default');

  // Create with no profile selector anywhere lands in default.
  const created = await postJson('/api/runs', {
    mode: 'goal',
    prompt: '旧客户端创建',
    sessionId: 'p1c-old-client-create',
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(created.data.run.profileId, 'default');

  const listed = await api('/api/runs?sessionId=p1c-old-client-create');
  assert.deepEqual(
    listed.data.runs.map((run) => run.id),
    [created.data.run.id]
  );
  const named = await api(
    `/api/runs?profile=${ALPHA}&sessionId=p1c-old-client-create`
  );
  assert.deepEqual(named.data.runs, []);
});
