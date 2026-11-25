import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  createStagedWorkflowService,
  validateStagedWorkflowPlan,
  STAGED_WORKFLOW_LIMITS,
  StagedWorkflowError,
} from '../server/staged-workflow.mjs';

const tempDirs = [];

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(label) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `cortex-staged-${label}-`)));
  tempDirs.push(dir);
  return dir;
}

function makeScope({ profileId = 'profile-1', sessionId = 'session-1', stateDir, cwd } = {}) {
  return {
    profile: {
      id: profileId,
      stateDir: stateDir || path.join(tempDir('state'), 'state'),
    },
    sessionId,
    cwd: cwd || tempDir('cwd'),
  };
}

function ref(key, version) {
  return { key, version };
}

function seed(key, version, value) {
  return { key, version, value };
}

function makeTask(id, {
  title = `Task ${id}`,
  instruction = `Produce the requested result for ${id}.`,
  required = true,
  inputs = [],
  output,
  criteria = [{ id: 'schema', description: 'The result has the requested shape' }],
  workerProfileId,
  reviewerProfileId,
} = {}) {
  return {
    id,
    title,
    instruction,
    required,
    inputs,
    output,
    criteria,
    ...(workerProfileId === undefined ? {} : { workerProfileId }),
    ...(reviewerProfileId === undefined ? {} : { reviewerProfileId }),
  };
}

function makeStage(id, tasks) {
  return { id, label: `Stage ${id}`, tasks };
}

function makePlan({
  workflowId = 'wf-1',
  title = 'Staged test workflow',
  seeds = [],
  stages,
  limits,
} = {}) {
  const plan = {
    workflowId,
    title,
    seeds,
    stages: stages || [makeStage('s1', [makeTask('t1', { output: ref('out', 1) })])],
  };
  if (limits) plan.limits = limits;
  return plan;
}

function defaultLimits() {
  return {
    maxStages: STAGED_WORKFLOW_LIMITS.maxStages,
    maxTasks: STAGED_WORKFLOW_LIMITS.maxTasks,
    maxSeeds: STAGED_WORKFLOW_LIMITS.maxSeeds,
    maxBytes: STAGED_WORKFLOW_LIMITS.maxPlanBytes,
    maxParallel: STAGED_WORKFLOW_LIMITS.maxParallel,
    maxAttempts: STAGED_WORKFLOW_LIMITS.maxAttempts,
  };
}

/**
 * Recording authorizeProfile: `check` decides or throws. Every call records the
 * exact scope object so tests can prove Core sees the trusted owner scope.
 */
function authorizeRecorder(check) {
  const calls = [];
  function authorizeProfile(scope, profileId) {
    calls.push({ scope, profileId });
    return check(scope, profileId, calls);
  }
  return { authorizeProfile, calls };
}

function allowedProfiles(ids, handler) {
  const allowed = new Set(ids);
  return authorizeRecorder((scope, profileId) => {
    if (!allowed.has(profileId)) {
      throw Object.assign(new Error(`Profile ${profileId} is not authorized`), {
        status: 403,
      });
    }
    return handler ? handler(scope, profileId) : { id: profileId };
  });
}

function recordingNode(handler) {
  const calls = [];
  async function runNode(request) {
    const call = {
      index: calls.length,
      role: request.role,
      executionId: request.executionId,
      targetProfileId: request.targetProfileId,
      prompt: request.prompt,
      signal: request.signal,
      scope: request.scope,
    };
    calls.push(call);
    return handler(request, call, calls);
  }
  return { runNode, calls };
}

function workerSuccess(value, summary = 'Completed the requested task.') {
  return {
    text: JSON.stringify({ status: 'SUCCESS', summary, value }),
    error: null,
    cancelled: false,
  };
}

function reviewPassFor(prompt) {
  const parsed = typeof prompt === 'string' ? JSON.parse(prompt) : prompt;
  return {
    text: JSON.stringify({
      verdict: 'PASS',
      summary: 'Draft satisfies the recorded criteria.',
      checks: parsed.task.criteria.map((criterion) => ({
        id: criterion.id,
        status: 'PASS',
        evidence: `Observed the ${criterion.id} requirement satisfied in the draft.`,
      })),
    }),
    error: null,
    cancelled: false,
  };
}

function reviewRejectFor(prompt, evidence = 'The draft does not contain the requested result.') {
  const parsed = typeof prompt === 'string' ? JSON.parse(prompt) : prompt;
  return {
    text: JSON.stringify({
      verdict: 'REJECT',
      summary: 'The draft was rejected.',
      checks: parsed.task.criteria.map((criterion) => ({
        id: criterion.id,
        status: 'FAIL',
        evidence,
      })),
    }),
    error: null,
    cancelled: false,
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

function parse(call) {
  return JSON.parse(call.prompt);
}

function requestKeys(request) {
  return Object.keys(request);
}

function readTreeText(dir) {
  let text = '';
  if (!fs.existsSync(dir)) return text;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) text += readTreeText(absolute);
    else if (entry.isFile()) text += fs.readFileSync(absolute, 'utf8');
  }
  return text;
}

function recordFiles(scope) {
  const base = path.join(scope.profile.stateDir, 'workbench', 'staged-workflows');
  const files = [];
  if (!fs.existsSync(base)) return files;
  for (const scopeEntry of fs.readdirSync(base, { withFileTypes: true })) {
    if (!scopeEntry.isDirectory()) continue;
    const dir = path.join(base, scopeEntry.name);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.json')) {
        files.push(path.join(dir, entry.name));
      }
    }
  }
  return files;
}

function workflowMetadataKeys() {
  return ['artifacts', 'id', 'stages', 'status', 'title', 'updatedAt'];
}

function stageMetadataKeys() {
  return ['id', 'label', 'status', 'tasks'];
}

function taskMetadataKeys(task) {
  const keys = ['attempts', 'id', 'inputs', 'output', 'required', 'status', 'title'];
  if (typeof task.note === 'string' && task.note) keys.push('note');
  return keys.sort();
}

const containsFakeSecret = (text) => String(text).includes('sk-live-');

// ---------------------------------------------------------------------------
// Plan rejection
// ---------------------------------------------------------------------------

test('rejects invalid plans before creating storage or starting model work', async () => {
  const scope = makeScope();
  const oneTask = (id, key, version, extra = {}) =>
    makeTask(id, { output: ref(key, version), ...extra });

  const manyTasks = (count, prefix) =>
    Array.from({ length: count }, (_, index) => oneTask(`${prefix}${index}`, `${prefix}${index}`, 1));

  const invalidPlans = [
    [
      'duplicate writers',
      makePlan({
        stages: [
          makeStage('s1', [oneTask('a', 'x', 1)]),
          makeStage('s2', [oneTask('b', 'x', 1)]),
        ],
      }),
    ],
    [
      'duplicate task ids',
      makePlan({
        stages: [
          makeStage('s1', [oneTask('same', 'x', 1)]),
          makeStage('s2', [oneTask('same', 'y', 1)]),
        ],
      }),
    ],
    [
      'missing output owner',
      makePlan({
        stages: [makeStage('s1', [{ ...oneTask('a', 'x', 1), output: {} }])],
      }),
    ],
    [
      'unknown top-level permission field',
      (() => {
        const plan = makePlan();
        plan.tools = ['bash'];
        return plan;
      })(),
    ],
    [
      'unknown task permission field',
      makePlan({
        stages: [
          makeStage('s1', [
            { ...oneTask('a', 'x', 1), permissions: ['write'] },
          ]),
        ],
      }),
    ],
    [
      'unknown stage field',
      makePlan({
        stages: [{ ...makeStage('s1', [oneTask('a', 'x', 1)]), tools: [] }],
      }),
    ],
    [
      'same-stage reference',
      makePlan({
        stages: [
          makeStage('s1', [
            oneTask('a', 'x', 1),
            oneTask('b', 'y', 1, { inputs: [ref('x', 1)] }),
          ]),
        ],
      }),
    ],
    [
      'out-of-order reference',
      makePlan({
        stages: [
          makeStage('s1', [oneTask('b', 'y', 1, { inputs: [ref('x', 1)] })]),
          makeStage('s2', [oneTask('a', 'x', 1)]),
        ],
      }),
    ],
    [
      'unknown input reference',
      makePlan({
        stages: [makeStage('s1', [oneTask('a', 'x', 1, { inputs: [ref('missing', 1)] })])],
      }),
    ],
    [
      'version gap',
      makePlan({
        stages: [makeStage('s1', [oneTask('a', 'x', 2)])],
      }),
    ],
    [
      'revision without explicit preceding input',
      makePlan({
        seeds: [seed('x', 1, { revision: 1 })],
        stages: [makeStage('s1', [oneTask('a', 'x', 2)])],
      }),
    ],
    [
      'optional output used as a dependency',
      makePlan({
        stages: [
          makeStage('s1', [oneTask('a', 'x', 1, { required: false })]),
          makeStage('s2', [oneTask('b', 'y', 1, { inputs: [ref('x', 1)] })]),
        ],
      }),
    ],
    [
      'duplicate seed writer',
      makePlan({
        seeds: [seed('x', 1, { n: 1 }), seed('x', 1, { n: 2 })],
      }),
    ],
    [
      'seed version gap',
      makePlan({
        seeds: [seed('x', 2, { n: 2 })],
        stages: [makeStage('s1', [oneTask('a', 'y', 1)])],
      }),
    ],
    [
      'duplicate criterion ids',
      makePlan({
        stages: [
          makeStage('s1', [
            makeTask('a', {
              output: ref('x', 1),
              criteria: [
                { id: 'same', description: 'First criterion' },
                { id: 'same', description: 'Second criterion' },
              ],
            }),
          ]),
        ],
      }),
    ],
    [
      'invalid maxParallel limit',
      makePlan({ limits: { maxParallel: 0 } }),
    ],
    [
      'invalid maxStages limit',
      makePlan({ limits: { maxStages: 99 } }),
    ],
    [
      'invalid maxAttempts limit',
      makePlan({ limits: { maxAttempts: 3 } }),
    ],
    [
      'unknown limit field',
      makePlan({ limits: { maxTools: 1 } }),
    ],
    [
      'limit below actual task count',
      makePlan({
        stages: [
          makeStage('s1', [oneTask('a', 'x', 1), oneTask('b', 'y', 1)]),
        ],
        limits: { maxTasks: 1 },
      }),
    ],
    [
      'too many stages',
      makePlan({
        stages: Array.from({ length: STAGED_WORKFLOW_LIMITS.maxStages + 1 }, (_, index) =>
          makeStage(`s${index}`, [oneTask(`t${index}`, `x${index}`, 1)])
        ),
      }),
    ],
    [
      'too many tasks',
      makePlan({
        stages: [
          makeStage('s1', manyTasks(7, 'a')),
          makeStage('s2', manyTasks(6, 'b')),
        ],
      }),
    ],
    [
      'too many seeds',
      makePlan({
        seeds: Array.from(
          { length: STAGED_WORKFLOW_LIMITS.maxSeeds + 1 },
          (_, index) => seed(`seed${index}`, 1, { index })
        ),
      }),
    ],
    [
      'oversized plan',
      makePlan({
        stages: [
          makeStage('s1', [
            makeTask('a', {
              output: ref('x', 1),
              instruction: 'x'.repeat(STAGED_WORKFLOW_LIMITS.maxPlanBytes + 1),
            }),
          ]),
        ],
      }),
    ],
    [
      'missing workflow id',
      { title: 'No id', seeds: [], stages: [makeStage('s1', [oneTask('a', 'x', 1)])] },
    ],
    [
      'non-object plan',
      null,
    ],
  ];

  const recorder = recordingNode(() => {
    throw new Error('runNode must not be called for an invalid plan');
  });
  const service = createStagedWorkflowService({ runNode: recorder.runNode });

  for (const [label, plan] of invalidPlans) {
    await assert.rejects(
      service.run(scope, plan),
      (error) => {
        assert.ok(error instanceof StagedWorkflowError, label);
        assert.equal(error.code, 'INVALID_PLAN', label);
        assert.equal(error.status, 400, label);
        return true;
      },
      label
    );
  }

  assert.equal(recorder.calls.length, 0);
  assert.equal(fs.existsSync(path.join(scope.profile.stateDir, 'workbench')), false);
});

