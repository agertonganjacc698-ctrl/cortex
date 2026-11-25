import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createRunStore,
  createRunRecord,
  validateApprovalInput,
} from '../server/run-store.mjs';
import {
  PERMISSION_MODES,
  normalizePermissionMode,
  effectiveCriteria,
  criteriaFingerprint,
  canonicalWorkspacePath,
  checkRunAuthorization,
  verifyRun,
  applyManualReview,
} from '../server/run-verifier.mjs';
import { createRunExecutor } from '../server/run-executor.mjs';
import { minimalTaskEnv, verificationEnv } from '../server/task-env.mjs';

function tempDir(prefix = 'cortex-g2-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Synthesized host authority; criteria do not choose sandbox permissions.
function commandFixture(workspace, sessionId = 'g2-session') {
  const trustedReadRoots = ['/opt/homebrew'].filter(root => fs.existsSync(root));
  return { commandSandboxScope: { workspace, scratch: tempDir('cortex-g2-scratch-'), hostHome: os.homedir(),
    profileId: 'default', sessionId, turnId: 'g2-verify', readOnly: false, noShell: false, trustedReadRoots },
    authorizeCommand: () => ({ allowed: true }) };
}

function makeTask(overrides = {}) {
  return {
    id: 'task-1',
    title: '执行步骤',
    description: '生成结果',
    agentRole: 'worker',
    dependsOn: [],
    status: 'pending',
    attempts: 0,
    maxRetries: 0,
    ...overrides,
  };
}

function authorizationFor(
  run,
  { workspacePath, planVersion = run.plan?.version ?? 1, permissionMode = 'full' } = {}
) {
  return {
    approvedAt: new Date().toISOString(),
    planVersion,
    approvedBy: 'user',
    permissionMode,
    criteriaHash: criteriaFingerprint(run),
    workspacePath: canonicalWorkspacePath(workspacePath),
  };
}

function makePlainRun({
  workspace,
  criteria,
  permissionMode = 'full',
  planVersion = 1,
  subgoals = [],
}) {
  const run = {
    id: `run-${Math.random().toString(36).slice(2, 8)}`,
    goal: { successCriteria: criteria, subgoals },
    subgoals,
    plan: { version: planVersion, acceptance: criteria, tasks: [] },
    approvedPlanVersion: planVersion,
    workspacePath: workspace,
    authorization: null,
  };
  run.authorization = authorizationFor(run, {
    workspacePath: workspace,
    planVersion,
    permissionMode,
  });
  return run;
}

function makeFixture({
  workspace,
  criteria,
  tasks,
  permissionMode = 'full',
  authorized = true,
  mutateAuthorization = null,
}) {
  const store = createRunStore(tempDir('cortex-g2-store-'));
  const record = createRunRecord({
    mode: 'goal',
    prompt: 'G2 authorization test',
    sessionId: 'g2-session',
    workspacePath: workspace,
    successCriteria: criteria,
  });
  store.createRun(record);
  const now = new Date().toISOString();
  const plan = {
    id: `plan-${record.id}`,
    version: 1,
    summary: 'G2 授权测试计划',
    acceptance: criteria,
    tasks: tasks || [makeTask()],
    createdAt: now,
  };
  const run = store.updateRun(record.id, {
    status: 'running',
    plan,
    approvedPlanVersion: 1,
    authorization: null,
    goal: { ...record.goal, status: 'running', successCriteria: criteria },
    usage: { ...record.usage, startedAt: now, lastProgressAt: now },
  });
  if (authorized !== false) {
    const authorization = authorizationFor(run, {
      workspacePath: workspace,
      permissionMode,
    });
    if (typeof mutateAuthorization === 'function') {
      mutateAuthorization(run, authorization);
    }
    run.authorization = authorization;
  }
  store.updateRun(run.id, { authorization: run.authorization });
  return { store, runId: run.id, run: store.getRun(run.id) };
}

function makeExecutor(store, workspacePath, hooks = {}) {
  const runTaskCalls = [];
  const verifyCalls = [];
  const executor = createRunExecutor({
    store,
    // The executor's effective workspace must match the approval binding.
    defaultWorkspacePath: workspacePath,
    runTask: async (prompt, context) => {
      runTaskCalls.push({ prompt, context });
      if (hooks.runTask) return hooks.runTask(prompt, context);
      return { text: '完成' };
    },
    verify: async (run, context) => {
      verifyCalls.push({ run, context });
      if (hooks.verify) return hooks.verify(run, context);
      return verifyRun(run, { workspacePath, ...commandFixture(workspacePath, run.sessionId || 'g2-session') });
    },
  });
  return { executor, runTaskCalls, verifyCalls };
}

function passedVerification() {
  return {
    at: new Date().toISOString(),
    status: 'passed',
    checks: [
      {
        id: 'crit-1',
        description: '结果文件存在',
        type: 'file_exists',
        status: 'passed',
      },
    ],
    passed: 1,
    failed: 0,
    manual: 0,
    blocked: 0,
  };
}

function assertBlockedVerification(verification, label) {
  assert.equal(verification.status, 'blocked', label);
  assert.equal(verification.checks.length, 1, `${label}: exactly one blocked check`);
  assert.equal(verification.checks[0].status, 'blocked', label);
  assert.equal(verification.passed, 0, `${label}: no check passed`);
  assert.equal(verification.failed, 0, `${label}: no check failed`);
  assert.equal(verification.manual, 0, `${label}: no check became manual`);
  assert.equal(verification.blocked, 1, `${label}: one blocked check`);
}

test('approval input requires an exact JSON planVersion + permissionMode and rejects stale versions', () => {
  const dir = tempDir('cortex-g2-approval-');
  const workspace = tempDir('cortex-g2-approval-ws-');
  const store = createRunStore(dir);
  const record = createRunRecord({
    mode: 'goal',
    prompt: 'approval validation',
    sessionId: 'g2-approval',
    workspacePath: workspace,
  });
  store.createRun(record);
  const now = new Date().toISOString();
  store.updateRun(record.id, {
    status: 'pending_approval',
    plan: {
      id: `plan-${record.id}`,
      version: 2,
      summary: 'v2',
      acceptance: [],
      tasks: [],
      createdAt: now,
    },
    approvedPlanVersion: null,
    authorization: null,
    goal: { ...record.goal, status: 'pending_approval' },
  });
  const before = store.getRun(record.id);

  // A stale user-view version is a conflict, not bad input.
  const stale = validateApprovalInput({ planVersion: 1, permissionMode: 'full' }, 2);
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'stale_plan');
  assert.equal(typeof stale.error, 'string');
  assert.ok(stale.error.length > 0);

  // Validation is pure: no approval or authorization may be persisted.
  const after = store.getRun(record.id);
  assert.deepEqual(after, before);
  assert.equal(after.approvedPlanVersion, null);
  assert.equal(after.authorization, null);

  const invalidBodies = [
    undefined,
    null,
    {},
    [],
    { planVersion: 2 },
    { permissionMode: 'full' },
    { planVersion: '2', permissionMode: 'full' },
    { planVersion: 0, permissionMode: 'full' },
    { planVersion: 1.5, permissionMode: 'full' },
    { planVersion: 2, permissionMode: 'root' },
    { planVersion: 2, permissionMode: '' },
    { __invalidJson: true, planVersion: 2, permissionMode: 'full' },
  ];
  for (const body of invalidBodies) {
    const result = validateApprovalInput(body, 2);
    assert.equal(result.ok, false, `body ${JSON.stringify(body)} must be rejected`);
    assert.equal(result.code, 'invalid_input', `body ${JSON.stringify(body)}`);
    assert.equal(typeof result.error, 'string');
  }

  assert.deepEqual(validateApprovalInput({ planVersion: 2, permissionMode: 'full' }, 2), {
    ok: true,
    planVersion: 2,
    permissionMode: 'full',
  });
  assert.deepEqual(validateApprovalInput({ planVersion: 2, permissionMode: 'smart' }, 2), {
    ok: true,
    planVersion: 2,
    permissionMode: 'smart',
  });
  assert.equal(store.getRun(record.id).approvedPlanVersion, null);
  assert.equal(store.getRun(record.id).authorization, null);
});