// ---------------------------------------------------------------------------
// Plan/seed secret refusal
// ---------------------------------------------------------------------------

test('rejects credential-like plan and seed content before storage or model work', async () => {
  const secret = 'sk-live-plan-sentinel';
  const plans = [
    [
      'seed value',
      makePlan({
        workflowId: 'secret-seed',
        seeds: [seed('input', 1, { token: secret })],
      }),
    ],
    [
      'task instruction',
      makePlan({
        workflowId: 'secret-instruction',
        stages: [
          makeStage('s1', [
            makeTask('a', {
              output: ref('x', 1),
              instruction: `Use ${secret} to produce the result.`,
            }),
          ]),
        ],
      }),
    ],
  ];

  for (const [label, plan] of plans) {
    const scope = makeScope();
    const recorder = recordingNode(() => {
      throw new Error(`runNode must not be called for ${label}`);
    });
    const service = createStagedWorkflowService({
      runNode: recorder.runNode,
      containsSecret: containsFakeSecret,
    });

    await assert.rejects(
      service.run(scope, plan),
      (error) => {
        assert.ok(error instanceof StagedWorkflowError, label);
        assert.equal(error.code, 'INVALID_PLAN', label);
        assert.equal(error.status, 400, label);
        assert.equal(String(error.message).includes(secret), false, label);
        assert.equal(String(error).includes(secret), false, label);
        assert.equal(JSON.stringify(error).includes(secret), false, label);
        return true;
      },
      label
    );

    assert.equal(recorder.calls.length, 0, label);
    assert.equal(
      fs.existsSync(path.join(scope.profile.stateDir, 'workbench')),
      false,
      `${label}: no storage is created`
    );
  }
});

// ---------------------------------------------------------------------------
// Happy path: overlap, independent reviewers, barrier
// ---------------------------------------------------------------------------

test('runs sibling workers concurrently with independent reviewers and a stage barrier', {
  timeout: 15000,
}, async () => {
  const scope = makeScope();
  const plan = makePlan({
    workflowId: 'overlap',
    seeds: [seed('input', 1, { note: 'SEED-SENTINEL' })],
    stages: [
      makeStage('draft', [
        makeTask('a', { inputs: [ref('input', 1)], output: ref('factA', 1) }),
        makeTask('b', { inputs: [ref('input', 1)], output: ref('factB', 1) }),
      ]),
      makeStage('final', [
        makeTask('c', {
          title: 'Combine facts',
          inputs: [ref('factA', 1), ref('factB', 1)],
          output: ref('summary', 1),
        }),
      ]),
    ],
  });

  let activeWorkers = 0;
  let maxActiveWorkers = 0;
  const stageOneGate = deferred();
  const startCount = { value: 0 };
  const events = [];

  const recorder = recordingNode(async ({ role, prompt }) => {
    const parsed = JSON.parse(prompt);
    if (role === 'worker' && parsed.task.id !== 'c') {
      activeWorkers += 1;
      maxActiveWorkers = Math.max(maxActiveWorkers, activeWorkers);
      startCount.value += 1;
      events.push(`worker:${parsed.task.id}:start`);
      if (startCount.value === 2) stageOneGate.resolve();
      await stageOneGate.promise;
      events.push(`worker:${parsed.task.id}:end`);
      activeWorkers -= 1;
      assert.equal(activeWorkers >= 0, true);
      const value = parsed.task.id === 'a'
        ? { fact: 'A-SENTINEL' }
        : { fact: 'B-SENTINEL' };
      assert.deepEqual(parsed.inputs.map(({ key, version, value: inputValue }) => ({
        key, version, value: inputValue,
      })), [{ key: 'input', version: 1, value: { note: 'SEED-SENTINEL' } }]);
      return workerSuccess(value);
    }
    if (role === 'worker' && parsed.task.id === 'c') {
      events.push('worker:c:start');
      assert.deepEqual(parsed.inputs.map(({ key, version, value }) => ({
        key, version, value,
      })), [
        { key: 'factA', version: 1, value: { fact: 'A-SENTINEL' } },
        { key: 'factB', version: 1, value: { fact: 'B-SENTINEL' } },
      ]);
      return workerSuccess({ combined: 'C-SENTINEL' });
    }
    assert.equal(role, 'reviewer');
    events.push(`reviewer:${parsed.task.id}:${parsed.attempt.number}`);
    return reviewPassFor(prompt);
  });
  const service = createStagedWorkflowService({
    runNode: recorder.runNode,
    containsSecret: containsFakeSecret,
  });

  const result = await service.run(scope, plan, new AbortController().signal);

  assert.equal(result.workflow.status, 'COMPLETED');
  assert.equal(result.workflow.id, 'overlap');
  assert.deepEqual(Object.keys(result.workflow).sort(), workflowMetadataKeys());
  for (const stage of result.workflow.stages) {
    assert.deepEqual(Object.keys(stage).sort(), stageMetadataKeys());
    assert.equal(stage.status, 'VERIFIED');
    for (const task of stage.tasks) {
      assert.deepEqual(Object.keys(task).sort(), taskMetadataKeys(task));
      assert.equal(task.status, 'VERIFIED');
      assert.equal(task.attempts, 1);
    }
  }
  assert.deepEqual(result.workflow.artifacts, [
    { key: 'factA', version: 1 },
    { key: 'factB', version: 1 },
    { key: 'summary', version: 1 },
  ]);
  assert.deepEqual(result.artifacts, [
    { key: 'factA', version: 1, value: { fact: 'A-SENTINEL' } },
    { key: 'factB', version: 1, value: { fact: 'B-SENTINEL' } },
    { key: 'summary', version: 1, value: { combined: 'C-SENTINEL' } },
  ]);
  assert.equal(maxActiveWorkers, 2, 'the two sibling workers truly overlap');
  const finalStart = events.indexOf('worker:c:start');
  assert.ok(finalStart > events.indexOf('reviewer:a:1'));
  assert.ok(finalStart > events.indexOf('reviewer:b:1'));

  const workers = recorder.calls.filter((call) => call.role === 'worker');
  const reviewers = recorder.calls.filter((call) => call.role === 'reviewer');
  assert.equal(workers.length, 3);
  assert.equal(reviewers.length, 3);
  const executionIds = recorder.calls.map((call) => call.executionId);
  assert.equal(new Set(executionIds).size, executionIds.length, 'every invocation has a distinct id');
  for (const reviewer of reviewers) {
    const prompt = parse(reviewer);
    const matchingWorker = workers.find(
      (worker) => worker.executionId === prompt.attempt.workerExecutionId
    );
    assert.ok(matchingWorker, 'reviewer points at a real worker invocation');
    assert.notEqual(reviewer.executionId, matchingWorker.executionId);
    assert.equal(prompt.attempt.number, 1);
    assert.deepEqual(prompt.draft, {
      summary: 'Completed the requested task.',
      value: parse(matchingWorker).task.id === 'a'
        ? { fact: 'A-SENTINEL' }
        : parse(matchingWorker).task.id === 'b'
          ? { fact: 'B-SENTINEL' }
          : { combined: 'C-SENTINEL' },
    });
  }

  const listed = service.list(scope);
  assert.equal(listed.workflows.length, 1);
  assert.deepEqual(listed.workflows[0], result.workflow);
  const listedText = JSON.stringify(listed);
  assert.equal(listedText.includes('SENTINEL'), false, 'list never leaks artifact values');
  assert.equal(listedText.includes('"value"'), false);
});

// ---------------------------------------------------------------------------
// Pin exact versions, revision lineage, prompt privacy
// ---------------------------------------------------------------------------