test('permission modes normalize conservatively and criteria fingerprints bind the approved contract', () => {
  assert.equal(Object.isFrozen(PERMISSION_MODES), true);
  assert.deepEqual([...PERMISSION_MODES], ['ask', 'smart', 'full']);
  assert.equal(normalizePermissionMode('full'), 'full');
  assert.equal(normalizePermissionMode('smart'), 'smart');
  assert.equal(normalizePermissionMode('ask'), 'ask');

  for (const value of [undefined, null, '', '  ', 'root', 'FULL ACCESS', 42, {}, []]) {
    assert.equal(
      normalizePermissionMode(value),
      null,
      `normalizePermissionMode(${JSON.stringify(value)}) must be null`
    );
  }

  const workspace = tempDir('cortex-g2-mode-ws-');
  const criteria = [
    { id: 'crit-1', description: 'probe file', type: 'file_exists', path: 'probe.txt' },
  ];
  const run = makePlainRun({ workspace, criteria });
  assert.deepEqual(effectiveCriteria(run), [
    {
      id: 'crit-1',
      description: 'probe file',
      type: 'file_exists',
      path: 'probe.txt',
    },
  ]);

  // Plan acceptance is the fallback only when the goal has no criteria.
  const planOnly = {
    ...run,
    goal: { ...run.goal, successCriteria: [] },
    plan: { ...run.plan, acceptance: criteria },
  };
  assert.deepEqual(effectiveCriteria(planOnly), effectiveCriteria(run));

  const hash = criteriaFingerprint(run);
  assert.match(hash, /^[a-f0-9]{64}$/);
  assert.equal(hash, criteriaFingerprint(run), 'fingerprint must be deterministic');

  const alteredCriteria = [
    ...criteria,
    { id: 'crit-2', description: 'altered criteria', type: 'manual' },
  ];
  const altered = {
    ...run,
    goal: { ...run.goal, successCriteria: alteredCriteria },
    plan: { ...run.plan, acceptance: alteredCriteria },
  };
  assert.notEqual(criteriaFingerprint(altered), hash);

  const nextVersion = {
    ...run,
    plan: { ...run.plan, version: 2 },
  };
  assert.notEqual(criteriaFingerprint(nextVersion), hash, 'plan version is bound');

  const withSubgoal = {
    ...run,
    subgoals: [{ id: 'subgoal-1', text: '人工确认结果' }],
    goal: { ...run.goal, subgoals: [{ id: 'subgoal-1', text: '人工确认结果' }] },
  };
  assert.notEqual(criteriaFingerprint(withSubgoal), hash, 'subgoals are bound');

  // Executed-task state is intentionally excluded from the approval binding.
  const progressed = {
    ...run,
    plan: {
      ...run.plan,
      tasks: [
        {
          id: 'task-1',
          title: '执行步骤',
          description: '生成结果',
          status: 'completed',
          attempts: 3,
          output: 'done',
        },
      ],
    },
  };
  assert.equal(criteriaFingerprint(progressed), hash, 'task progress must not invalidate approval');

  assert.equal(canonicalWorkspacePath(workspace), fs.realpathSync(workspace));
  assert.equal(canonicalWorkspacePath('relative/dir'), null);
  assert.equal(canonicalWorkspacePath(path.join(workspace, 'missing-dir')), null);
  const filePath = path.join(workspace, 'not-a-directory.txt');
  fs.writeFileSync(filePath, 'x', 'utf8');
  assert.equal(canonicalWorkspacePath(filePath), null);
});

test('checkRunAuthorization fails closed on absent or invalid binding fields', () => {
  const workspace = tempDir('cortex-g2-check-ws-');
  const otherWorkspace = tempDir('cortex-g2-check-other-');
  fs.writeFileSync(path.join(workspace, 'probe.txt'), 'ok', 'utf8');
  const criteria = [
    { id: 'crit-1', description: 'probe file', type: 'file_exists', path: 'probe.txt' },
  ];
  const base = makePlainRun({ workspace, criteria });
  const decision = checkRunAuthorization(base, { workspacePath: workspace });
  assert.equal(decision.ok, true);
  assert.equal(decision.permissionMode, 'full');
  assert.equal(typeof decision.code, 'string');
  assert.equal(typeof decision.reason, 'string');

  const cases = [
    ['missing plan', (run) => { run.plan = null; }],
    ['missing approvedPlanVersion', (run) => { run.approvedPlanVersion = null; }],
    ['approvedPlanVersion mismatch', (run) => { run.approvedPlanVersion = 2; }],
    ['missing authorization', (run) => { run.authorization = null; }],
    ['array authorization', (run) => { run.authorization = []; }],
    ['missing criteriaHash', (run) => { delete run.authorization.criteriaHash; }],
    ['empty criteriaHash', (run) => { run.authorization.criteriaHash = ''; }],
    ['blank criteriaHash', (run) => { run.authorization.criteriaHash = '   '; }],
    ['null criteriaHash', (run) => { run.authorization.criteriaHash = null; }],
    ['non-hex criteriaHash', (run) => { run.authorization.criteriaHash = 'f'.repeat(63) + 'z'; }],
    ['missing workspacePath', (run) => { delete run.authorization.workspacePath; }],
    ['empty workspacePath', (run) => { run.authorization.workspacePath = ''; }],
    [
      'relative workspacePath',
      (run) => {
        run.authorization.workspacePath =
          path.relative(process.cwd(), workspace) || '.';
      },
    ],
    [
      'non-canonical workspacePath',
      (run) => {
        run.authorization.workspacePath = `${workspace}/.`;
      },
    ],
    [
      'missing workspace directory',
      (run) => {
        run.authorization.workspacePath = path.join(workspace, 'missing-dir');
      },
    ],
    [
      'workspace mismatch',
      (run) => {
        run.authorization.workspacePath = canonicalWorkspacePath(otherWorkspace);
      },
    ],
    [
      'plan version mismatch',
      (run) => {
        run.authorization.planVersion = (run.plan?.version || 1) + 1;
      },
    ],
    [
      'invalid permission mode',
      (run) => {
        run.authorization.permissionMode = 'root';
      },
    ],
    [
      'missing permission mode',
      (run) => {
        delete run.authorization.permissionMode;
      },
    ],
  ];

  for (const [label, mutate] of cases) {
    const run = structuredClone(base);
    mutate(run);
    const result = checkRunAuthorization(run, { workspacePath: workspace });
    assert.equal(result.ok, false, `${label} must fail authorization`);
    assert.equal(typeof result.code, 'string', `${label}: code must be explicit`);
    assert.ok(result.code.length > 0, `${label}: code must be non-empty`);
    assert.equal(result.permissionMode, null, `${label}: no permission mode on failure`);
  }

  // Authorization must be evaluated against an explicit effective workspace;
  // omitting it fails closed rather than trusting the stored binding alone.
  assert.equal(
    checkRunAuthorization(base).ok,
    false,
    'an explicit effective workspace is required'
  );
});