test('pins exact versions, keeps revisions in later stages, and hides unselected data', {
  timeout: 15000,
}, async () => {
  const scope = makeScope();
  const plan = makePlan({
    workflowId: 'pinned',
    title: 'PRIVATE-PLAN-TITLE',
    seeds: [
      seed('input', 1, { note: 'SEED-SELECTED' }),
      seed('unselected', 1, { note: 'SEED-UNSELECTED-SENTINEL' }),
    ],
    stages: [
      makeStage('s1', [
        makeTask('a', {
          inputs: [ref('input', 1)],
          output: ref('fact', 1),
          title: 'SIBLING-TASK-TITLE',
        }),
        makeTask('b', { output: ref('extra', 1) }),
      ]),
      makeStage('s2', [
        makeTask('c', {
          inputs: [ref('fact', 1), ref('input', 1)],
          output: ref('final', 1),
        }),
      ]),
    ],
  });

  const events = [];
  const recorder = recordingNode(({ role, prompt }) => {
    const parsed = JSON.parse(prompt);
    events.push(`${role}:${parsed.task.id}`);
    if (role === 'reviewer') return reviewPassFor(prompt);
    if (parsed.task.id === 'a') return workerSuccess({ token: 'FACT-V1' });
    if (parsed.task.id === 'b') return workerSuccess({ token: 'SIBLING-SENTINEL' });
    if (parsed.task.id === 'c') {
      assert.deepEqual(parsed.inputs, [
        { key: 'fact', version: 1, value: { token: 'FACT-V1' } },
        { key: 'input', version: 1, value: { note: 'SEED-SELECTED' } },
      ]);
      for (const hidden of [
        'SEED-UNSELECTED-SENTINEL',
        'SIBLING-SENTINEL',
        'PRIVATE-PLAN-TITLE',
        'SIBLING-TASK-TITLE',
      ]) {
        assert.equal(prompt.includes(hidden), false, `worker prompt leaked ${hidden}`);
      }
      return workerSuccess({ token: 'FINAL-V1' });
    }
    throw new Error(`unexpected task ${parsed.task.id}`);
  });
  const service = createStagedWorkflowService({ runNode: recorder.runNode });

  const result = await service.run(scope, plan);
  assert.equal(result.workflow.status, 'COMPLETED');
  assert.deepEqual(result.workflow.artifacts, [
    { key: 'fact', version: 1 },
    { key: 'extra', version: 1 },
    { key: 'final', version: 1 },
  ]);
  assert.deepEqual(result.artifacts[2], {
    key: 'final', version: 1, value: { token: 'FINAL-V1' },
  });
  const finalWorker = recorder.calls.find(
    (call) => call.role === 'worker' && parse(call).task.id === 'c'
  );
  const finalPrompt = parse(finalWorker);
  assert.deepEqual(finalPrompt.inputs.map(({ key, version }) => ({ key, version })), [
    { key: 'fact', version: 1 },
    { key: 'input', version: 1 },
  ]);
  assert.ok(events.indexOf('worker:c') > events.indexOf('reviewer:a'));
  assert.ok(events.indexOf('worker:c') > events.indexOf('reviewer:b'));
});

test('same key revisions are published from later stages with explicit prior versions', {
  timeout: 15000,
}, async () => {
  const scope = makeScope();
  const plan = makePlan({
    workflowId: 'revisions',
    seeds: [seed('doc', 1, { revision: 1 })],
    stages: [
      makeStage('s1', [
        makeTask('t1', { inputs: [ref('doc', 1)], output: ref('doc', 2) }),
      ]),
      makeStage('s2', [
        makeTask('t2', { inputs: [ref('doc', 2)], output: ref('doc', 3) }),
      ]),
    ],
  });

  const recorder = recordingNode(({ role, prompt }) => {
    const parsed = JSON.parse(prompt);
    if (role === 'reviewer') return reviewPassFor(prompt);
    if (parsed.task.id === 't1') {
      assert.deepEqual(parsed.inputs, [
        { key: 'doc', version: 1, value: { revision: 1 } },
      ]);
      return workerSuccess({ revision: 2 });
    }
    assert.deepEqual(parsed.inputs, [
      { key: 'doc', version: 2, value: { revision: 2 } },
    ]);
    assert.equal(parsed.inputs.some((input) => input.version === 1), false);
    return workerSuccess({ revision: 3 });
  });
  const service = createStagedWorkflowService({ runNode: recorder.runNode });

  const result = await service.run(scope, plan);
  assert.equal(result.workflow.status, 'COMPLETED');
  assert.deepEqual(result.workflow.artifacts, [
    { key: 'doc', version: 2 },
    { key: 'doc', version: 3 },
  ]);
  assert.deepEqual(result.artifacts, [
    { key: 'doc', version: 2, value: { revision: 2 } },
    { key: 'doc', version: 3, value: { revision: 3 } },
  ]);
});

// ---------------------------------------------------------------------------
// Review and worker result rejection
// ---------------------------------------------------------------------------

test('a rejected review blocks the stage, retries once with bounded feedback, and never commits', {
  timeout: 15000,
}, async () => {
  const scope = makeScope();
  const plan = makePlan({
    workflowId: 'review-reject',
    stages: [
      makeStage('s1', [
        makeTask('a', { output: ref('x', 1) }),
        makeTask('b', { output: ref('y', 1) }),
      ]),
      makeStage('s2', [makeTask('c', { output: ref('z', 1) })]),
    ],
  });

  const recorder = recordingNode(({ role, prompt }) => {
    const parsed = JSON.parse(prompt);
    if (role === 'worker') {
      return workerSuccess({ attempt: parsed.task.id === 'a' ? 1 : 1 });
    }
    if (parsed.task.id === 'a') return reviewRejectFor(prompt);
    return reviewPassFor(prompt);
  });
  const service = createStagedWorkflowService({ runNode: recorder.runNode });

  const result = await service.run(scope, plan);
  assert.equal(result.workflow.status, 'BLOCKED');
  // The sibling task that passed is verified and stays committed; the rejected
  // draft is never published.
  assert.deepEqual(result.workflow.artifacts, [{ key: 'y', version: 1 }]);
  assert.deepEqual(result.artifacts, [
    { key: 'y', version: 1, value: { attempt: 1 } },
  ]);
  assert.equal(result.workflow.artifacts.some((artifact) => artifact.key === 'x'), false);
  const stageOne = result.workflow.stages[0];
  assert.equal(stageOne.status, 'BLOCKED');
  const taskA = stageOne.tasks.find((task) => task.id === 'a');
  const taskB = stageOne.tasks.find((task) => task.id === 'b');
  assert.equal(taskA.status, 'FAILED');
  assert.equal(taskA.attempts, 2);
  assert.equal(taskB.status, 'VERIFIED');
  assert.equal(result.workflow.stages[1].status, 'PENDING');

  const reloaded = createStagedWorkflowService({
    runNode: async () => { throw new Error('duplicate blocked workflow must not rerun'); },
  });
  const duplicate = await reloaded.run(scope, plan);
  assert.equal(duplicate.workflow.status, 'BLOCKED');
  assert.deepEqual(duplicate.artifacts, result.artifacts);

  const taskAWorkers = recorder.calls.filter(
    (call) => call.role === 'worker' && parse(call).task.id === 'a'
  );
  const taskAReviewers = recorder.calls.filter(
    (call) => call.role === 'reviewer' && parse(call).task.id === 'a'
  );
  const taskCWorkers = recorder.calls.filter(
    (call) => call.role === 'worker' && parse(call).task.id === 'c'
  );
  assert.equal(taskAWorkers.length, 2);
  assert.equal(taskAReviewers.length, 2);
  assert.equal(taskCWorkers.length, 0, 'blocked stage never starts the next stage');

  const retryPrompt = parse(taskAWorkers[1]);
  assert.ok(retryPrompt.feedback, 'second attempt carries bounded review feedback');
  assert.ok(JSON.stringify(retryPrompt.feedback).length <= STAGED_WORKFLOW_LIMITS.maxFeedbackBytes);
  assert.deepEqual(taskAReviewers[1].role, 'reviewer');
  const retryReview = parse(taskAReviewers[1]);
  assert.equal(retryReview.attempt.number, 2);
  assert.equal(retryReview.attempt.workerExecutionId, taskAWorkers[1].executionId);
});

test('forged or malformed PASS reviews never commit', { timeout: 30000 }, async () => {
  const variants = [
    ['missing checks', () => JSON.stringify({ verdict: 'PASS', summary: 'ok', checks: [] })],
    ['empty evidence', () => JSON.stringify({
      verdict: 'PASS',
      summary: 'ok',
      checks: [{ id: 'schema', status: 'PASS', evidence: '   ' }],
    })],
    ['vacuous evidence', () => JSON.stringify({
      verdict: 'PASS',
      summary: 'ok',
      checks: [{ id: 'schema', status: 'PASS', evidence: 'ok' }],
    })],
    ['duplicate checks', () => JSON.stringify({
      verdict: 'PASS',
      summary: 'ok',
      checks: [
        { id: 'schema', status: 'PASS', evidence: 'Saw the field in the draft.' },
        { id: 'schema', status: 'PASS', evidence: 'Saw the field again.' },
      ],
    })],
    ['extra criterion check', () => JSON.stringify({
      verdict: 'PASS',
      summary: 'ok',
      checks: [
        { id: 'schema', status: 'PASS', evidence: 'Saw the field in the draft.' },
        { id: 'other', status: 'PASS', evidence: 'Saw another field in the draft.' },
      ],
    })],
    ['negative check', () => JSON.stringify({
      verdict: 'PASS',
      summary: 'ok',
      checks: [{ id: 'schema', status: 'FAIL', evidence: 'The field was absent.' }],
    })],
    ['unexpected field', () => JSON.stringify({
      verdict: 'PASS',
      summary: 'ok',
      checks: [{ id: 'schema', status: 'PASS', evidence: 'Saw the field in the draft.' }],
      approval: 'yes',
    })],
    ['lowercase verdict', () => JSON.stringify({
      verdict: 'pass',
      summary: 'ok',
      checks: [{ id: 'schema', status: 'PASS', evidence: 'Saw the field in the draft.' }],
    })],
    ['non-JSON', () => 'PASS - looks good'],
    ['credential-like evidence', () => JSON.stringify({
      verdict: 'PASS',
      summary: 'ok',
      checks: [{
        id: 'schema', status: 'PASS', evidence: 'Used key sk-live-abc123 to verify.',
      }],
    })],
  ];

  for (const [index, [label, reviewText]] of variants.entries()) {
    const scope = makeScope();
    const plan = makePlan({
      workflowId: `forged-${index}`,
      limits: { maxAttempts: 1 },
    });
    const recorder = recordingNode(({ role, prompt }) => {
      if (role === 'worker') return workerSuccess({ ok: true });
      return { text: reviewText(prompt), error: null, cancelled: false };
    });
    const service = createStagedWorkflowService({
      runNode: recorder.runNode,
      containsSecret: containsFakeSecret,
    });
    const result = await service.run(scope, plan);
    assert.equal(result.workflow.status, 'BLOCKED', label);
    assert.deepEqual(result.artifacts, [], label);
    const task = result.workflow.stages[0].tasks[0];
    assert.equal(task.status, 'FAILED', label);
    assert.equal(task.attempts, 1, label);
    assert.equal(
      recorder.calls.filter((call) => call.role === 'reviewer').length,
      1,
      `${label}: maxAttempts 1 runs one reviewer`
    );
    assert.equal(recorder.calls.filter((call) => call.role === 'worker').length, 1, label);
  }
});