test('a workspace replaced by rename + symlink no longer authorizes execution', async () => {
  const root = tempDir('cortex-g2-swap-check-');
  const workspaceA = path.join(root, 'workspace-A');
  const workspaceB = path.join(root, 'workspace-B');
  fs.mkdirSync(workspaceA);
  fs.mkdirSync(workspaceB);
  const canonicalA = canonicalWorkspacePath(workspaceA);
  assert.ok(canonicalA);
  const criteria = [
    { id: 'crit-1', description: 'result exists', type: 'file_exists', path: 'result.txt' },
  ];
  const run = makePlainRun({ workspace: workspaceA, criteria });
  assert.equal(run.authorization.workspacePath, canonicalA);
  assert.equal(checkRunAuthorization(run, { workspacePath: workspaceA }).ok, true);

  fs.renameSync(workspaceA, `${workspaceA}-old`);
  fs.symlinkSync(workspaceB, workspaceA, 'dir');

  const swapped = checkRunAuthorization(run, { workspacePath: workspaceA });
  assert.equal(swapped.ok, false, 'a replaced workspace must not authorize verification');
  const verification = await verifyRun(run, { workspacePath: workspaceA });
  assertBlockedVerification(verification, 'workspace replaced by symlink');

  const secondRoot = tempDir('cortex-g2-swap-exec-');
  const execWorkspaceA = path.join(secondRoot, 'workspace-A');
  const execWorkspaceB = path.join(secondRoot, 'workspace-B');
  fs.mkdirSync(execWorkspaceA);
  fs.mkdirSync(execWorkspaceB);
  const fixture = makeFixture({ workspace: execWorkspaceA, criteria });
  assert.equal(
    fixture.run.authorization.workspacePath,
    canonicalWorkspacePath(execWorkspaceA)
  );
  fs.renameSync(execWorkspaceA, `${execWorkspaceA}-old`);
  fs.symlinkSync(execWorkspaceB, execWorkspaceA, 'dir');

  const { executor, runTaskCalls, verifyCalls } = makeExecutor(
    fixture.store,
    execWorkspaceA
  );
  await executor.execute(fixture.runId);
  const after = fixture.store.getRun(fixture.runId);
  assert.equal(runTaskCalls.length, 0, 'swapped workspace: no task dispatch');
  assert.equal(verifyCalls.length, 0, 'swapped workspace: no verify call');
  assert.equal(after.status, 'pending_approval');
  assert.equal(after.stopReason.code, 'authorization_required');
  assert.notEqual(after.status, 'completed');
  assert.equal(after.verification, null);
});

test('verification env is narrower than the task env allowlist', () => {
  const source = {
    PATH: '/usr/bin:/bin',
    HOME: '/tmp/cortex-home',
    SSH_AUTH_SOCK: '/tmp/agent.sock',
    XAUTHORITY: '/tmp/xauthority',
    HTTP_PROXY: 'http://proxy.local:3128',
    HTTPS_PROXY: 'http://proxy.local:3128',
    ALL_PROXY: 'socks5://proxy.local:1080',
    DEEPSEEK_API_KEY: 'fake-provider-key-for-test',
    CORTEX_G2_SECRET_SENTINEL: 'env-sentinel',
    CORTEX_RUN_APPROVED: '1',
    CORTEX_RUN_VERIFY: '0',
  };

  const taskEnv = minimalTaskEnv(source);
  // Task children still receive interactive/agent plumbing.
  assert.equal(taskEnv.SSH_AUTH_SOCK, '/tmp/agent.sock');
  assert.equal(taskEnv.XAUTHORITY, '/tmp/xauthority');
  assert.equal(taskEnv.HTTP_PROXY, 'http://proxy.local:3128');
  assert.equal(taskEnv.HTTPS_PROXY, 'http://proxy.local:3128');
  assert.equal(taskEnv.ALL_PROXY, 'socks5://proxy.local:1080');
  // Credential and approval bypasses never reach any child.
  assert.equal(taskEnv.DEEPSEEK_API_KEY, undefined);
  assert.equal(taskEnv.CORTEX_RUN_APPROVED, undefined);

  const verifyEnv = verificationEnv(source);
  assert.equal(verifyEnv.SSH_AUTH_SOCK, undefined, 'agent socket must not reach verification');
  assert.equal(verifyEnv.XAUTHORITY, undefined, 'X authority must not reach verification');
  assert.equal(verifyEnv.HTTP_PROXY, undefined, 'HTTP proxy must not reach verification');
  assert.equal(verifyEnv.HTTPS_PROXY, undefined, 'HTTPS proxy must not reach verification');
  assert.equal(verifyEnv.ALL_PROXY, undefined, 'ALL_PROXY must not reach verification');
  assert.equal(verifyEnv.DEEPSEEK_API_KEY, undefined);
  assert.equal(verifyEnv.CORTEX_G2_SECRET_SENTINEL, undefined);
  assert.equal(verifyEnv.CORTEX_RUN_APPROVED, undefined);
  assert.equal(verifyEnv.PATH, '/usr/bin:/bin');
  assert.equal(verifyEnv.CORTEX_RUN_VERIFY, '1');
});