test('rejects malformed, failed, oversized, unexpected, and credential-like worker results', {
  timeout: 20000,
}, async () => {
  const variants = [
    ['non-JSON', () => ({ text: 'here is the answer' })],
    ['missing value', () => ({
      text: JSON.stringify({ status: 'SUCCESS', summary: 'done' }),
    })],
    ['unexpected self-review field', () => ({
      text: JSON.stringify({
        status: 'SUCCESS', summary: 'done', value: { ok: true }, verdict: 'PASS',
      }),
    })],
    ['negative status', () => ({
      text: JSON.stringify({ status: 'FAIL', summary: 'done', value: { ok: true } }),
    })],
    ['oversized text', () => ({
      text: JSON.stringify({
        status: 'SUCCESS',
        summary: 'done',
        value: { blob: 'x'.repeat(STAGED_WORKFLOW_LIMITS.maxNodeTextBytes) },
      }),
    })],
    ['engine error', () => ({ error: 'engine failed', text: 'ignored' })],
    ['credential-like output', () => ({
      text: JSON.stringify({
        status: 'SUCCESS', summary: 'used sk-live-secret', value: { ok: true },
      }),
    })],
  ];

  for (const [index, [label, workerResult]] of variants.entries()) {
    const scope = makeScope();
    const plan = makePlan({
      workflowId: `worker-reject-${index}`,
      limits: { maxAttempts: 1 },
    });
    const recorder = recordingNode(({ role, prompt }) => {
      if (role === 'worker') return workerResult();
      throw new Error(`reviewer must not run for ${label}`);
    });
    const service = createStagedWorkflowService({
      runNode: recorder.runNode,
      containsSecret: containsFakeSecret,
    });
    const result = await service.run(scope, plan);
    assert.equal(result.workflow.status, 'BLOCKED', label);
    assert.deepEqual(result.artifacts, [], label);
    assert.equal(result.workflow.stages[0].tasks[0].status, 'FAILED', label);
    assert.equal(result.workflow.stages[0].tasks[0].attempts, 1, label);
    assert.equal(
      recorder.calls.filter((call) => call.role === 'reviewer').length,
      0,
      label
    );
  }
});

test('reviewer engine failures rerun once and then block', { timeout: 15000 }, async () => {
  const scope = makeScope();
  const plan = makePlan({ workflowId: 'review-engine', stages: [
    makeStage('s1', [makeTask('a', { output: ref('x', 1) })]),
  ] });
  let reviewerCalls = 0;
  const recorder = recordingNode(({ role, prompt }) => {
    if (role === 'worker') return workerSuccess({ ok: true });
    reviewerCalls += 1;
    if (reviewerCalls === 1) {
      // Even a passing body must be ignored when the engine reports an error.
      return { error: 'engine died', text: reviewPassFor(prompt).text };
    }
    throw new Error('reviewer engine died');
  });
  const service = createStagedWorkflowService({ runNode: recorder.runNode });
  const result = await service.run(scope, plan);
  assert.equal(result.workflow.status, 'BLOCKED');
  assert.deepEqual(result.artifacts, []);
  assert.equal(result.workflow.stages[0].tasks[0].attempts, 2);
  assert.equal(recorder.calls.filter((call) => call.role === 'worker').length, 2);
  assert.equal(recorder.calls.filter((call) => call.role === 'reviewer').length, 2);
  const secondWorker = recorder.calls.filter((call) => call.role === 'worker')[1];
  assert.ok(parse(secondWorker).feedback);
});

// ---------------------------------------------------------------------------
// Draft invisibility
// ---------------------------------------------------------------------------

test('drafts stay invisible until a reviewer verifies them', { timeout: 15000 }, async () => {
  const scope = makeScope();
  const plan = makePlan({ workflowId: 'draft-hidden' });
  const reviewStarted = deferred();
  const releaseReview = deferred();
  const recorder = recordingNode(async ({ role, prompt }) => {
    if (role === 'worker') {
      return workerSuccess({ secret: 'DRAFT-SENTINEL-OK' });
    }
    reviewStarted.resolve();
    await releaseReview.promise;
    return reviewPassFor(prompt);
  });
  const service = createStagedWorkflowService({ runNode: recorder.runNode });

  const running = service.run(scope, plan);
  await reviewStarted.promise;

  const midList = service.list(scope);
  assert.equal(midList.workflows.length, 1);
  assert.equal(midList.workflows[0].status, 'RUNNING');
  assert.equal(midList.workflows[0].stages[0].status, 'RUNNING');
  assert.equal(midList.workflows[0].stages[0].tasks[0].status, 'REVIEWING');
  assert.deepEqual(midList.workflows[0].artifacts, []);
  assert.equal(JSON.stringify(midList).includes('DRAFT-SENTINEL'), false);
  assert.equal(
    readTreeText(scope.profile.stateDir).includes('DRAFT-SENTINEL'),
    false,
    'the draft value is not persisted before verification'
  );

  releaseReview.resolve();
  const result = await running;
  assert.equal(result.workflow.status, 'COMPLETED');
  assert.deepEqual(result.artifacts, [
    { key: 'out', version: 1, value: { secret: 'DRAFT-SENTINEL-OK' } },
  ]);
  assert.equal(
    JSON.stringify(service.list(scope)).includes('DRAFT-SENTINEL'),
    false,
    'public metadata still hides the verified value'
  );
});

// ---------------------------------------------------------------------------
// Scope, duplicates, persistence
// ---------------------------------------------------------------------------

test('scopes workflows by profile, session and canonical cwd', { timeout: 15000 }, async () => {
  const base = tempDir('shared');
  const stateDir = path.join(base, 'state');
  const cwd = tempDir('shared-cwd');
  const scopeA = { profile: { id: 'profile-a', stateDir }, sessionId: 'session-a', cwd };
  const scopeB = { profile: { id: 'profile-a', stateDir }, sessionId: 'session-b', cwd };
  const scopeC = { profile: { id: 'profile-c', stateDir }, sessionId: 'session-a', cwd };
  const plan = makePlan({ workflowId: 'shared-id' });

  const recorder = recordingNode(({ role, prompt, scope }) => {
    if (role === 'worker') return workerSuccess({ owner: scope.sessionId });
    return reviewPassFor(prompt);
  });
  const service = createStagedWorkflowService({ runNode: recorder.runNode });

  const resultA = await service.run(scopeA, plan);
  assert.equal(resultA.workflow.status, 'COMPLETED');
  assert.deepEqual(resultA.artifacts[0].value, { owner: 'session-a' });

  assert.equal(service.list(scopeA).workflows.length, 1);
  assert.equal(service.list(scopeB).workflows.length, 0);
  assert.equal(service.list(scopeC).workflows.length, 0);

  const resultB = await service.run(scopeB, plan);
  assert.deepEqual(resultB.artifacts[0].value, { owner: 'session-b' });
  assert.equal(service.list(scopeA).workflows.length, 1);
  assert.equal(service.list(scopeB).workflows.length, 1);
  assert.equal(service.list(scopeC).workflows.length, 0);

  const resultC = await service.run(scopeC, plan);
  assert.deepEqual(resultC.artifacts[0].value, { owner: 'session-a' });
  assert.equal(service.list(scopeC).workflows.length, 1);

  // A fresh instance for session B cannot see A's workflow or artifacts.
  const isolated = createStagedWorkflowService({
    runNode: async () => { throw new Error('must not run'); },
  });
  assert.equal(isolated.list(scopeB).workflows.length, 1);
  assert.equal(isolated.list(scopeA).workflows.length, 1);
  assert.equal(JSON.stringify(isolated.list(scopeB)).includes('session-a'), false);
});

test('duplicate submissions are busy or idempotent and reject changed plans', {
  timeout: 15000,
}, async () => {
  const scope = makeScope();
  const plan = makePlan({ workflowId: 'duplicate' });
  const workerStarted = deferred();
  const releaseWorker = deferred();
  const recorder = recordingNode(async ({ role, prompt }) => {
    if (role === 'worker') {
      workerStarted.resolve();
      await releaseWorker.promise;
      return workerSuccess({ token: 'DONE-SENTINEL' });
    }
    return reviewPassFor(prompt);
  });
  const service = createStagedWorkflowService({ runNode: recorder.runNode });

  const running = service.run(scope, plan);
  await workerStarted.promise;

  await assert.rejects(service.run(scope, plan), (error) => {
    assert.equal(error.code, 'WORKFLOW_BUSY');
    assert.equal(error.status, 409);
    return true;
  });
  const changed = { ...plan, title: 'A changed plan' };
  await assert.rejects(service.run(scope, changed), (error) => {
    assert.equal(error.code, 'WORKFLOW_CONFLICT');
    assert.equal(error.status, 409);
    return true;
  });
  assert.equal(recorder.calls.length, 1, 'duplicates never rerun the worker');

  releaseWorker.resolve();
  const result = await running;
  assert.equal(result.workflow.status, 'COMPLETED');
  const callsAfterFirstRun = recorder.calls.length;

  const reloaded = createStagedWorkflowService({
    runNode: async () => { throw new Error('duplicate must not rerun'); },
  });
  const duplicate = await reloaded.run(scope, plan);
  assert.deepEqual(duplicate, result);
  assert.equal(recorder.calls.length, callsAfterFirstRun);

  await assert.rejects(reloaded.run(scope, changed), (error) => {
    assert.equal(error.code, 'WORKFLOW_CONFLICT');
    return true;
  });

  const listed = reloaded.list(scope);
  assert.equal(listed.workflows.length, 1);
  assert.equal(listed.workflows[0].status, 'COMPLETED');
  assert.equal(JSON.stringify(listed).includes('DONE-SENTINEL'), false);
});