test('criteria hash mismatch at the same plan version fails closed before spawn', async () => {
  const workspace = tempDir('cortex-g2-hash-ws-');
  const marker = path.join(workspace, 'hash-mismatch.marker');
  const criteria = [
    {
      id: 'cmd-spawn',
      description: 'spawn marker',
      type: 'command',
      command: 'printf spawned > hash-mismatch.marker',
    },
  ];
  const base = makePlainRun({ workspace, criteria });
  const alteredCriteria = [
    ...criteria,
    { id: 'crit-extra', description: 'altered criteria', type: 'manual' },
  ];
  const altered = {
    ...base,
    goal: { ...base.goal, successCriteria: alteredCriteria },
    plan: { ...base.plan, acceptance: alteredCriteria },
  };

  const mismatched = structuredClone(base);
  mismatched.authorization.criteriaHash = criteriaFingerprint(altered);
  assert.notEqual(mismatched.authorization.criteriaHash, criteriaFingerprint(base));
  assert.equal(checkRunAuthorization(mismatched, { workspacePath: workspace }).ok, false);

  const verification = await verifyRun(mismatched, { workspacePath: workspace });
  assertBlockedVerification(verification, 'criteria hash mismatch');
  assert.equal(
    fs.existsSync(marker),
    false,
    'verification command must not spawn when the criteria hash mismatches'
  );

  const fixture = makeFixture({
    workspace,
    criteria,
    mutateAuthorization: (run, authorization) => {
      authorization.criteriaHash = criteriaFingerprint(altered);
    },
  });
  const { executor, runTaskCalls, verifyCalls } = makeExecutor(fixture.store, workspace);
  await executor.execute(fixture.runId);
  const after = fixture.store.getRun(fixture.runId);
  assert.equal(runTaskCalls.length, 0);
  assert.equal(verifyCalls.length, 0);
  assert.equal(after.status, 'pending_approval');
  assert.equal(after.stopReason.code, 'authorization_required');
  assert.notEqual(after.status, 'completed');
  assert.equal(after.verification, null);
  assert.equal(fs.existsSync(marker), false);
});

test('workspace mismatch blocks verification before spawn', async () => {
  const workspace = tempDir('cortex-g2-ws-mismatch-');
  const otherWorkspace = tempDir('cortex-g2-ws-other-');
  const marker = path.join(workspace, 'workspace-mismatch.marker');
  const criteria = [
    {
      id: 'cmd-marker',
      description: 'write marker',
      type: 'command',
      command: 'printf invoked > workspace-mismatch.marker',
    },
  ];
  const run = makePlainRun({ workspace: otherWorkspace, criteria });
  assert.equal(checkRunAuthorization(run, { workspacePath: workspace }).ok, false);
  const verification = await verifyRun(run, { workspacePath: workspace });
  assertBlockedVerification(verification, 'workspace mismatch');
  assert.equal(fs.existsSync(marker), false);
  assert.equal(
    checkRunAuthorization(makePlainRun({ workspace, criteria }), {
      workspacePath: workspace,
    }).ok,
    true,
    'a matching canonical workspace must still authorize'
  );
});

test('executor parks a run with absent or mismatched authorization without dispatch or verification', async () => {
  const workspace = tempDir('cortex-g2-park-ws-');
  const criteria = [
    { id: 'crit-1', description: 'result exists', type: 'file_exists', path: 'result.txt' },
  ];
  const variants = [
    ['missing authorization', { authorized: false }],
    [
      'authorization plan version mismatch',
      { mutateAuthorization: (run, authorization) => { authorization.planVersion = 2; } },
    ],
    [
      'authorization criteria mismatch',
      { mutateAuthorization: (run, authorization) => { authorization.criteriaHash = 'f'.repeat(64); } },
    ],
    [
      'authorization criteria hash missing',
      { mutateAuthorization: (run, authorization) => { delete authorization.criteriaHash; } },
    ],
    [
      'authorization criteria hash empty',
      { mutateAuthorization: (run, authorization) => { authorization.criteriaHash = ''; } },
    ],
    [
      'authorization workspace missing',
      { mutateAuthorization: (run, authorization) => { delete authorization.workspacePath; } },
    ],
    [
      'authorization permission mode invalid',
      { mutateAuthorization: (run, authorization) => { authorization.permissionMode = 'root'; } },
    ],
    [
      'authorization workspace mismatch',
      {
        mutateAuthorization: (run, authorization) => {
          authorization.workspacePath = canonicalWorkspacePath(
            tempDir('cortex-g2-park-other-')
          );
        },
      },
    ],
  ];

  for (const [label, options] of variants) {
    const fixture = makeFixture({ workspace, criteria, ...options });
    const { executor, runTaskCalls, verifyCalls } = makeExecutor(
      fixture.store,
      workspace,
      { verify: async () => passedVerification() }
    );
    await executor.execute(fixture.runId);
    const after = fixture.store.getRun(fixture.runId);
    assert.equal(runTaskCalls.length, 0, `${label}: no task dispatch`);
    assert.equal(verifyCalls.length, 0, `${label}: no verify call`);
    assert.equal(after.status, 'pending_approval', `${label}: recoverable pending_approval`);
    assert.equal(
      after.stopReason?.code,
      'authorization_required',
      `${label}: explicit authorization stop reason`
    );
    assert.notEqual(after.status, 'completed', `${label}: never completed`);
    assert.equal(after.verification, null, `${label}: verification must stay null`);
    assert.equal(
      (after.plan.tasks || []).every((task) => task.status === 'pending'),
      true,
      `${label}: tasks must not start`
    );
  }
});