test('orphaned RUNNING records reload as INTERRUPTED and cannot publish late results', {
  timeout: 15000,
}, async () => {
  const scope = makeScope();
  const plan = makePlan({ workflowId: 'orphan' });
  const workerStarted = deferred();
  const releaseWorker = deferred();
  const recorder = recordingNode(async ({ role, prompt }) => {
    if (role === 'worker') {
      workerStarted.resolve();
      await releaseWorker.promise;
      return workerSuccess({ token: 'LATE-ORPHAN-SENTINEL' });
    }
    return reviewPassFor(prompt);
  });
  const first = createStagedWorkflowService({ runNode: recorder.runNode });

  const running = first.run(scope, plan);
  await workerStarted.promise;

  const second = createStagedWorkflowService({
    runNode: async () => { throw new Error('orphaned load must not rerun'); },
  });
  const recovered = second.list(scope);
  assert.equal(recovered.workflows.length, 1);
  assert.equal(recovered.workflows[0].status, 'INTERRUPTED');
  assert.equal(recovered.workflows[0].stages[0].status, 'INTERRUPTED');
  assert.equal(recovered.workflows[0].stages[0].tasks[0].status, 'CANCELLED');
  assert.deepEqual(recovered.workflows[0].artifacts, []);
  assert.equal(JSON.stringify(recovered).includes('LATE-ORPHAN-SENTINEL'), false);

  releaseWorker.resolve();
  const late = await running;
  assert.equal(late.workflow.status, 'INTERRUPTED');
  assert.deepEqual(late.artifacts, []);
  assert.equal(
    recorder.calls.filter((call) => call.role === 'reviewer').length,
    0,
    'the stale run cannot start a reviewer after interruption'
  );
  assert.equal(
    readTreeText(scope.profile.stateDir).includes('LATE-ORPHAN-SENTINEL'),
    false,
    'no late artifact value is published'
  );
  assert.equal(second.list(scope).workflows[0].status, 'INTERRUPTED');
});

test('a removed workflow record is not recreated and publishes no late result', {
  timeout: 15000,
}, async () => {
  const scope = makeScope();
  const plan = makePlan({ workflowId: 'removed-record' });
  const workerStarted = deferred();
  const releaseWorker = deferred();
  const recorder = recordingNode(async ({ role }) => {
    if (role === 'worker') {
      workerStarted.resolve();
      await releaseWorker.promise;
      return workerSuccess({ token: 'LATE-REMOVED-SENTINEL' });
    }
    throw new Error('reviewer must not run after the record is removed');
  });
  const service = createStagedWorkflowService({ runNode: recorder.runNode });

  const running = service.run(scope, plan);
  await workerStarted.promise;

  const files = recordFiles(scope);
  assert.equal(files.length, 1, 'the running workflow has exactly one persisted record');
  assert.equal(fs.existsSync(files[0]), true);
  fs.rmSync(files[0]);

  releaseWorker.resolve();
  await assert.rejects(running, (error) => {
    assert.ok(error instanceof StagedWorkflowError);
    assert.equal(error.code, 'WORKFLOW_STALE');
    assert.equal(error.status, 409);
    return true;
  });

  assert.deepEqual(recordFiles(scope), [], 'the removed record is not recreated');
  assert.equal(
    readTreeText(scope.profile.stateDir).includes('LATE-REMOVED-SENTINEL'),
    false,
    'no late artifact value is published'
  );
  assert.equal(
    recorder.calls.filter((call) => call.role === 'reviewer').length,
    0,
    'no reviewer runs after the record vanishes'
  );
  assert.deepEqual(service.list(scope).workflows, []);
});

// ---------------------------------------------------------------------------
// Cancellation
// ---------------------------------------------------------------------------

test('cancel stops in-flight workers before any review or publication', {
  timeout: 15000,
}, async () => {
  const scope = makeScope();
  const plan = makePlan({
    workflowId: 'cancel-workers',
    stages: [
      makeStage('s1', [
        makeTask('a', { output: ref('x', 1) }),
        makeTask('b', { output: ref('y', 1) }),
      ]),
      makeStage('s2', [makeTask('c', { output: ref('z', 1) })]),
    ],
  });
  const controller = new AbortController();
  const bothStarted = deferred();
  const started = { count: 0 };
  const recorder = recordingNode(async ({ role, signal }) => {
    if (role !== 'worker') throw new Error('reviewer must not run after cancel');
    started.count += 1;
    if (started.count === 2) bothStarted.resolve();
    await new Promise((resolve) => {
      if (signal?.aborted) resolve();
      else signal?.addEventListener('abort', resolve, { once: true });
    });
    return workerSuccess({ token: 'LATE-WORKER-SENTINEL' });
  });
  const service = createStagedWorkflowService({ runNode: recorder.runNode });

  const running = service.run(scope, plan, controller.signal);
  await bothStarted.promise;
  controller.abort();
  const result = await running;

  assert.equal(result.workflow.status, 'CANCELLED');
  assert.deepEqual(result.artifacts, []);
  assert.equal(result.workflow.stages[0].status, 'CANCELLED');
  for (const task of result.workflow.stages[0].tasks) {
    assert.equal(task.status, 'CANCELLED');
  }
  assert.equal(result.workflow.stages[1].status, 'PENDING');
  assert.equal(recorder.calls.filter((call) => call.role === 'reviewer').length, 0);
  assert.equal(recorder.calls.filter((call) => call.role === 'worker').length, 2);
  assert.equal(
    readTreeText(scope.profile.stateDir).includes('LATE-WORKER-SENTINEL'),
    false
  );
  assert.equal(service.list(scope).workflows[0].status, 'CANCELLED');
});

test('cancel in a later stage discards its late result but keeps earlier verified artifacts', {
  timeout: 15000,
}, async () => {
  const scope = makeScope();
  const plan = makePlan({
    workflowId: 'cancel-stage-two',
    stages: [
      makeStage('s1', [makeTask('a', { output: ref('first', 1) })]),
      makeStage('s2', [
        makeTask('b', { inputs: [ref('first', 1)], output: ref('second', 1) }),
      ]),
    ],
  });
  const controller = new AbortController();
  const stageTwoStarted = deferred();
  const recorder = recordingNode(async ({ role, prompt, signal }) => {
    const parsed = JSON.parse(prompt);
    if (role === 'worker' && parsed.task.id === 'a') {
      return workerSuccess({ stage: 1 });
    }
    if (role === 'reviewer' && parsed.task.id === 'a') {
      return reviewPassFor(prompt);
    }
    if (role === 'worker' && parsed.task.id === 'b') {
      stageTwoStarted.resolve();
      await new Promise((resolve) => {
        if (signal?.aborted) resolve();
        else signal?.addEventListener('abort', resolve, { once: true });
      });
      return workerSuccess({ late: 'LATE-STAGE-TWO-SENTINEL' });
    }
    throw new Error('reviewer must not run for the cancelled stage');
  });
  const service = createStagedWorkflowService({ runNode: recorder.runNode });

  const running = service.run(scope, plan, controller.signal);
  await stageTwoStarted.promise;
  controller.abort();
  const result = await running;

  assert.equal(result.workflow.status, 'CANCELLED');
  assert.deepEqual(result.artifacts, [
    { key: 'first', version: 1, value: { stage: 1 } },
  ]);
  assert.equal(result.workflow.stages[0].status, 'VERIFIED');
  assert.equal(result.workflow.stages[1].status, 'CANCELLED');
  assert.equal(result.workflow.stages[1].tasks[0].status, 'CANCELLED');
  assert.equal(
    readTreeText(scope.profile.stateDir).includes('LATE-STAGE-TWO-SENTINEL'),
    false
  );
  assert.equal(service.list(scope).workflows[0].status, 'CANCELLED');
});

test('cancel after a draft reaches review prevents the final commit', {
  timeout: 15000,
}, async () => {
  const scope = makeScope();
  const plan = makePlan({ workflowId: 'cancel-review' });
  const controller = new AbortController();
  const reviewStarted = deferred();
  const recorder = recordingNode(async ({ role, prompt, signal }) => {
    if (role === 'worker') return workerSuccess({ token: 'UNPUBLISHED-SENTINEL' });
    reviewStarted.resolve();
    await new Promise((resolve) => {
      if (signal?.aborted) resolve();
      else signal?.addEventListener('abort', resolve, { once: true });
    });
    return reviewPassFor(prompt);
  });
  const service = createStagedWorkflowService({ runNode: recorder.runNode });

  const running = service.run(scope, plan, controller.signal);
  await reviewStarted.promise;
  controller.abort();
  const result = await running;

  assert.equal(result.workflow.status, 'CANCELLED');
  assert.deepEqual(result.artifacts, []);
  assert.equal(result.workflow.stages[0].tasks[0].status, 'CANCELLED');
  assert.equal(
    readTreeText(scope.profile.stateDir).includes('UNPUBLISHED-SENTINEL'),
    false
  );
});

test('an already-aborted signal creates no model work and marks the workflow cancelled', {
  timeout: 10000,
}, async () => {
  const scope = makeScope();
  const plan = makePlan({ workflowId: 'cancel-early' });
  const controller = new AbortController();
  controller.abort();
  const recorder = recordingNode(() => {
    throw new Error('no node may run after abort');
  });
  const service = createStagedWorkflowService({ runNode: recorder.runNode });
  const result = await service.run(scope, plan, controller.signal);
  assert.equal(result.workflow.status, 'CANCELLED');
  assert.deepEqual(result.artifacts, []);
  assert.equal(recorder.calls.length, 0);
  assert.equal(service.list(scope).workflows[0].status, 'CANCELLED');
});

// ---------------------------------------------------------------------------
// Concurrency cap and optional tasks
// ---------------------------------------------------------------------------