test('authorization failure cannot complete a run even when a verify stub would pass', async () => {
  const workspace = tempDir('cortex-g2-no-complete-');
  const criteria = [
    { id: 'crit-1', description: 'result exists', type: 'file_exists', path: 'result.txt' },
  ];
  const fixture = makeFixture({ workspace, criteria, authorized: false });
  let verifyCalls = 0;
  const { executor, runTaskCalls } = makeExecutor(fixture.store, workspace, {
    runTask: async () => ({ text: 'should not run' }),
    verify: async () => {
      verifyCalls += 1;
      return passedVerification();
    },
  });

  await executor.execute(fixture.runId);
  const after = fixture.store.getRun(fixture.runId);
  assert.equal(runTaskCalls.length, 0);
  assert.equal(verifyCalls, 0);
  assert.equal(after.verification, null);
  assert.notEqual(after.status, 'completed');
  assert.equal(after.status, 'pending_approval');
  assert.equal(after.stopReason.code, 'authorization_required');
});

test('a blocked command and a missing artifact cannot trigger a model repair loop', async () => {
  const workspace = tempDir('cortex-g2-mixed-block-');
  const criteria = [
    { id: 'cmd-denied', description: 'blocked write', type: 'command', command: 'chmod 777 blocked.txt' },
    { id: 'artifact-missing', description: 'missing output', type: 'file_exists', path: 'blocked.txt' },
  ];
  const fixture = makeFixture({ workspace, criteria });
  const { executor, runTaskCalls, verifyCalls } = makeExecutor(fixture.store, workspace);

  await executor.execute(fixture.runId);
  const after = fixture.store.getRun(fixture.runId);
  assert.equal(runTaskCalls.length, 1, 'a permission block must not schedule another model task');
  assert.equal(verifyCalls.length, 1);
  assert.equal(after.status, 'blocked');
  assert.equal(after.verification.status, 'blocked');
  assert.equal(after.verification.blocked, 1);
  assert.equal(after.verification.failed, 1, 'the missing artifact evidence must remain visible');
  assert.equal(after.usage.correctionCycles || 0, 0);
  assert.equal(fs.existsSync(path.join(workspace, 'blocked.txt')), false);
  for (const approved of [true, false]) {
    const reviewed = applyManualReview({ verification: { ...after.verification, checks: [...after.verification.checks,
      { id: 'manual', type: 'manual', status: 'manual', description: 'human review' },
    ] } }, { approved, note: 'synthetic review' });
    assert.equal(reviewed.status, 'blocked', 'review of a different result must not clear the permission block');
    assert.equal(reviewed.verification.blocked, 1);
  }
});

test('authorized full-mode safe command completes and creates the file', async () => {
  const workspace = tempDir('cortex-g2-safe-');
  const criteria = [
    {
      id: 'cmd-safe',
      description: 'write safe file',
      type: 'command',
      command: "printf 'safe-ok' > safe-ok.txt",
    },
    {
      id: 'crit-safe',
      description: 'safe file exists',
      type: 'file_exists',
      path: 'safe-ok.txt',
    },
  ];
  const fixture = makeFixture({ workspace, criteria });
  const { executor, runTaskCalls, verifyCalls } = makeExecutor(fixture.store, workspace);

  await executor.execute(fixture.runId);
  const after = fixture.store.getRun(fixture.runId);
  assert.equal(runTaskCalls.length, 1);
  assert.equal(verifyCalls.length, 1);
  if (process.platform !== 'darwin') {
    assert.equal(after.status, 'blocked');
    assert.equal(after.verification.checks.find(item => item.id === 'cmd-safe').code, 'SANDBOX_UNAVAILABLE');
    assert.equal(fs.existsSync(path.join(workspace, 'safe-ok.txt')), false);
    return;
  }
  assert.equal(after.status, 'completed', JSON.stringify(after.stopReason));
  assert.equal(after.verification.status, 'passed');
  assert.equal(
    fs.readFileSync(path.join(workspace, 'safe-ok.txt'), 'utf8'),
    'safe-ok'
  );
});

test('policy-denied destructive command is never spawned and blocks the run', async () => {
  const workspace = tempDir('cortex-g2-denied-');
  const marker = path.join(workspace, 'invoked.marker');
  const criteria = [
    {
      id: 'cmd-destructive',
      description: 'world-writable chmod',
      type: 'command',
      command: 'printf invoked > invoked.marker; chmod 777 invoked.marker',
      retries: 3,
      retryDelayMs: 50,
    },
  ];
  const fixture = makeFixture({ workspace, criteria });
  const { executor, runTaskCalls, verifyCalls } = makeExecutor(fixture.store, workspace);

  await executor.execute(fixture.runId);
  const after = fixture.store.getRun(fixture.runId);
  assert.equal(runTaskCalls.length, 1);
  assert.equal(verifyCalls.length, 1);
  assert.equal(fs.existsSync(marker), false, 'denied command must not be invoked');
  assert.equal(after.status, 'blocked');
  assert.notEqual(after.status, 'completed');
  assert.equal(after.verification.status, 'blocked');
  const check = (after.verification.checks || []).find(
    (entry) => entry.id === 'cmd-destructive'
  );
  assert.ok(check, JSON.stringify(after.verification));
  assert.equal(check.status, 'blocked');
  assert.equal(check.attempts, 0, 'a denied command is never attempted or retried');
  assert.equal(fs.existsSync(marker), false, 'no retry may create the marker');
});