test('never runs more than two sibling tasks and starts the third after one ends', {
  timeout: 15000,
}, async () => {
  const scope = makeScope();
  const plan = makePlan({
    workflowId: 'parallel-cap',
    stages: [
      makeStage('s1', [
        makeTask('a', { output: ref('a', 1) }),
        makeTask('b', { output: ref('b', 1) }),
        makeTask('c', { output: ref('c', 1) }),
      ]),
    ],
  });
  let active = 0;
  let maxActive = 0;
  let startedCount = 0;
  const firstTwoStarted = deferred();
  const releaseFirstTwo = deferred();
  const events = [];

  const recorder = recordingNode(async ({ role, prompt }) => {
    const parsed = JSON.parse(prompt);
    if (role === 'reviewer') return reviewPassFor(prompt);
    active += 1;
    maxActive = Math.max(maxActive, active);
    startedCount += 1;
    events.push(`start:${parsed.task.id}`);
    if (startedCount === 2) firstTwoStarted.resolve();
    if (startedCount <= 2) await releaseFirstTwo.promise;
    active -= 1;
    events.push(`end:${parsed.task.id}`);
    return workerSuccess({ task: parsed.task.id });
  });
  const service = createStagedWorkflowService({ runNode: recorder.runNode });

  const running = service.run(scope, plan);
  await firstTwoStarted.promise;
  assert.equal(startedCount, 2, 'the third sibling must wait for a free slot');
  releaseFirstTwo.resolve();
  const result = await running;

  assert.equal(maxActive, 2);
  const thirdStart = events.indexOf('start:c');
  const firstEnd = events.findIndex((event) => event.startsWith('end:'));
  assert.ok(thirdStart > firstEnd, 'third task starts after a sibling finishes');
  assert.equal(result.workflow.status, 'COMPLETED');
  assert.equal(result.workflow.stages[0].tasks.filter((task) => task.status === 'VERIFIED').length, 3);
});

test('optional task failures never block the stage or satisfy dependencies', {
  timeout: 20000,
}, async () => {
  const scope = makeScope();
  const plan = makePlan({
    workflowId: 'optional',
    stages: [
      makeStage('s1', [
        makeTask('a', { output: ref('req', 1) }),
        makeTask('b', { output: ref('opt', 1), required: false }),
      ]),
      makeStage('s2', [
        makeTask('c', { inputs: [ref('req', 1)], output: ref('final', 1) }),
      ]),
    ],
  });
  const recorder = recordingNode(({ role, prompt }) => {
    const parsed = JSON.parse(prompt);
    if (role === 'worker') {
      if (parsed.task.id === 'a') return workerSuccess({ req: 'REQ-SENTINEL' });
      if (parsed.task.id === 'b') return workerSuccess({ opt: 'OPT-SENTINEL' });
      assert.deepEqual(parsed.inputs, [
        { key: 'req', version: 1, value: { req: 'REQ-SENTINEL' } },
      ]);
      return workerSuccess({ final: 'FINAL-SENTINEL' });
    }
    if (parsed.task.id === 'b') return reviewRejectFor(prompt);
    return reviewPassFor(prompt);
  });
  const service = createStagedWorkflowService({ runNode: recorder.runNode });

  const result = await service.run(scope, plan);
  assert.equal(result.workflow.status, 'COMPLETED');
  assert.equal(result.workflow.stages[0].status, 'VERIFIED');
  const optionalTask = result.workflow.stages[0].tasks.find((task) => task.id === 'b');
  assert.equal(optionalTask.status, 'FAILED');
  assert.equal(optionalTask.attempts, 2);
  assert.deepEqual(result.workflow.artifacts, [
    { key: 'req', version: 1 },
    { key: 'final', version: 1 },
  ]);
  assert.deepEqual(result.artifacts, [
    { key: 'req', version: 1, value: { req: 'REQ-SENTINEL' } },
    { key: 'final', version: 1, value: { final: 'FINAL-SENTINEL' } },
  ]);
  assert.equal(JSON.stringify(result.workflow).includes('OPT-SENTINEL'), false);
});

// ---------------------------------------------------------------------------
// Bounded persistence
// ---------------------------------------------------------------------------

test('bounds persisted records without deleting user state', { timeout: 60000 }, async () => {
  const scope = makeScope({ profileId: 'bulk-profile', sessionId: 'bulk-session' });
  const recorder = recordingNode(({ role, prompt }) => {
    if (role === 'worker') return workerSuccess({ ok: true });
    return reviewPassFor(prompt);
  });
  const service = createStagedWorkflowService({ runNode: recorder.runNode });

  for (let index = 0; index < STAGED_WORKFLOW_LIMITS.maxWorkflowsPerScope; index += 1) {
    const plan = makePlan({
      workflowId: `bulk-${index}`,
      stages: [
        makeStage('s1', [
          makeTask('t', { output: ref(`out${index}`, 1) }),
        ]),
      ],
    });
    const result = await service.run(scope, plan);
    assert.equal(result.workflow.status, 'COMPLETED');
  }

  const scopeDir = path.join(
    scope.profile.stateDir,
    'workbench',
    'staged-workflows',
    fs.readdirSync(path.join(scope.profile.stateDir, 'workbench', 'staged-workflows'))[0]
  );
  assert.match(path.basename(scopeDir), /^[0-9a-f]{32}$/);
  const filesBefore = fs.readdirSync(scopeDir).filter((name) => name.endsWith('.json'));
  assert.equal(filesBefore.length, STAGED_WORKFLOW_LIMITS.maxWorkflowsPerScope);
  for (const name of filesBefore) assert.match(name, /^[0-9a-f]{32}\.json$/);

  const overflow = makePlan({
    workflowId: 'bulk-overflow',
    stages: [makeStage('s1', [makeTask('t', { output: ref('out-overflow', 1) })])],
  });
  await assert.rejects(service.run(scope, overflow), (error) => {
    assert.equal(error.code, 'WORKFLOW_LIMIT');
    assert.equal(error.status, 429);
    return true;
  });

  const filesAfter = fs.readdirSync(scopeDir).filter((name) => name.endsWith('.json'));
  assert.equal(filesAfter.length, filesBefore.length, 'existing records are never deleted');
  const listed = service.list(scope);
  assert.equal(listed.workflows.length, STAGED_WORKFLOW_LIMITS.maxListedWorkflows);
  assert.equal(JSON.stringify(listed).includes('"value"'), false);
  assert.equal(JSON.stringify(listed).includes('"ok"'), false);
});

// ---------------------------------------------------------------------------
// Profile routing: synchronous prepare, authorization, ledger ownership
// ---------------------------------------------------------------------------