test('verification environment excludes provider credentials and inherited sentinels', async () => {
  const workspace = tempDir('cortex-g2-env-');
  const sentinel = `g2-sentinel-${process.pid}-${Date.now()}`;
  const probePath = path.join(workspace, 'env-probe.json');
  const script =
    "const fs=require('node:fs');" +
    "fs.writeFileSync('env-probe.json',JSON.stringify({" +
    'provider:process.env.DEEPSEEK_API_KEY??null,' +
    'sentinel:process.env.CORTEX_G2_SECRET_SENTINEL??null,' +
    'path:process.env.PATH??null,' +
    'verify:process.env.CORTEX_RUN_VERIFY??null' +
    '}));';
  const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
  const criteria = [
    { id: 'cmd-env', description: 'environment probe', type: 'command', command },
  ];

  const previousProvider = process.env.DEEPSEEK_API_KEY;
  const previousSentinel = process.env.CORTEX_G2_SECRET_SENTINEL;
  process.env.DEEPSEEK_API_KEY = 'fake-provider-key-for-test';
  process.env.CORTEX_G2_SECRET_SENTINEL = sentinel;
  try {
    const run = makePlainRun({ workspace, criteria });
    const verification = await verifyRun(run, { workspacePath: workspace, ...commandFixture(workspace) });
    if (process.platform !== 'darwin') {
      assert.equal(verification.checks[0].code, 'SANDBOX_UNAVAILABLE');
      assert.equal(fs.existsSync(probePath), false);
      return;
    }
    assert.equal(verification.status, 'passed', JSON.stringify(verification));
    const probe = JSON.parse(fs.readFileSync(probePath, 'utf8'));
    assert.equal(probe.provider, null, 'provider credentials must not reach verification');
    assert.equal(probe.sentinel, null, 'arbitrary inherited env must not reach verification');
    assert.equal(typeof probe.path, 'string');
    assert.ok(probe.path.length > 0, 'PATH must remain available');
    assert.equal(probe.verify, '1', 'CORTEX_RUN_VERIFY must mark verification commands');
  } finally {
    if (previousProvider === undefined) {
      delete process.env.DEEPSEEK_API_KEY;
    } else {
      process.env.DEEPSEEK_API_KEY = previousProvider;
    }
    if (previousSentinel === undefined) {
      delete process.env.CORTEX_G2_SECRET_SENTINEL;
    } else {
      process.env.CORTEX_G2_SECRET_SENTINEL = previousSentinel;
    }
  }
});

test('ask mode blocks execution before task dispatch and clears approval', async () => {
  const workspace = tempDir('cortex-g2-ask-');
  const criteria = [
    { id: 'crit-1', description: 'result exists', type: 'file_exists', path: 'result.txt' },
  ];
  const fixture = makeFixture({ workspace, criteria, permissionMode: 'ask' });
  const { executor, runTaskCalls, verifyCalls } = makeExecutor(fixture.store, workspace);

  await executor.execute(fixture.runId);
  const after = fixture.store.getRun(fixture.runId);
  assert.equal(runTaskCalls.length, 0, 'ask mode must not dispatch a task');
  assert.equal(verifyCalls.length, 0, 'ask mode must not verify');
  assert.equal(after.status, 'blocked');
  assert.notEqual(after.status, 'completed');
  assert.equal(after.stopReason.code, 'interactive_approval_required');
  assert.equal(after.authorization, null, 'ask mode must clear the stale approval');
  assert.ok(
    (after.plan.tasks || []).every((task) => task.status === 'pending'),
    'no task may start in ask mode'
  );
});

test('ask mode verification blocks a policy-allowed command with PERMISSION_REQUIRED', async () => {
  const workspace = tempDir('cortex-g2-ask-verify-');
  const marker = path.join(workspace, 'ask-blocked.txt');
  const criteria = [
    {
      id: 'cmd-ask',
      description: 'ask-mode command',
      type: 'command',
      command: "printf 'ask-blocked' > ask-blocked.txt",
    },
  ];
  const run = makePlainRun({ workspace, criteria, permissionMode: 'ask' });
  const verification = await verifyRun(run, { workspacePath: workspace });
  assert.equal(verification.status, 'blocked');
  assert.equal(verification.passed, 0);
  assert.equal(verification.failed, 0);
  assert.equal(verification.manual, 0);
  assert.equal(verification.blocked, 1);
  const check = (verification.checks || []).find((entry) => entry.id === 'cmd-ask');
  assert.ok(check, JSON.stringify(verification));
  assert.equal(check.status, 'blocked');
  assert.equal(check.code, 'PERMISSION_REQUIRED');
  assert.equal(check.attempts, 0);
  assert.equal(fs.existsSync(marker), false, 'ask-mode command must not spawn');
});