test('prepare validates exactly like run, returns a normalized plan, and writes nothing', () => {
  const scope = makeScope({ profileId: 'owner-profile' });
  const recorder = recordingNode(() => {
    throw new Error('prepare must never call runNode');
  });
  const service = createStagedWorkflowService({ runNode: recorder.runNode });
  const plan = {
    workflowId: 'prepared-plan',
    title: 'Prepared plan',
    stages: [
      makeStage('s1', [
        { id: 't1', title: 'Draft', instruction: 'Draft the result.', output: ref('out', 1) },
      ]),
    ],
  };

  const prepared = service.prepare(scope, plan);

  assert.deepEqual(JSON.parse(JSON.stringify(prepared)), {
    workflowId: 'prepared-plan',
    title: 'Prepared plan',
    seeds: [],
    stages: [{
      id: 's1',
      label: 'Stage s1',
      tasks: [{
        id: 't1',
        title: 'Draft',
        instruction: 'Draft the result.',
        required: true,
        inputs: [],
        output: { key: 'out', version: 1 },
        criteria: [],
      }],
    }],
    limits: defaultLimits(),
  });
  assert.equal(Object.keys(prepared).includes('fingerprint'), false);
  assert.match(prepared.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(recorder.calls.length, 0);
  assert.equal(
    fs.existsSync(path.join(scope.profile.stateDir, 'workbench')),
    false,
    'prepare creates no ledger storage'
  );

  assert.throws(
    () => service.prepare(scope, { ...plan, title: '' }),
    (error) => error instanceof StagedWorkflowError &&
      error.code === 'INVALID_PLAN' && error.status === 400
  );
  const secretService = createStagedWorkflowService({
    runNode: recorder.runNode,
    containsSecret: containsFakeSecret,
  });
  assert.throws(
    () => secretService.prepare(scope, { ...plan, title: 'Use sk-live-prepare-sentinel' }),
    (error) => error instanceof StagedWorkflowError &&
      error.code === 'INVALID_PLAN' && error.status === 400
  );
  assert.equal(
    fs.existsSync(path.join(scope.profile.stateDir, 'workbench')),
    false,
    'rejected prepare calls create no storage either'
  );
  assert.equal(recorder.calls.length, 0);
});

test('prepare and run refuse unauthorized target Profiles before storage or model work', async () => {
  const scope = makeScope({ profileId: 'owner-profile' });
  const plan = makePlan({
    workflowId: 'cross-profile-denied',
    stages: [
      makeStage('s1', [
        makeTask('a', {
          output: ref('x', 1),
          workerProfileId: 'profile-worker',
          reviewerProfileId: 'profile-reviewer',
        }),
      ]),
    ],
  });
  const recorder = recordingNode(() => {
    throw new Error('runNode must not run for an unauthorized plan');
  });
  const noCallback = createStagedWorkflowService({ runNode: recorder.runNode });

  for (const invoke of [
    () => noCallback.prepare(scope, plan),
    () => noCallback.run(scope, plan),
  ]) {
    await assert.rejects(async () => invoke(), (error) => {
      assert.ok(error instanceof StagedWorkflowError);
      assert.equal(error.code, 'WORKFLOW_FORBIDDEN');
      assert.equal(error.status, 403);
      return true;
    });
  }
  assert.equal(recorder.calls.length, 0);
  assert.equal(fs.existsSync(path.join(scope.profile.stateDir, 'workbench')), false);

  const denying = authorizeRecorder((grantScope, profileId) => {
    if (profileId === 'profile-worker') return { id: profileId };
    throw Object.assign(new Error('workflow grant is missing'), { status: 403 });
  });
  const denied = createStagedWorkflowService({
    runNode: recorder.runNode,
    authorizeProfile: denying.authorizeProfile,
  });
  assert.throws(
    () => denied.prepare(scope, plan),
    (error) => error instanceof StagedWorkflowError &&
      error.code === 'WORKFLOW_FORBIDDEN' &&
      error.message === 'workflow grant is missing' &&
      error.status === 403
  );
  await assert.rejects(denied.run(scope, plan), (error) => {
    assert.equal(error.code, 'WORKFLOW_FORBIDDEN');
    assert.equal(error.message, 'workflow grant is missing');
    assert.equal(error.status, 403);
    return true;
  });
  assert.equal(recorder.calls.length, 0, 'a denied plan never reaches a node');
  assert.equal(fs.existsSync(path.join(scope.profile.stateDir, 'workbench')), false);

  // Returning undefined authorizes the owner but is a denial for anyone else.
  const silent = authorizeRecorder(() => undefined);
  const silentService = createStagedWorkflowService({
    runNode: recorder.runNode,
    authorizeProfile: silent.authorizeProfile,
  });
  assert.throws(
    () => silentService.prepare(scope, plan),
    (error) => error instanceof StagedWorkflowError &&
      error.code === 'WORKFLOW_FORBIDDEN' && error.status === 403
  );

  // Explicit same-owner ids need no callback at all.
  const ownerPlan = makePlan({
    workflowId: 'same-owner-explicit',
    stages: [
      makeStage('s1', [
        makeTask('a', {
          output: ref('x', 1),
          workerProfileId: 'owner-profile',
          reviewerProfileId: 'owner-profile',
        }),
      ]),
    ],
  });
  const ownerNode = recordingNode((request) => {
    assert.equal(request.targetProfileId, 'owner-profile');
    return request.role === 'worker'
      ? workerSuccess({ ok: true })
      : reviewPassFor(request.prompt);
  });
  const ownerService = createStagedWorkflowService({ runNode: ownerNode.runNode });
  const ownerPrepared = ownerService.prepare(scope, ownerPlan);
  assert.equal(ownerPrepared.stages[0].tasks[0].workerProfileId, 'owner-profile');
  assert.equal(ownerPrepared.stages[0].tasks[0].reviewerProfileId, 'owner-profile');
  const ownerResult = await ownerService.run(scope, ownerPlan);
  assert.equal(ownerResult.workflow.status, 'COMPLETED');
  assert.equal(ownerResult.workflow.stages[0].tasks[0].workerProfileId, 'owner-profile');
  assert.equal(ownerNode.calls.filter((call) => call.role === 'worker').length, 1);
  assert.equal(ownerNode.calls.filter((call) => call.role === 'reviewer').length, 1);
});

test('the same target Profile still gets distinct calls, executionIds and only pinned inputs', async () => {
  const scope = makeScope({ profileId: 'owner-profile' });
  const plan = makePlan({
    workflowId: 'same-profile-routing',
    seeds: [
      seed('selected', 1, { note: 'PINNED-SELECTED' }),
      seed('unselected', 1, { note: 'UNSELECTED-SENTINEL' }),
    ],
    stages: [
      makeStage('s1', [
        makeTask('a', {
          inputs: [ref('selected', 1)],
          output: ref('fact', 1),
          workerProfileId: 'shared-profile',
          reviewerProfileId: 'shared-profile',
        }),
      ]),
    ],
  });
  const auth = allowedProfiles(['shared-profile']);
  const recorder = recordingNode((request) => {
    const parsed = JSON.parse(request.prompt);
    assert.equal(request.targetProfileId, 'shared-profile');
    assert.deepEqual(parsed.inputs, [
      { key: 'selected', version: 1, value: { note: 'PINNED-SELECTED' } },
    ]);
    assert.equal(request.prompt.includes('UNSELECTED-SENTINEL'), false);
    if (request.role === 'worker') {
      assert.equal(Object.hasOwn(parsed, 'draft'), false, 'workers never receive a draft');
      return workerSuccess({ token: 'SAME-PROFILE-DRAFT' });
    }
    assert.deepEqual(parsed.draft, {
      summary: 'Completed the requested task.',
      value: { token: 'SAME-PROFILE-DRAFT' },
    });
    return reviewPassFor(request.prompt);
  });
  const service = createStagedWorkflowService({
    runNode: recorder.runNode,
    authorizeProfile: auth.authorizeProfile,
  });

  const prepared = service.prepare(scope, plan);
  assert.equal(prepared.stages[0].tasks[0].workerProfileId, 'shared-profile');
  assert.equal(prepared.stages[0].tasks[0].reviewerProfileId, 'shared-profile');
  assert.equal(
    fs.existsSync(path.join(scope.profile.stateDir, 'workbench')),
    false,
    'an authorized prepare still persists nothing'
  );

  const result = await service.run(scope, plan);
  assert.equal(result.workflow.status, 'COMPLETED');
  assert.deepEqual(result.artifacts, [
    { key: 'fact', version: 1, value: { token: 'SAME-PROFILE-DRAFT' } },
  ]);

  assert.equal(recorder.calls.length, 2);
  assert.deepEqual(
    recorder.calls.map((call) => call.role).sort(),
    ['reviewer', 'worker']
  );
  for (const call of recorder.calls) {
    assert.equal(call.targetProfileId, 'shared-profile');
  }
  const executionIds = recorder.calls.map((call) => call.executionId);
  assert.equal(new Set(executionIds).size, 2, 'calls to one Profile still get distinct ids');
  assert.ok(auth.calls.length >= 4, 'preflight, both dispatches and publication are rechecked');
  for (const call of auth.calls) {
    assert.equal(call.profileId, 'shared-profile');
    assert.equal(call.scope, scope, 'authorization receives the trusted owner scope');
  }
  const metadataTask = result.workflow.stages[0].tasks[0];
  assert.equal(metadataTask.workerProfileId, 'shared-profile');
  assert.equal(metadataTask.reviewerProfileId, 'shared-profile');
});

test('an independent reviewer receives its pinned inputs, the draft, and no sibling data', {
  timeout: 15000,
}, async () => {
  const scope = makeScope({ profileId: 'owner-profile' });
  const targetStateDir = path.join(tempDir('target-state'), 'state');
  const plan = makePlan({
    workflowId: 'independent-reviewer',
    seeds: [
      seed('source', 1, { note: 'SELECTED-SOURCE' }),
      seed('unselected', 1, { note: 'UNSELECTED-SOURCE-SENTINEL' }),
    ],
    stages: [
      makeStage('s1', [
        makeTask('a', {
          inputs: [ref('source', 1)],
          output: ref('draft', 1),
          workerProfileId: 'profile-worker',
          reviewerProfileId: 'profile-reviewer',
        }),
        makeTask('b', { output: ref('sibling', 1) }),
      ]),
    ],
  });
  const auth = authorizeRecorder((grantScope, profileId) => {
    if (!['profile-worker', 'profile-reviewer', 'owner-profile'].includes(profileId)) {
      throw Object.assign(new Error('unexpected profile'), { status: 403 });
    }
    // A trusted profile's stateDir is never used for ledger storage.
    return { id: profileId, stateDir: targetStateDir };
  });
  const recorder = recordingNode((request) => {
    const parsed = JSON.parse(request.prompt);
    if (request.role === 'worker' && parsed.task.id === 'a') {
      assert.deepEqual(Object.keys(parsed).sort(), ['inputs', 'responseFormat', 'task']);
      assert.deepEqual(requestKeys(request).sort(), [
        'executionId', 'prompt', 'role', 'scope', 'signal', 'targetProfileId',
      ]);
      assert.deepEqual(parsed.inputs, [
        { key: 'source', version: 1, value: { note: 'SELECTED-SOURCE' } },
      ]);
      assert.equal(request.prompt.includes('UNSELECTED-SOURCE-SENTINEL'), false);
      assert.equal(request.prompt.includes('SIBLING-BODY'), false);
      return workerSuccess({ body: 'DRAFT-BODY' });
    }
    if (request.role === 'worker') {
      return workerSuccess({ body: 'SIBLING-BODY' });
    }
    if (parsed.task.id === 'a') {
      assert.deepEqual(Object.keys(parsed).sort(), [
        'attempt', 'draft', 'inputs', 'responseFormat', 'task',
      ]);
      assert.deepEqual(parsed.inputs, [
        { key: 'source', version: 1, value: { note: 'SELECTED-SOURCE' } },
      ]);
      assert.deepEqual(parsed.draft, {
        summary: 'Completed the requested task.',
        value: { body: 'DRAFT-BODY' },
      });
      assert.equal(request.prompt.includes('UNSELECTED-SOURCE-SENTINEL'), false);
      assert.equal(request.prompt.includes('SIBLING-BODY'), false);
      return reviewPassFor(request.prompt);
    }
    assert.deepEqual(parsed.inputs, []);
    assert.deepEqual(parsed.draft.value, { body: 'SIBLING-BODY' });
    return reviewPassFor(request.prompt);
  });
  const service = createStagedWorkflowService({
    runNode: recorder.runNode,
    authorizeProfile: auth.authorizeProfile,
  });

  const result = await service.run(scope, plan);
  assert.equal(result.workflow.status, 'COMPLETED');

  const workerA = recorder.calls.find(
    (call) => call.role === 'worker' && parse(call).task.id === 'a'
  );
  const reviewerA = recorder.calls.find(
    (call) => call.role === 'reviewer' && parse(call).task.id === 'a'
  );
  const workerB = recorder.calls.find(
    (call) => call.role === 'worker' && parse(call).task.id === 'b'
  );
  assert.equal(workerA.targetProfileId, 'profile-worker');
  assert.equal(reviewerA.targetProfileId, 'profile-reviewer');
  assert.equal(workerB.targetProfileId, 'owner-profile', 'omitted target defaults to the owner');
  const executionIds = recorder.calls.map((call) => call.executionId);
  assert.equal(new Set(executionIds).size, executionIds.length);
  for (const call of auth.calls) assert.equal(call.scope, scope);

  const tasks = Object.fromEntries(
    result.workflow.stages[0].tasks.map((task) => [task.id, task])
  );
  assert.equal(tasks.a.workerProfileId, 'profile-worker');
  assert.equal(tasks.a.reviewerProfileId, 'profile-reviewer');
  assert.equal(Object.hasOwn(tasks.b, 'workerProfileId'), false);
  assert.equal(Object.hasOwn(tasks.b, 'reviewerProfileId'), false);
  const listed = service.list(scope).workflows[0];
  const listedTasks = Object.fromEntries(
    listed.stages[0].tasks.map((task) => [task.id, task])
  );
  assert.equal(listedTasks.a.workerProfileId, 'profile-worker');
  assert.equal(listedTasks.a.reviewerProfileId, 'profile-reviewer');
  assert.equal(Object.hasOwn(listedTasks.b, 'workerProfileId'), false);
  assert.equal(JSON.stringify(listedTasks.b).includes('ProfileId'), false);

  // The ledger stays in the original owner's Profile directory and scope.
  const files = recordFiles(scope);
  assert.equal(files.length, 1);
  const stored = JSON.parse(fs.readFileSync(files[0], 'utf8'));
  assert.equal(stored.owner.profileId, 'owner-profile');
  assert.equal(stored.owner.sessionId, scope.sessionId);
  assert.match(stored.planFingerprint, /^[0-9a-f]{64}$/);
  assert.equal(stored.stages[0].tasks[0].workerProfileId, 'profile-worker');
  assert.equal(stored.stages[0].tasks[0].reviewerProfileId, 'profile-reviewer');
  assert.equal(Object.hasOwn(stored.stages[0].tasks[1], 'workerProfileId'), false);
  assert.equal(
    fs.existsSync(path.join(targetStateDir, 'workbench')),
    false,
    'a trusted target Profile stateDir is never used for storage'
  );

  const foreignScope = {
    profile: { id: 'profile-worker', stateDir: scope.profile.stateDir },
    sessionId: scope.sessionId,
    cwd: scope.cwd,
  };
  assert.deepEqual(service.list(foreignScope).workflows, []);
  const foreignSession = {
    profile: { id: 'owner-profile', stateDir: scope.profile.stateDir },
    sessionId: 'other-session',
    cwd: scope.cwd,
  };
  assert.deepEqual(service.list(foreignSession).workflows, []);
});

test('revocation during a worker call prevents review and publication', {
  timeout: 15000,
}, async () => {
  const scope = makeScope({ profileId: 'owner-profile' });
  const allowed = new Set(['profile-worker', 'profile-reviewer']);
  const auth = authorizeRecorder((grantScope, profileId) => {
    if (!allowed.has(profileId)) {
      throw Object.assign(new Error(`Profile ${profileId} was revoked`), { status: 403 });
    }
    return { id: profileId };
  });
  const plan = makePlan({
    workflowId: 'revoke-during-worker',
    stages: [
      makeStage('s1', [
        makeTask('a', {
          output: ref('x', 1),
          workerProfileId: 'profile-worker',
          reviewerProfileId: 'profile-reviewer',
        }),
      ]),
    ],
  });
  const recorder = recordingNode((request) => {
    assert.equal(request.role, 'worker');
    assert.equal(request.targetProfileId, 'profile-worker');
    allowed.delete('profile-worker');
    return workerSuccess({ token: 'REVOKED-DRAFT-SENTINEL' });
  });
  const service = createStagedWorkflowService({
    runNode: recorder.runNode,
    authorizeProfile: auth.authorizeProfile,
  });

  const result = await service.run(scope, plan);
  assert.equal(result.workflow.status, 'BLOCKED');
  assert.deepEqual(result.artifacts, []);
  const task = result.workflow.stages[0].tasks[0];
  assert.equal(task.status, 'FAILED');
  assert.equal(task.attempts, 1);
  assert.equal(task.note, 'profile authorization revoked');
  assert.equal(recorder.calls.filter((call) => call.role === 'reviewer').length, 0);
  assert.equal(
    readTreeText(scope.profile.stateDir).includes('REVOKED-DRAFT-SENTINEL'),
    false,
    'the late draft is never persisted'
  );
  assert.equal(service.list(scope).workflows[0].status, 'BLOCKED');
});

test('a revoked Profile cannot publish an artifact even after a passing review', {
  timeout: 15000,
}, async () => {
  const scope = makeScope({ profileId: 'owner-profile' });
  const allowed = new Set(['profile-worker', 'profile-reviewer']);
  const auth = authorizeRecorder((grantScope, profileId) => {
    if (!allowed.has(profileId)) {
      throw Object.assign(new Error(`Profile ${profileId} was revoked`), { status: 403 });
    }
    return { id: profileId };
  });
  const plan = makePlan({
    workflowId: 'revoke-before-publication',
    stages: [
      makeStage('s1', [
        makeTask('a', {
          output: ref('x', 1),
          workerProfileId: 'profile-worker',
          reviewerProfileId: 'profile-reviewer',
        }),
      ]),
    ],
  });
  const recorder = recordingNode((request) => {
    if (request.role === 'worker') return workerSuccess({ token: 'UNPUBLISHED-REVIEW-SENTINEL' });
    allowed.delete('profile-reviewer');
    return reviewPassFor(request.prompt);
  });
  const service = createStagedWorkflowService({
    runNode: recorder.runNode,
    authorizeProfile: auth.authorizeProfile,
  });

  const result = await service.run(scope, plan);
  assert.equal(result.workflow.status, 'BLOCKED');
  assert.deepEqual(result.artifacts, [], 'a PASS review cannot overcome revocation');
  const task = result.workflow.stages[0].tasks[0];
  assert.equal(task.status, 'FAILED');
  assert.equal(task.attempts, 1);
  assert.equal(task.note, 'profile authorization revoked');
  assert.equal(recorder.calls.filter((call) => call.role === 'reviewer').length, 1);
  assert.equal(
    readTreeText(scope.profile.stateDir).includes('UNPUBLISHED-REVIEW-SENTINEL'),
    false
  );
});

// ---------------------------------------------------------------------------
// Backward compatibility of plan fingerprints and persisted records
// ---------------------------------------------------------------------------

test('plan fingerprints stay byte-identical to the legacy canonical form when ids are absent', () => {
  const plan = makePlan({
    workflowId: 'legacy-fingerprint',
    seeds: [seed('input', 1, { note: 'seed' })],
    stages: [
      makeStage('s1', [
        makeTask('a', { inputs: [ref('input', 1)], output: ref('out', 1) }),
      ]),
    ],
  });
  const legacyCanonical = {
    workflowId: 'legacy-fingerprint',
    title: 'Staged test workflow',
    seeds: [{ key: 'input', version: 1, value: { note: 'seed' } }],
    stages: [{
      id: 's1',
      label: 'Stage s1',
      tasks: [{
        id: 'a',
        title: 'Task a',
        instruction: 'Produce the requested result for a.',
        required: true,
        inputs: [{ key: 'input', version: 1 }],
        output: { key: 'out', version: 1 },
        criteria: [{ id: 'schema', description: 'The result has the requested shape' }],
      }],
    }],
    limits: defaultLimits(),
  };
  const expected = createHash('sha256')
    .update(JSON.stringify(legacyCanonical))
    .digest('hex')
    .slice(0, 64);

  const normalized = validateStagedWorkflowPlan(plan);
  assert.equal(normalized.fingerprint, expected);
  assert.equal(Object.hasOwn(normalized.stages[0].tasks[0], 'workerProfileId'), false);
  assert.equal(Object.hasOwn(normalized.stages[0].tasks[0], 'reviewerProfileId'), false);

  // Supplying the same fields keyed in a different order cannot change the
  // normalized canonical form.
  const reordered = {
    stages: plan.stages,
    title: plan.title,
    workflowId: plan.workflowId,
    seeds: plan.seeds,
    limits: plan.limits,
  };
  assert.equal(validateStagedWorkflowPlan(reordered).fingerprint, expected);

  const routed = makePlan({
    workflowId: 'legacy-fingerprint',
    seeds: [seed('input', 1, { note: 'seed' })],
    stages: [
      makeStage('s1', [
        makeTask('a', {
          inputs: [ref('input', 1)],
          output: ref('out', 1),
          workerProfileId: 'profile-worker',
        }),
      ]),
    ],
  });
  assert.notEqual(
    validateStagedWorkflowPlan(routed).fingerprint,
    expected,
    'routing ids are part of the fingerprint when present'
  );
});

test('records written before profile routing remain valid and reusable', async () => {
  const scope = makeScope({ profileId: 'owner-profile', sessionId: 'legacy-session' });
  const plan = makePlan({
    workflowId: 'legacy-record',
    title: 'Legacy record',
    stages: [makeStage('s1', [makeTask('a', { output: ref('x', 1) })])],
  });
  const fingerprint = validateStagedWorkflowPlan(plan).fingerprint;
  const cwd = fs.realpathSync(scope.cwd);
  const scopeHash = createHash('sha256')
    .update(JSON.stringify([scope.profile.id, scope.sessionId, cwd]))
    .digest('hex')
    .slice(0, 32);
  const fileHash = createHash('sha256')
    .update('legacy-record')
    .digest('hex')
    .slice(0, 32);
  const dir = path.join(
    scope.profile.stateDir,
    'workbench',
    'staged-workflows',
    scopeHash
  );
  fs.mkdirSync(dir, { recursive: true });
  const timestamp = '2026-11-01T00:00:00.000Z';
  fs.writeFileSync(path.join(dir, `${fileHash}.json`), JSON.stringify({
    schema: 1,
    workflowId: 'legacy-record',
    title: 'Legacy record',
    planFingerprint: fingerprint,
    owner: { profileId: scope.profile.id, sessionId: scope.sessionId, cwd },
    runToken: 'run-legacy',
    createdAt: timestamp,
    updatedAt: timestamp,
    status: 'COMPLETED',
    stages: [{
      id: 's1',
      label: 'Stage s1',
      status: 'VERIFIED',
      tasks: [{
        id: 'a',
        title: 'Task a',
        required: true,
        status: 'VERIFIED',
        attempts: 1,
        inputs: [],
        output: { key: 'x', version: 1 },
      }],
    }],
    artifacts: [{ key: 'x', version: 1, value: { legacy: true } }],
  }));

  const service = createStagedWorkflowService({
    runNode: async () => {
      throw new Error('a completed legacy record must not rerun');
    },
  });
  const listed = service.list(scope);
  assert.equal(listed.workflows.length, 1);
  assert.equal(listed.workflows[0].status, 'COMPLETED');
  assert.equal(Object.hasOwn(listed.workflows[0].stages[0].tasks[0], 'workerProfileId'), false);

  const result = await service.run(scope, plan);
  assert.equal(result.workflow.status, 'COMPLETED');
  assert.deepEqual(result.artifacts, [
    { key: 'x', version: 1, value: { legacy: true } },
  ]);
});