test('smart mode is policy-gated rather than silent full access', async () => {
  const workspace = tempDir('cortex-g2-smart-');
  const allowedCriteria = [
    {
      id: 'cmd-smart',
      description: 'allowed write',
      type: 'command',
      command: "printf 'smart-ok' > smart-ok.txt",
    },
    {
      id: 'crit-smart',
      description: 'smart file exists',
      type: 'file_exists',
      path: 'smart-ok.txt',
    },
  ];
  const allowedRun = makePlainRun({
    workspace,
    criteria: allowedCriteria,
    permissionMode: 'smart',
  });
  const allowed = await verifyRun(allowedRun, { workspacePath: workspace, ...commandFixture(workspace) });
  if (process.platform !== 'darwin') {
    assert.equal(allowed.checks.find(item => item.id === 'cmd-smart').code, 'SANDBOX_UNAVAILABLE');
    assert.equal(fs.existsSync(path.join(workspace, 'smart-ok.txt')), false);
  } else {
    assert.equal(allowed.status, 'passed', JSON.stringify(allowed));
    assert.equal(fs.readFileSync(path.join(workspace, 'smart-ok.txt'), 'utf8'), 'smart-ok');
  }

  const deniedMarker = path.join(workspace, 'smart-denied.marker');
  const deniedCriteria = [
    {
      id: 'cmd-smart-denied',
      description: 'denied write',
      type: 'command',
      command: 'printf invoked > smart-denied.marker; chmod 777 smart-denied.marker',
    },
  ];
  const deniedRun = makePlainRun({
    workspace,
    criteria: deniedCriteria,
    permissionMode: 'smart',
  });
  const denied = await verifyRun(deniedRun, { workspacePath: workspace });
  assert.equal(denied.status, 'blocked');
  assert.equal(denied.blocked, 1);
  assert.equal(fs.existsSync(deniedMarker), false);
  const check = (denied.checks || []).find(
    (entry) => entry.id === 'cmd-smart-denied'
  );
  assert.ok(check, JSON.stringify(denied));
  assert.equal(check.status, 'blocked');
  assert.equal(check.attempts, 0);
});

test('aggregate verification parks blocked work while preserving failed and manual evidence', async () => {
  const workspace = tempDir('cortex-g2-precedence-');
  fs.writeFileSync(path.join(workspace, 'present.txt'), 'ok', 'utf8');
  const manual = { id: 'crit-manual', description: 'manual check', type: 'manual' };
  const passed = {
    id: 'crit-passed',
    description: 'present file',
    type: 'file_exists',
    path: 'present.txt',
  };
  const blocked = {
    id: 'cmd-blocked',
    description: 'blocked command',
    type: 'command',
    command: 'printf invoked > blocked.marker; chmod 777 blocked.marker',
  };
  const failed = {
    id: 'crit-failed',
    description: 'missing file',
    type: 'file_exists',
    path: 'missing.txt',
  };
  const blockedMarker = path.join(workspace, 'blocked.marker');

  const blockedRun = makePlainRun({ workspace, criteria: [passed, manual, blocked] });
  const blockedResult = await verifyRun(blockedRun, { workspacePath: workspace });
  assert.equal(blockedResult.status, 'blocked');
  assert.equal(blockedResult.passed, 1);
  assert.equal(blockedResult.manual, 1);
  assert.equal(blockedResult.failed, 0);
  assert.equal(blockedResult.blocked, 1);
  assert.equal(fs.existsSync(blockedMarker), false);

  // Manual review can remove the manual item, but a blocked check keeps the
  // aggregate blocked rather than passing.
  const reviewedBlocked = applyManualReview(
    { verification: blockedResult },
    { approved: true, note: '人工确认' }
  );
  assert.ok(reviewedBlocked);
  assert.equal(reviewedBlocked.status, 'blocked');
  assert.equal(reviewedBlocked.verification.manual, 0);
  assert.equal(reviewedBlocked.verification.passed, 2);
  assert.equal(reviewedBlocked.verification.blocked, 1);
  assert.equal(reviewedBlocked.verification.failed, 0);

  const failedRun = makePlainRun({
    workspace,
    criteria: [passed, manual, blocked, failed],
  });
  const failedResult = await verifyRun(failedRun, { workspacePath: workspace });
  assert.equal(failedResult.status, 'blocked', 'unresolved permissions take precedence over repairable output failures');
  assert.equal(failedResult.passed, 1);
  assert.equal(failedResult.manual, 1);
  assert.equal(failedResult.blocked, 1);
  assert.equal(failedResult.failed, 1);
  assert.equal(fs.existsSync(blockedMarker), false);

  const reviewedFailed = applyManualReview(
    { verification: failedResult },
    { approved: true, note: '人工确认' }
  );
  assert.equal(reviewedFailed.status, 'blocked');
  assert.equal(reviewedFailed.verification.failed, 1);
  assert.equal(reviewedFailed.verification.blocked, 1);

  const manualOnly = makePlainRun({ workspace, criteria: [passed, manual] });
  const manualResult = await verifyRun(manualOnly, { workspacePath: workspace });
  assert.equal(manualResult.status, 'manual');
  const reviewedManual = applyManualReview(
    { verification: manualResult },
    { approved: true, note: '人工确认' }
  );
  assert.equal(reviewedManual.status, 'passed');
});
