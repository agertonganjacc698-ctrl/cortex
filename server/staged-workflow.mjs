/**
 * Scoped staged-workflow ledger.
 *
 * One Workbench turn (Profile + session + canonical cwd) may submit a bounded
 * plan. Worker nodes produce draft artifacts; a separately invoked reviewer
 * must return a strict PASS verdict with one evidence-bearing check per
 * criterion before the artifact becomes immutable and visible. Stages run as a
 * barrier: only required, verified artifacts from earlier stages may be read,
 * and later stages start only after every required task in earlier stages is
 * VERIFIED.
 *
 * Trust boundary:
 * - `scope` is trusted caller state. Identity is profile.id + sessionId +
 *   canonical cwd; the user workflowId is hashed into a fixed state path.
 * - Optional task fields `workerProfileId`/`reviewerProfileId` are local Profile
 *   identifiers, never paths or commands. They choose the target of that node
 *   call only; every record stays in the invoking owner's profile state. Grants
 *   are rechecked at prepare, before every dispatch and before publication.
 * - Model/node text is untrusted JSON. Worker output that is malformed,
 *   oversized, failed, credential-like, or carries unexpected fields is never
 *   committed.
 * - Persisted records contain private artifact values and reviewer evidence.
 *   `list()` only ever returns metadata (no values, seeds, drafts or evidence).
 *
 * No tools, shell, MCP or file writes are performed here. The injected
 * `runNode` is the only way model work happens.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

export const STAGED_WORKFLOW_LIMITS = Object.freeze({
  maxStages: 6,
  maxTasks: 12,
  maxSeeds: 16,
  maxInputsPerTask: 8,
  maxCriteriaPerTask: 8,
  maxPlanBytes: 128 * 1024,
  maxValueBytes: 32 * 1024,
  maxSummaryLength: 500,
  maxEvidenceLength: 1000,
  maxInstructionLength: 4000,
  maxTitleLength: 200,
  maxIdLength: 64,
  maxWorkflowIdLength: 128,
  maxVersion: 64,
  maxParallel: 2,
  maxAttempts: 2,
  maxNodeTextBytes: 64 * 1024,
  maxPromptBytes: 512 * 1024,
  maxFeedbackBytes: 2048,
  maxRecordBytes: 4 * 1024 * 1024,
  maxWorkflowsPerScope: 50,
  maxListedWorkflows: 50,
});

const L = STAGED_WORKFLOW_LIMITS;

const WORKFLOW_STATUSES = new Set([
  'RUNNING',
  'COMPLETED',
  'BLOCKED',
  'CANCELLED',
  'INTERRUPTED',
]);
const STAGE_STATUSES = new Set([
  'PENDING',
  'RUNNING',
  'VERIFIED',
  'BLOCKED',
  'CANCELLED',
  'INTERRUPTED',
]);
const TASK_STATUSES = new Set([
  'PENDING',
  'RUNNING',
  'REVIEWING',
  'VERIFIED',
  'FAILED',
  'CANCELLED',
]);

const PLAN_KEYS = ['workflowId', 'title', 'seeds', 'stages', 'limits'];
const LIMIT_KEYS = [
  'maxStages',
  'maxTasks',
  'maxSeeds',
  'maxBytes',
  'maxParallel',
  'maxAttempts',
];
const SEED_KEYS = ['key', 'version', 'value'];
const STAGE_KEYS = ['id', 'label', 'tasks'];
const TASK_KEYS = [
  'id',
  'title',
  'instruction',
  'required',
  'inputs',
  'output',
  'criteria',
  'workerProfileId',
  'reviewerProfileId',
];
const REF_KEYS = ['key', 'version'];
const CRITERION_KEYS = ['id', 'description'];
const WORKER_KEYS = ['status', 'summary', 'value'];
const REVIEW_KEYS = ['verdict', 'checks', 'summary'];
const CHECK_KEYS = ['id', 'status', 'evidence'];

const DEFAULT_LIMITS = Object.freeze({
  maxStages: L.maxStages,
  maxTasks: L.maxTasks,
  maxSeeds: L.maxSeeds,
  maxBytes: L.maxPlanBytes,
  maxParallel: L.maxParallel,
  maxAttempts: L.maxAttempts,
});

const CONTROL = /[\u0000-\u001f\u007f]/;
// A workflow target is a Profile identifier, never a path, object or command.
// This accepts the registry's profile-id alphabet (plus uppercase for trusted
// callers) and rejects separators, whitespace and shell-shaped strings.
const PROFILE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const VACUOUS_EVIDENCE = new Set([
  'pass',
  'passed',
  'ok',
  'okay',
  'yes',
  'true',
  'done',
  'n/a',
  'na',
  'none',
  '-',
  '--',
]);

export class StagedWorkflowError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'StagedWorkflowError';
    this.code = code;
    this.status = status;
  }
}

function fail(code, message, status = 400) {
  throw new StagedWorkflowError(code, message, status);
}

function invalid(message) {
  fail('INVALID_PLAN', message);
}

function invalidScope(message) {
  fail('INVALID_SCOPE', message);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function assertAllowedKeys(object, allowed, label) {
  if (!isPlainObject(object)) invalid(`${label} must be a JSON object.`);
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) {
      invalid(`${label} contains unsupported field ${JSON.stringify(key)}.`);
    }
  }
}

function textValue(value, label, max, { identity = false } = {}) {
  if (typeof value !== 'string') invalid(`${label} must be a string.`);
  if (!value.trim()) invalid(`${label} must not be empty.`);
  if (value.length > max) invalid(`${label} is too long (maximum ${max}).`);
  if (identity) {
    if (CONTROL.test(value)) invalid(`${label} must not contain control characters.`);
    if (value.trim() !== value) invalid(`${label} must not have surrounding whitespace.`);
  }
  return value;
}

function profileIdValue(value, label) {
  if (typeof value !== 'string') {
    invalid(`${label} must be a local Profile id string, not a path or object.`);
  }
  if (!PROFILE_ID_PATTERN.test(value)) {
    invalid(
      `${label} must be a local Profile id using letters, numbers, '.', '_' or '-' ` +
        `(maximum ${L.maxIdLength} characters).`
    );
  }
  return value;
}

function versionValue(value, label) {
  if (!Number.isInteger(value) || value < 1 || value > L.maxVersion) {
    invalid(`${label} must be an integer between 1 and ${L.maxVersion}.`);
  }
  return value;
}

function refValue(value, label) {
  assertAllowedKeys(value, REF_KEYS, label);
  if (!hasOwn(value, 'key') || !hasOwn(value, 'version')) {
    invalid(`${label} must have exactly key and version.`);
  }
  return {
    key: textValue(value.key, `${label}.key`, L.maxIdLength, { identity: true }),
    version: versionValue(value.version, `${label}.version`),
  };
}

function refKey(key, version) {
  return JSON.stringify([key, version]);
}

function serializedBytes(value) {
  try {
    const text = JSON.stringify(value);
    if (typeof text !== 'string') return null;
    return Buffer.byteLength(text);
  } catch {
    return null;
  }
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function nowIso() {
  return new Date().toISOString();
}

function newToken(prefix) {
  return `${prefix}-${randomBytes(12).toString('hex')}`;
}

function hash(value, length = 32) {
  return createHash('sha256').update(value).digest('hex').slice(0, length);
}

function sameOwner(owner, ctx) {
  return (
    isPlainObject(owner) &&
    owner.profileId === ctx.profileId &&
    owner.sessionId === ctx.sessionId &&
    owner.cwd === ctx.cwd
  );
}

function inside(root, target) {
  return target === root || target.startsWith(root + path.sep);
}

// ---------------------------------------------------------------------------
// Trusted scope
// ---------------------------------------------------------------------------

function resolveScope(scope) {
  if (!isPlainObject(scope)) invalidScope('A trusted workflow scope is required.');
  const profile = scope.profile;
  if (!isPlainObject(profile)) invalidScope('scope.profile is required.');
  if (typeof profile.id !== 'string' || !profile.id.trim()) {
    invalidScope('scope.profile.id must be a non-empty string.');
  }
  if (CONTROL.test(profile.id) || profile.id.trim() !== profile.id) {
    invalidScope('scope.profile.id must not contain control characters or surrounding whitespace.');
  }
  if (typeof profile.stateDir !== 'string' || !profile.stateDir) {
    invalidScope('scope.profile.stateDir is required.');
  }
  if (!path.isAbsolute(profile.stateDir) || profile.stateDir.includes('\u0000')) {
    invalidScope('scope.profile.stateDir must be an absolute path.');
  }
  if (typeof scope.sessionId !== 'string' || !scope.sessionId.trim()) {
    invalidScope('scope.sessionId must be a non-empty string.');
  }
  if (CONTROL.test(scope.sessionId) || scope.sessionId.trim() !== scope.sessionId) {
    invalidScope('scope.sessionId must not contain control characters or surrounding whitespace.');
  }
  if (typeof scope.cwd !== 'string' || !scope.cwd) {
    invalidScope('scope.cwd must be an absolute directory path.');
  }
  if (!path.isAbsolute(scope.cwd) || scope.cwd.includes('\u0000')) {
    invalidScope('scope.cwd must be an absolute directory path.');
  }
  let cwd;
  try {
    if (!fs.statSync(scope.cwd).isDirectory()) invalidScope('scope.cwd must be a directory.');
    cwd = fs.realpathSync(scope.cwd);
  } catch (error) {
    if (error instanceof StagedWorkflowError) throw error;
    invalidScope('scope.cwd must be an existing directory.');
  }
  return {
    rawScope: scope,
    profileId: profile.id,
    sessionId: scope.sessionId,
    cwd,
    stateDir: path.resolve(profile.stateDir),
  };
}

function scopePaths(ctx, workflowId) {
  const base = path.join(ctx.stateDir, 'workbench', 'staged-workflows');
  const scopeHash = hash(JSON.stringify([ctx.profileId, ctx.sessionId, ctx.cwd]));
  const scopeDir = path.join(base, scopeHash);
  return {
    base,
    scopeDir,
    file: path.join(scopeDir, hash(workflowId) + '.json'),
  };
}

// ---------------------------------------------------------------------------
// Plan validation
// ---------------------------------------------------------------------------

/**
 * Validate a plan completely before any storage or model work. Returns a
 * normalized plan (defaults applied) plus a stable fingerprint used to reject
 * same-id/different-plan submissions.
 */
export function validateStagedWorkflowPlan(input) {
  const planBytes = serializedBytes(input);
  if (planBytes === null) invalid('Plan must be JSON-serializable.');
  if (planBytes > L.maxPlanBytes) {
    invalid(`Plan is too large (maximum ${L.maxPlanBytes} bytes).`);
  }
  assertAllowedKeys(input, PLAN_KEYS, 'plan');
  if (!hasOwn(input, 'workflowId') || !hasOwn(input, 'title') || !hasOwn(input, 'stages')) {
    invalid('plan requires workflowId, title and stages.');
  }

  const workflowId = textValue(
    input.workflowId,
    'plan.workflowId',
    L.maxWorkflowIdLength,
    { identity: true }
  );
  const title = textValue(input.title, 'plan.title', L.maxTitleLength);

  const rawSeeds = input.seeds === undefined ? [] : input.seeds;
  if (!Array.isArray(rawSeeds)) invalid('plan.seeds must be an array.');
  if (rawSeeds.length > L.maxSeeds) {
    invalid(`plan.seeds may contain at most ${L.maxSeeds} entries.`);
  }
  const seeds = [];
  const seedRefs = new Map();
  for (const [index, raw] of rawSeeds.entries()) {
    const label = `plan.seeds[${index}]`;
    assertAllowedKeys(raw, SEED_KEYS, label);
    if (!hasOwn(raw, 'key') || !hasOwn(raw, 'version') || !hasOwn(raw, 'value')) {
      invalid(`${label} must have key, version and value.`);
    }
    const key = textValue(raw.key, `${label}.key`, L.maxIdLength, { identity: true });
    const version = versionValue(raw.version, `${label}.version`);
    const valueBytes = serializedBytes(raw.value);
    if (valueBytes === null) invalid(`${label}.value must be JSON-serializable.`);
    if (valueBytes > L.maxValueBytes) {
      invalid(`${label}.value is too large (maximum ${L.maxValueBytes} bytes).`);
    }
    const id = refKey(key, version);
    if (seedRefs.has(id)) {
      invalid(`Duplicate seed writer for ${key}@${version}.`);
    }
    seedRefs.set(id, { key, version, value: cloneJson(raw.value) });
    seeds.push({ key, version, value: cloneJson(raw.value) });
  }

  const rawStages = input.stages;
  if (!Array.isArray(rawStages) || rawStages.length < 1) {
    invalid('plan.stages must be a non-empty array.');
  }
  if (rawStages.length > L.maxStages) {
    invalid(`plan.stages may contain at most ${L.maxStages} stages.`);
  }

  const stages = [];
  const stageIds = new Set();
  const taskIds = new Set();
  let taskCount = 0;

  for (const [stageIndex, rawStage] of rawStages.entries()) {
    const stageLabel = `plan.stages[${stageIndex}]`;
    assertAllowedKeys(rawStage, STAGE_KEYS, stageLabel);
    if (!hasOwn(rawStage, 'id') || !hasOwn(rawStage, 'label') || !hasOwn(rawStage, 'tasks')) {
      invalid(`${stageLabel} must have id, label and tasks.`);
    }
    const stageId = textValue(rawStage.id, `${stageLabel}.id`, L.maxIdLength, {
      identity: true,
    });
    if (stageIds.has(stageId)) invalid(`Duplicate stage id ${JSON.stringify(stageId)}.`);
    stageIds.add(stageId);
    const stageTitle = textValue(rawStage.label, `${stageLabel}.label`, L.maxTitleLength);
    if (!Array.isArray(rawStage.tasks) || rawStage.tasks.length < 1) {
      invalid(`${stageLabel}.tasks must be a non-empty array.`);
    }
    taskCount += rawStage.tasks.length;
    if (taskCount > L.maxTasks) {
      invalid(`Plan may contain at most ${L.maxTasks} tasks.`);
    }

    const tasks = [];
    for (const [taskIndex, rawTask] of rawStage.tasks.entries()) {
      const taskLabel = `${stageLabel}.tasks[${taskIndex}]`;
      assertAllowedKeys(rawTask, TASK_KEYS, taskLabel);
      if (!hasOwn(rawTask, 'id') || !hasOwn(rawTask, 'title') ||
          !hasOwn(rawTask, 'instruction') || !hasOwn(rawTask, 'output')) {
        invalid(`${taskLabel} requires id, title, instruction and output.`);
      }
      const taskId = textValue(rawTask.id, `${taskLabel}.id`, L.maxIdLength, {
        identity: true,
      });
      if (taskIds.has(taskId)) invalid(`Duplicate task id ${JSON.stringify(taskId)}.`);
      taskIds.add(taskId);
      const taskTitle = textValue(rawTask.title, `${taskLabel}.title`, L.maxTitleLength);
      const instruction = textValue(
        rawTask.instruction,
        `${taskLabel}.instruction`,
        L.maxInstructionLength
      );
      const required = rawTask.required === undefined ? true : rawTask.required;
      if (typeof required !== 'boolean') {
        invalid(`${taskLabel}.required must be a boolean.`);
      }

      const rawInputs = rawTask.inputs === undefined ? [] : rawTask.inputs;
      if (!Array.isArray(rawInputs)) invalid(`${taskLabel}.inputs must be an array.`);
      if (rawInputs.length > L.maxInputsPerTask) {
        invalid(`${taskLabel}.inputs may contain at most ${L.maxInputsPerTask} entries.`);
      }
      const inputs = [];
      const inputRefs = new Set();
      for (const [inputIndex, rawRef] of rawInputs.entries()) {
        const ref = refValue(rawRef, `${taskLabel}.inputs[${inputIndex}]`);
        const id = refKey(ref.key, ref.version);
        if (inputRefs.has(id)) {
          invalid(`${taskLabel} repeats input ${ref.key}@${ref.version}.`);
        }
        inputRefs.add(id);
        inputs.push(ref);
      }

      const output = refValue(rawTask.output, `${taskLabel}.output`);

      const rawCriteria = rawTask.criteria === undefined ? [] : rawTask.criteria;
      if (!Array.isArray(rawCriteria)) invalid(`${taskLabel}.criteria must be an array.`);
      if (rawCriteria.length > L.maxCriteriaPerTask) {
        invalid(`${taskLabel}.criteria may contain at most ${L.maxCriteriaPerTask} entries.`);
      }
      const criteria = [];
      const criterionIds = new Set();
      for (const [criterionIndex, rawCriterion] of rawCriteria.entries()) {
        const criterionLabel = `${taskLabel}.criteria[${criterionIndex}]`;
        assertAllowedKeys(rawCriterion, CRITERION_KEYS, criterionLabel);
        if (!hasOwn(rawCriterion, 'id') || !hasOwn(rawCriterion, 'description')) {
          invalid(`${criterionLabel} must have id and description.`);
        }
        const criterionId = textValue(
          rawCriterion.id,
          `${criterionLabel}.id`,
          L.maxIdLength,
          { identity: true }
        );
        if (criterionIds.has(criterionId)) {
          invalid(`${taskLabel} has duplicate criterion ${JSON.stringify(criterionId)}.`);
        }
        criterionIds.add(criterionId);
        const description = textValue(
          rawCriterion.description,
          `${criterionLabel}.description`,
          L.maxSummaryLength
        );
        criteria.push({ id: criterionId, description });
      }

      // Optional routing identities. They are omitted from the normalized plan
      // (and therefore from the fingerprint) when absent, so existing plans keep
      // their exact fingerprint and persisted status.
      const workerProfileId = rawTask.workerProfileId === undefined
        ? undefined
        : profileIdValue(rawTask.workerProfileId, `${taskLabel}.workerProfileId`);
      const reviewerProfileId = rawTask.reviewerProfileId === undefined
        ? undefined
        : profileIdValue(rawTask.reviewerProfileId, `${taskLabel}.reviewerProfileId`);

      tasks.push({
        id: taskId,
        title: taskTitle,
        instruction,
        required,
        inputs,
        output,
        criteria,
        ...(workerProfileId === undefined ? {} : { workerProfileId }),
        ...(reviewerProfileId === undefined ? {} : { reviewerProfileId }),
      });
    }
    stages.push({ id: stageId, label: stageTitle, tasks });
  }

  // One unique writer per key+version (seeds and task outputs share the space).
  const providers = new Map();
  for (const seed of seeds) {
    providers.set(refKey(seed.key, seed.version), { kind: 'seed' });
  }
  for (const [stageIndex, stage] of stages.entries()) {
    for (const task of stage.tasks) {
      const id = refKey(task.output.key, task.output.version);
      if (providers.has(id)) {
        invalid(`Duplicate writer for ${task.output.key}@${task.output.version}.`);
      }
      providers.set(id, {
        kind: 'task',
        stageIndex,
        required: task.required,
        taskId: task.id,
      });
    }
  }

  // Versions must be 1..N per key with no gaps. Seed versions form a prefix;
  // task revisions continue from them and each later version is published in a
  // strictly later stage. Outputs therefore depend on explicit prior versions.
  const versionsByKey = new Map();
  for (const seed of seeds) {
    const entry = versionsByKey.get(seed.key) || { seeds: [], outputs: [] };
    entry.seeds.push(seed.version);
    versionsByKey.set(seed.key, entry);
  }
  for (const [stageIndex, stage] of stages.entries()) {
    for (const task of stage.tasks) {
      const entry = versionsByKey.get(task.output.key) || { seeds: [], outputs: [] };
      entry.outputs.push({
        version: task.output.version,
        stageIndex,
        taskId: task.id,
      });
      versionsByKey.set(task.output.key, entry);
    }
  }
  for (const [key, entry] of versionsByKey) {
    entry.seeds.sort((a, b) => a - b);
    entry.outputs.sort((a, b) => a.version - b.version);
    for (const [index, version] of entry.seeds.entries()) {
      if (version !== index + 1) {
        invalid(`Seed versions for ${key} must be 1..${entry.seeds.length} without gaps.`);
      }
    }
    for (const [index, output] of entry.outputs.entries()) {
      const expected = entry.seeds.length + index + 1;
      if (output.version !== expected) {
        invalid(`Output versions for ${key} must be 1..${expected} without gaps.`);
      }
      const previous = entry.outputs[index - 1];
      if (previous && previous.stageIndex >= output.stageIndex) {
        invalid(
          `Revision ${key}@${output.version} must be published in a later stage than ` +
            `${key}@${previous.version}.`
        );
      }
    }
  }

  // Inputs are exact versions from seeds or REQUIRED earlier-stage outputs.
  for (const [stageIndex, stage] of stages.entries()) {
    for (const task of stage.tasks) {
      for (const input of task.inputs) {
        const id = refKey(input.key, input.version);
        const provider = providers.get(id);
        if (!provider) {
          invalid(
            `Task ${task.id} inputs unknown artifact ${input.key}@${input.version}.`
          );
        }
        if (provider.kind === 'task') {
          if (provider.stageIndex >= stageIndex) {
            invalid(
              `Task ${task.id} may not read ${input.key}@${input.version} from the ` +
                'same or a later stage.'
            );
          }
          if (!provider.required) {
            invalid(
              `Task ${task.id} may not read optional task output ` +
                `${input.key}@${input.version}.`
            );
          }
        }
      }
    }
  }

  // A revision must explicitly pin the immediately preceding version.
  for (const stage of stages) {
    for (const task of stage.tasks) {
      const { key, version } = task.output;
      if (version <= 1) continue;
      const previous = refKey(key, version - 1);
      if (!task.inputs.some((input) => refKey(input.key, input.version) === previous)) {
        invalid(
          `Task ${task.id} must explicitly input ${key}@${version - 1} to publish ` +
            `${key}@${version}.`
        );
      }
    }
  }

  const rawLimits = input.limits === undefined ? {} : input.limits;
  if (!isPlainObject(rawLimits)) invalid('plan.limits must be an object.');
  assertAllowedKeys(rawLimits, LIMIT_KEYS, 'plan.limits');
  const limits = { ...DEFAULT_LIMITS };
  for (const key of Object.keys(rawLimits)) {
    const value = rawLimits[key];
    if (!Number.isInteger(value)) invalid(`plan.limits.${key} must be an integer.`);
    if (key === 'maxStages') {
      if (value < 1 || value > L.maxStages || value < stages.length) {
        invalid(`plan.limits.maxStages is invalid.`);
      }
    } else if (key === 'maxTasks') {
      if (value < 1 || value > L.maxTasks || value < taskCount) {
        invalid('plan.limits.maxTasks is invalid.');
      }
    } else if (key === 'maxSeeds') {
      if (value < 0 || value > L.maxSeeds || value < seeds.length) {
        invalid('plan.limits.maxSeeds is invalid.');
      }
    } else if (key === 'maxBytes') {
      if (value < 1 || value > L.maxPlanBytes || value < planBytes) {
        invalid('plan.limits.maxBytes is invalid.');
      }
    } else if (key === 'maxParallel') {
      if (value < 1 || value > L.maxParallel) invalid('plan.limits.maxParallel is invalid.');
    } else if (key === 'maxAttempts') {
      if (value < 1 || value > L.maxAttempts) invalid('plan.limits.maxAttempts is invalid.');
    }
    limits[key] = value;
  }

  const canonical = {
    workflowId,
    title,
    seeds: seeds.map((seed) => ({
      key: seed.key,
      version: seed.version,
      value: seed.value,
    })),
    stages: stages.map((stage) => ({
      id: stage.id,
      label: stage.label,
      tasks: stage.tasks.map((task) => ({
        id: task.id,
        title: task.title,
        instruction: task.instruction,
        required: task.required,
        inputs: task.inputs.map((input) => ({ key: input.key, version: input.version })),
        output: { key: task.output.key, version: task.output.version },
        criteria: task.criteria.map((criterion) => ({
          id: criterion.id,
          description: criterion.description,
        })),
        ...(task.workerProfileId === undefined
          ? {}
          : { workerProfileId: task.workerProfileId }),
        ...(task.reviewerProfileId === undefined
          ? {}
          : { reviewerProfileId: task.reviewerProfileId }),
      })),
    })),
    limits: {
      maxStages: limits.maxStages,
      maxTasks: limits.maxTasks,
      maxSeeds: limits.maxSeeds,
      maxBytes: limits.maxBytes,
      maxParallel: limits.maxParallel,
      maxAttempts: limits.maxAttempts,
    },
  };

  return {
    ...canonical,
    fingerprint: hash(JSON.stringify(canonical), 64),
    bytes: planBytes,
    seedRefs,
    providers,
  };
}

/**
 * Public projection of a validated plan. The internal lookup maps never leave
 * the service. The stable fingerprint is non-enumerable so the normalized plan
 * keeps exactly the plan-shaped JSON callers and bots already understand.
 */
function presentPlan(plan) {
  const view = {
    workflowId: plan.workflowId,
    title: plan.title,
    seeds: plan.seeds.map((seed) => ({
      key: seed.key,
      version: seed.version,
      value: cloneJson(seed.value),
    })),
    stages: plan.stages.map((stage) => ({
      id: stage.id,
      label: stage.label,
      tasks: stage.tasks.map((task) => ({
        id: task.id,
        title: task.title,
        instruction: task.instruction,
        required: task.required,
        inputs: task.inputs.map(({ key, version }) => ({ key, version })),
        output: { key: task.output.key, version: task.output.version },
        criteria: task.criteria.map(({ id, description }) => ({ id, description })),
        ...(task.workerProfileId === undefined
          ? {}
          : { workerProfileId: task.workerProfileId }),
        ...(task.reviewerProfileId === undefined
          ? {}
          : { reviewerProfileId: task.reviewerProfileId }),
      })),
    })),
    limits: { ...plan.limits },
  };
  Object.defineProperty(view, 'fingerprint', {
    value: plan.fingerprint,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return view;
}

/**
 * The Profile a node call is dispatched to. Omitted optional task fields mean
 * the owner Profile; the ledger itself never rewrites storage identity.
 */
function targetProfileId(ctx, task, role) {
  const explicit = role === 'worker' ? task.workerProfileId : task.reviewerProfileId;
  return explicit === undefined ? ctx.profileId : explicit;
}

function profileNotAuthorized(profileId) {
  return new StagedWorkflowError(
    'WORKFLOW_FORBIDDEN',
    `Profile ${JSON.stringify(profileId)} is not authorized for this workflow.`,
    403
  );
}

/**
 * Normalize a trusted callback's denial into the ledger's error contract while
 * preserving its message and HTTP-ish status for the caller's response layer.
 */
function authorizationDenial(error, profileId) {
  if (error instanceof StagedWorkflowError) return error;
  const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599
    ? error.status
    : 403;
  const message = error && typeof error === 'object' &&
    typeof error.message === 'string' && error.message
    ? error.message
    : `Profile ${JSON.stringify(profileId)} is not authorized for this workflow.`;
  const denial = new StagedWorkflowError('WORKFLOW_FORBIDDEN', message, status);
  if (error && typeof error === 'object') denial.cause = error;
  return denial;
}

/**
 * Revalidate one target Profile. `authorizeProfile(scope, profileId)` is the
 * only grant check; it must be synchronous, throw on denial and may return
 * undefined for the owner Profile. Without it, only the owner is allowed.
 */
function authorizeTarget(authorizeProfile, ctx, scope, profileId) {
  if (typeof authorizeProfile !== 'function') {
    if (profileId !== ctx.profileId) throw profileNotAuthorized(profileId);
    return null;
  }
  let trusted;
  try {
    trusted = authorizeProfile(scope, profileId);
  } catch (error) {
    // A trusted callback's denial keeps its message and status but uses the
    // ledger's stable code so every caller sees the same error shape.
    throw authorizationDenial(error, profileId);
  }
  if (trusted && typeof trusted.then === 'function') {
    // preflight() is synchronous by contract; an async grant check is a denial.
    throw profileNotAuthorized(profileId);
  }
  if (trusted === undefined || trusted === null || trusted === false) {
    if (profileId !== ctx.profileId) throw profileNotAuthorized(profileId);
    return null;
  }
  if (isPlainObject(trusted) && typeof trusted.id === 'string' && trusted.id !== profileId) {
    throw profileNotAuthorized(profileId);
  }
  return trusted;
}

function authorizeTaskTargets(authorizeProfile, ctx, scope, task, roles) {
  const targets = new Set();
  for (const role of roles) targets.add(targetProfileId(ctx, task, role));
  for (const profileId of targets) {
    authorizeTarget(authorizeProfile, ctx, scope, profileId);
  }
}

function authorizePlan(authorizeProfile, ctx, scope, plan) {
  for (const stage of plan.stages) {
    for (const task of stage.tasks) {
      authorizeTaskTargets(authorizeProfile, ctx, scope, task, ['worker', 'reviewer']);
    }
  }
}

// ---------------------------------------------------------------------------
// Node result validation
// ---------------------------------------------------------------------------

function nodeText(raw, label) {
  if (!isPlainObject(raw)) fail('WORKER_RESULT', `${label} returned no result.`);
  if (typeof raw.text !== 'string') fail('WORKER_RESULT', `${label} returned no text.`);
  const bytes = Buffer.byteLength(raw.text);
  if (bytes > L.maxNodeTextBytes) {
    fail('WORKER_RESULT', `${label} response is too large.`);
  }
  const trimmed = raw.text.trim();
  if (!trimmed) fail('WORKER_RESULT', `${label} returned an empty response.`);
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    fail('WORKER_RESULT', `${label} response is not valid JSON.`);
  }
  if (!isPlainObject(parsed)) fail('WORKER_RESULT', `${label} response must be a JSON object.`);
  return parsed;
}

function scanForSecrets(value, containsSecret) {
  const seen = new Set();
  function visit(node) {
    if (typeof node === 'string') {
      try {
        if (containsSecret(node)) return false;
      } catch {
        return false; // fail closed
      }
      return true;
    }
    if (node && typeof node === 'object') {
      if (seen.has(node)) return true;
      seen.add(node);
      for (const [key, child] of Object.entries(node)) {
        if (!visit(key) || !visit(child)) return false;
      }
    }
    return true;
  }
  return visit(value);
}

function validateWorkerOutput(raw, containsSecret) {
  const parsed = nodeText(raw, 'Worker');
  const keys = Object.keys(parsed);
  if (keys.length !== WORKER_KEYS.length ||
      !WORKER_KEYS.every((key) => hasOwn(parsed, key))) {
    fail('WORKER_RESULT', 'Worker response must contain exactly status, summary and value.');
  }
  if (parsed.status !== 'SUCCESS') {
    fail('WORKER_RESULT', 'Worker response status must be SUCCESS.');
  }
  if (typeof parsed.summary !== 'string' || !parsed.summary.trim()) {
    fail('WORKER_RESULT', 'Worker summary must be a non-empty string.');
  }
  if (parsed.summary.length > L.maxSummaryLength) {
    fail('WORKER_RESULT', 'Worker summary is too long.');
  }
  if (!hasOwn(parsed, 'value')) fail('WORKER_RESULT', 'Worker value is missing.');
  const valueBytes = serializedBytes(parsed.value);
  if (valueBytes === null) fail('WORKER_RESULT', 'Worker value must be JSON.');
  if (valueBytes > L.maxValueBytes) fail('WORKER_RESULT', 'Worker value is too large.');
  if (!scanForSecrets(parsed, containsSecret)) {
    fail('WORKER_RESULT', 'Worker response contains credential-like content.');
  }
  return { summary: parsed.summary, value: cloneJson(parsed.value) };
}

function genuineEvidence(evidence, criterion) {
  const trimmed = evidence.trim();
  if (trimmed.length < 4) return false;
  if (!/[\p{L}\p{N}]/u.test(trimmed)) return false;
  const lower = trimmed.toLowerCase();
  if (VACUOUS_EVIDENCE.has(lower)) return false;
  if (lower === criterion.id.toLowerCase()) return false;
  if (lower === criterion.description.trim().toLowerCase()) return false;
  return true;
}

function validateReviewOutput(raw, criteria, containsSecret) {
  const parsed = nodeText(raw, 'Reviewer');
  const keys = Object.keys(parsed);
  if (keys.length !== REVIEW_KEYS.length ||
      !REVIEW_KEYS.every((key) => hasOwn(parsed, key))) {
    fail('REVIEW_RESULT', 'Reviewer response must contain exactly verdict, checks and summary.');
  }
  if (parsed.verdict !== 'PASS') {
    fail('REVIEW_RESULT', 'Review verdict must be PASS.');
  }
  if (typeof parsed.summary !== 'string' || !parsed.summary.trim()) {
    fail('REVIEW_RESULT', 'Review summary must be a non-empty string.');
  }
  if (parsed.summary.length > L.maxSummaryLength) {
    fail('REVIEW_RESULT', 'Review summary is too long.');
  }
  if (!Array.isArray(parsed.checks)) {
    fail('REVIEW_RESULT', 'Review checks must be an array.');
  }
  if (parsed.checks.length !== criteria.length) {
    fail('REVIEW_RESULT', 'Review must contain one check per criterion.');
  }
  const byId = new Map();
  for (const rawCheck of parsed.checks) {
    assertAllowedKeys(rawCheck, CHECK_KEYS, 'review check');
    if (!hasOwn(rawCheck, 'id') || !hasOwn(rawCheck, 'status') ||
        !hasOwn(rawCheck, 'evidence')) {
      fail('REVIEW_RESULT', 'Each check requires id, status and evidence.');
    }
    if (byId.has(rawCheck.id)) {
      fail('REVIEW_RESULT', `Review repeats criterion ${JSON.stringify(rawCheck.id)}.`);
    }
    byId.set(rawCheck.id, rawCheck);
  }
  for (const criterion of criteria) {
    const check = byId.get(criterion.id);
    if (!check) fail('REVIEW_RESULT', `Review is missing criterion ${criterion.id}.`);
    if (check.status !== 'PASS') {
      fail('REVIEW_RESULT', `Criterion ${criterion.id} did not pass.`);
    }
    if (typeof check.evidence !== 'string') {
      fail('REVIEW_RESULT', `Criterion ${criterion.id} has no evidence.`);
    }
    if (check.evidence.length > L.maxEvidenceLength) {
      fail('REVIEW_RESULT', `Criterion ${criterion.id} evidence is too long.`);
    }
    if (!genuineEvidence(check.evidence, criterion)) {
      fail('REVIEW_RESULT', `Criterion ${criterion.id} lacks genuine evidence.`);
    }
  }
  for (const key of byId.keys()) {
    if (!criteria.some((criterion) => criterion.id === key)) {
      fail('REVIEW_RESULT', `Review contains unexpected criterion ${JSON.stringify(key)}.`);
    }
  }
  if (!scanForSecrets(parsed, containsSecret)) {
    fail('REVIEW_RESULT', 'Review contains credential-like content.');
  }
  return {
    summary: parsed.summary,
    checks: criteria.map((criterion) => {
      const check = byId.get(criterion.id);
      return { id: criterion.id, status: 'PASS', evidence: check.evidence.trim() };
    }),
  };
}

function redactIfSecret(text, containsSecret) {
  if (typeof text !== 'string') return '';
  let secret = false;
  try {
    secret = Boolean(containsSecret(text));
  } catch {
    secret = true;
  }
  return secret ? '[redacted]' : text.slice(0, 1200);
}

function boundedReviewFeedback(raw, error, containsSecret) {
  const reason = String(error?.message || 'review did not pass').slice(0, 300);
  const feedback = { reason };
  if (raw && typeof raw.text === 'string' && raw.text) {
    const redacted = redactIfSecret(raw.text, containsSecret);
    if (redacted) feedback.reviewerFeedback = redacted;
  }
  const bytes = serializedBytes(feedback);
  if (bytes !== null && bytes <= L.maxFeedbackBytes) return feedback;
  return { reason: reason.slice(0, 200) };
}

// ---------------------------------------------------------------------------
// Prompt construction
// ---------------------------------------------------------------------------

function responseFormat(kind) {
  if (kind === 'worker') {
    return {
      type: 'json',
      required: {
        status: 'SUCCESS',
        summary: 'short factual recap',
        value: 'the requested structured result',
      },
      unexpectedFields: 'rejected',
    };
  }
  return {
    type: 'json',
    required: {
      verdict: 'PASS',
      checks: 'one PASS check per criterion with concrete evidence',
      summary: 'short factual recap',
    },
    unexpectedFields: 'rejected',
  };
}

function taskSpec(task) {
  return {
    id: task.id,
    title: task.title,
    instruction: task.instruction,
    required: task.required,
    inputs: task.inputs.map(({ key, version }) => ({ key, version })),
    output: { key: task.output.key, version: task.output.version },
    criteria: task.criteria.map(({ id, description }) => ({ id, description })),
  };
}

function buildWorkerPrompt(task, inputs, feedback) {
  const payload = {
    task: taskSpec(task),
    inputs: inputs.map(({ key, version, value }) => ({
      key,
      version,
      value: cloneJson(value),
    })),
    responseFormat: responseFormat('worker'),
  };
  if (feedback) payload.feedback = feedback;
  return JSON.stringify(payload);
}

function buildReviewerPrompt({ task, inputs, draft, attempt, workflowId, stageId }) {
  return JSON.stringify({
    task: {
      id: task.id,
      title: task.title,
      instruction: task.instruction,
      output: { key: task.output.key, version: task.output.version },
      criteria: task.criteria.map(({ id, description }) => ({ id, description })),
    },
    inputs: inputs.map(({ key, version, value }) => ({
      key,
      version,
      value: cloneJson(value),
    })),
    draft: {
      summary: draft.summary,
      value: cloneJson(draft.value),
    },
    attempt: {
      workflowId,
      stageId,
      taskId: task.id,
      number: attempt.number,
      workerExecutionId: attempt.workerExecutionId,
    },
    responseFormat: responseFormat('reviewer'),
  });
}

// ---------------------------------------------------------------------------
// Durable state
// ---------------------------------------------------------------------------

function isStoredState(state) {
  if (!isPlainObject(state) || state.schema !== 1) return false;
  if (typeof state.workflowId !== 'string' || typeof state.title !== 'string') return false;
  if (typeof state.planFingerprint !== 'string' || typeof state.runToken !== 'string') {
    return false;
  }
  if (!isPlainObject(state.owner)) return false;
  if (typeof state.owner.profileId !== 'string' ||
      typeof state.owner.sessionId !== 'string' ||
      typeof state.owner.cwd !== 'string') {
    return false;
  }
  if (!WORKFLOW_STATUSES.has(state.status)) return false;
  if (!Array.isArray(state.stages) || !Array.isArray(state.artifacts)) return false;
  if (typeof state.updatedAt !== 'string') return false;
  for (const stage of state.stages) {
    if (!isPlainObject(stage) || typeof stage.id !== 'string' ||
        typeof stage.label !== 'string' || !STAGE_STATUSES.has(stage.status) ||
        !Array.isArray(stage.tasks)) return false;
    for (const task of stage.tasks) {
      if (!isPlainObject(task) || typeof task.id !== 'string' ||
          typeof task.title !== 'string' || typeof task.required !== 'boolean' ||
          !TASK_STATUSES.has(task.status) || !Number.isInteger(task.attempts) ||
          !Array.isArray(task.inputs) || !isPlainObject(task.output)) return false;
      // Older records legitimately have neither field; when present they must
      // still be identifiers.
      if (hasOwn(task, 'workerProfileId') && typeof task.workerProfileId !== 'string') {
        return false;
      }
      if (hasOwn(task, 'reviewerProfileId') && typeof task.reviewerProfileId !== 'string') {
        return false;
      }
    }
  }
  for (const artifact of state.artifacts) {
    if (!isPlainObject(artifact) || typeof artifact.key !== 'string' ||
        !Number.isInteger(artifact.version) || !hasOwn(artifact, 'value')) return false;
  }
  return true;
}

function readStateFile(file) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
  if (!stat.isFile() || stat.size > L.maxRecordBytes) {
    fail('WORKFLOW_STORAGE', 'Persisted workflow record is unreadable or too large.', 500);
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    fail('WORKFLOW_STORAGE', 'Persisted workflow record is not valid JSON.', 500);
  }
  if (!isStoredState(parsed)) {
    fail('WORKFLOW_STORAGE', 'Persisted workflow record is malformed.', 500);
  }
  return parsed;
}

function readOwnedState(ctx, paths) {
  const state = readStateFile(paths.file);
  if (!state) return null;
  if (!sameOwner(state.owner, ctx)) {
    fail('WORKFLOW_OWNER', 'Persisted workflow does not belong to this scope.', 403);
  }
  return state;
}

function existingScopeDir(ctx, paths) {
  let real;
  try {
    real = fs.realpathSync(paths.scopeDir);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
  let root;
  try {
    root = fs.realpathSync(ctx.stateDir);
  } catch {
    fail('WORKFLOW_STORAGE', 'Workflow state directory is unavailable.', 500);
  }
  if (!inside(root, real)) {
    fail('WORKFLOW_STORAGE', 'Workflow state path escapes the Profile state directory.', 500);
  }
  return real;
}

function ensureScopeDir(ctx, paths) {
  fs.mkdirSync(paths.scopeDir, { recursive: true, mode: 0o700 });
  const real = existingScopeDir(ctx, paths);
  if (!real) fail('WORKFLOW_STORAGE', 'Workflow state directory is unavailable.', 500);
  return real;
}

function writeAtomic(file, text) {
  const dir = path.dirname(file);
  const tmp = path.join(
    dir,
    `.${path.basename(file)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
  );
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, file);
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw error;
  }
}

function countStoredRecords(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
  return entries.filter((entry) => entry.isFile() && entry.name.endsWith('.json')).length;
}

function persistState(ctx, paths, state) {
  const current = readStateFile(paths.file);
  if (!current ||
      current.workflowId !== state.workflowId ||
      !sameOwner(current.owner, ctx) ||
      current.runToken !== state.runToken) {
    fail('WORKFLOW_STALE', 'Workflow run was interrupted or replaced.', 409);
  }
  state.updatedAt = nowIso();
  const text = JSON.stringify(state);
  const bytes = Buffer.byteLength(text);
  if (bytes > L.maxRecordBytes) {
    fail('WORKFLOW_STORAGE', 'Workflow record is too large.', 500);
  }
  writeAtomic(paths.file, text);
}

function initialState(ctx, plan) {
  const timestamp = nowIso();
  return {
    schema: 1,
    workflowId: plan.workflowId,
    title: plan.title,
    planFingerprint: plan.fingerprint,
    owner: {
      profileId: ctx.profileId,
      sessionId: ctx.sessionId,
      cwd: ctx.cwd,
    },
    runToken: newToken('run'),
    createdAt: timestamp,
    updatedAt: timestamp,
    status: 'RUNNING',
    stages: plan.stages.map((stage) => ({
      id: stage.id,
      label: stage.label,
      status: 'PENDING',
      tasks: stage.tasks.map((task) => ({
        id: task.id,
        title: task.title,
        required: task.required,
        status: 'PENDING',
        attempts: 0,
        inputs: task.inputs.map(({ key, version }) => ({ key, version })),
        output: { key: task.output.key, version: task.output.version },
        ...(task.workerProfileId === undefined
          ? {}
          : { workerProfileId: task.workerProfileId }),
        ...(task.reviewerProfileId === undefined
          ? {}
          : { reviewerProfileId: task.reviewerProfileId }),
      })),
    })),
    artifacts: [],
  };
}

function publicMetadata(state) {
  return {
    id: state.workflowId,
    title: state.title,
    status: state.status,
    stages: state.stages.map((stage) => ({
      id: stage.id,
      label: stage.label,
      status: stage.status,
      tasks: stage.tasks.map((task) => ({
        id: task.id,
        title: task.title,
        required: task.required,
        status: task.status,
        attempts: task.attempts,
        inputs: task.inputs.map(({ key, version }) => ({ key, version })),
        output: { key: task.output.key, version: task.output.version },
        ...(typeof task.note === 'string' && task.note ? { note: task.note } : {}),
        ...(typeof task.workerProfileId === 'string'
          ? { workerProfileId: task.workerProfileId }
          : {}),
        ...(typeof task.reviewerProfileId === 'string'
          ? { reviewerProfileId: task.reviewerProfileId }
          : {}),
      })),
    })),
    artifacts: state.artifacts.map(({ key, version }) => ({ key, version })),
    updatedAt: state.updatedAt,
  };
}

function buildResult(state) {
  return {
    workflow: publicMetadata(state),
    artifacts: state.artifacts.map(({ key, version, value }) => ({
      key,
      version,
      value: cloneJson(value),
    })),
  };
}

function interruptOrphan(file, state) {
  const previousToken = state.runToken;
  const interrupted = {
    ...state,
    status: 'INTERRUPTED',
    runToken: newToken('interrupted'),
    stages: state.stages.map((stage) => {
      if (stage.status !== 'RUNNING') return stage;
      return {
        ...stage,
        status: 'INTERRUPTED',
        tasks: stage.tasks.map((task) => {
          if (task.status === 'RUNNING' || task.status === 'REVIEWING') {
            return { ...task, status: 'CANCELLED', note: 'interrupted' };
          }
          return task;
        }),
      };
    }),
    updatedAt: nowIso(),
  };
  try {
    const current = readStateFile(file);
    if (current && current.runToken === previousToken) {
      writeAtomic(file, JSON.stringify(interrupted));
      return interrupted;
    }
    if (current) return current;
  } catch {
    // Return the interrupted view even if the repair write cannot be made.
  }
  return interrupted;
}

function latestPersistedResult(ctx, paths) {
  const latest = readStateFile(paths.file);
  if (!latest || !sameOwner(latest.owner, ctx)) {
    fail('WORKFLOW_STALE', 'Workflow run was interrupted or replaced.', 409);
  }
  return buildResult(latest);
}

function applyCancellation(state) {
  state.status = 'CANCELLED';
  for (const stage of state.stages) {
    if (stage.status === 'RUNNING') {
      stage.status = 'CANCELLED';
      for (const task of stage.tasks) {
        if (['PENDING', 'RUNNING', 'REVIEWING'].includes(task.status)) {
          task.status = 'CANCELLED';
          if (!task.note) task.note = 'cancelled';
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

function taskInputs(plan, task, state) {
  return task.inputs.map((input) => {
    const seed = plan.seedRefs.get(refKey(input.key, input.version));
    if (seed) {
      return { key: input.key, version: input.version, value: cloneJson(seed.value) };
    }
    const artifact = state.artifacts.find(
      (entry) => entry.key === input.key && entry.version === input.version
    );
    if (!artifact) {
      fail('WORKFLOW_INTERNAL', `Missing verified artifact ${input.key}@${input.version}.`, 500);
    }
    return { key: input.key, version: input.version, value: cloneJson(artifact.value) };
  });
}

function workerNote(error) {
  if (!error) return 'worker submission rejected';
  if (error.code === 'WORKER_RESULT') return 'worker submission rejected';
  return 'worker failed';
}

async function runPool(factories, limit, stopped) {
  const queue = factories.slice();
  const workers = [];
  const count = Math.max(1, Math.min(limit, queue.length));
  for (let index = 0; index < count; index += 1) {
    workers.push((async () => {
      while (!stopped()) {
        const factory = queue.shift();
        if (!factory) return;
        await factory();
      }
    })());
  }
  await Promise.all(workers);
}

function executeWorkflow(service, ctx, paths, plan, state, signal) {
  let cancelled = false;
  let stale = false;
  let executionCounter = 0;

  function stopped() {
    return cancelled || stale || Boolean(signal && signal.aborted);
  }

  function executionId(role, attempt) {
    executionCounter += 1;
    return (
      `sw-${role}-${executionCounter}-${attempt}-` +
      `${Date.now().toString(36)}-${randomBytes(6).toString('hex')}`
    );
  }

  async function commit() {
    if (stale) return false;
    try {
      persistState(ctx, paths, state);
      return true;
    } catch (error) {
      if (error.code === 'WORKFLOW_STALE') {
        stale = true;
        return false;
      }
      throw error;
    }
  }

  /**
   * Grants are rechecked before every node dispatch and again before an
   * artifact is published. A revoked identity can therefore never publish an
   * artifact, even when its reviewer returned PASS.
   */
  function revalidateTaskProfiles(task) {
    try {
      authorizeTaskTargets(
        service.authorizeProfile,
        ctx,
        ctx.rawScope,
        task,
        ['worker', 'reviewer']
      );
      return true;
    } catch {
      return false;
    }
  }

  async function failTaskForAuthorization(taskState) {
    taskState.status = 'FAILED';
    taskState.note = 'profile authorization revoked';
    await commit();
  }

  async function executeTask(stage, task, taskState) {
    if (stopped()) return;

    taskState.status = 'RUNNING';
    taskState.attempts = 0;
    delete taskState.note;
    if (!(await commit())) return;

    let feedback = null;
    for (let attempt = 1; attempt <= plan.limits.maxAttempts; attempt += 1) {
      if (stopped()) return;
      taskState.status = 'RUNNING';
      taskState.attempts = attempt;
      delete taskState.note;
      if (!(await commit())) return;

      if (!revalidateTaskProfiles(task)) {
        await failTaskForAuthorization(taskState);
        return;
      }

      const inputs = taskInputs(plan, task, state);
      const workerExecutionId = executionId('worker', attempt);
      const workerPrompt = buildWorkerPrompt(task, inputs, feedback);
      if (Buffer.byteLength(workerPrompt) > L.maxPromptBytes) {
        taskState.status = 'FAILED';
        taskState.note = 'task inputs are too large';
        await commit();
        return;
      }

      let rawWorker;
      try {
        rawWorker = await service.runNode({
          scope: ctx.rawScope,
          role: 'worker',
          executionId: workerExecutionId,
          targetProfileId: targetProfileId(ctx, task, 'worker'),
          prompt: workerPrompt,
          signal,
        });
      } catch (error) {
        rawWorker = { error };
      }

      if (stopped()) return;
      if (isPlainObject(rawWorker) && rawWorker.cancelled === true) {
        cancelled = true;
        return;
      }
      if (!isPlainObject(rawWorker) || rawWorker.error) {
        taskState.status = 'FAILED';
        taskState.note = 'worker failed';
        await commit();
        return;
      }

      let draft;
      try {
        draft = validateWorkerOutput(rawWorker, service.containsSecret);
      } catch (error) {
        taskState.status = 'FAILED';
        taskState.note = workerNote(error);
        await commit();
        return;
      }

      taskState.status = 'REVIEWING';
      if (!(await commit())) return;

      if (!revalidateTaskProfiles(task)) {
        await failTaskForAuthorization(taskState);
        return;
      }

      const reviewerExecutionId = executionId('reviewer', attempt);
      const prompt = buildReviewerPrompt({
        task,
        inputs,
        draft,
        attempt: { number: attempt, workerExecutionId },
        workflowId: plan.workflowId,
        stageId: stage.id,
      });
      if (Buffer.byteLength(prompt) > L.maxPromptBytes) {
        taskState.status = 'FAILED';
        taskState.note = 'review inputs are too large';
        await commit();
        return;
      }

      let rawReviewer;
      try {
        rawReviewer = await service.runNode({
          scope: ctx.rawScope,
          role: 'reviewer',
          executionId: reviewerExecutionId,
          targetProfileId: targetProfileId(ctx, task, 'reviewer'),
          prompt,
          signal,
        });
      } catch (error) {
        rawReviewer = { error };
      }

      if (stopped()) return;
      if (isPlainObject(rawReviewer) && rawReviewer.cancelled === true) {
        cancelled = true;
        return;
      }
      if (!isPlainObject(rawReviewer) || rawReviewer.error) {
        // A failed engine call is never a verdict, even if it carries text.
        rawReviewer = { error: true };
      }

      let review;
      try {
        review = validateReviewOutput(rawReviewer, task.criteria, service.containsSecret);
      } catch (error) {
        if (attempt >= plan.limits.maxAttempts) {
          taskState.status = 'FAILED';
          taskState.note = 'review did not pass';
          await commit();
          return;
        }
        feedback = boundedReviewFeedback(rawReviewer, error, service.containsSecret);
        continue;
      }

      if (stopped()) return;

      // Last grant check before the verified artifact becomes durable.
      if (!revalidateTaskProfiles(task)) {
        await failTaskForAuthorization(taskState);
        return;
      }

      const duplicate = state.artifacts.some(
        (entry) => entry.key === task.output.key && entry.version === task.output.version
      );
      if (duplicate) {
        fail('WORKFLOW_INTERNAL', 'Artifact was already committed.', 500);
      }
      state.artifacts.push({
        key: task.output.key,
        version: task.output.version,
        value: cloneJson(draft.value),
        evidence: {
          checks: review.checks,
          summary: review.summary,
          workerExecutionId,
          reviewerExecutionId,
          attempt,
          verifiedAt: nowIso(),
        },
      });
      taskState.status = 'VERIFIED';
      delete taskState.note;
      await commit();
      return;
    }
  }

  async function run() {
    for (const [stageIndex, stage] of plan.stages.entries()) {
      if (stopped()) break;
      const stageState = state.stages[stageIndex];
      stageState.status = 'RUNNING';
      if (!(await commit())) break;

      const factories = stage.tasks.map((task, taskIndex) => async () => {
        await executeTask(stage, task, stageState.tasks[taskIndex]);
      });
      await runPool(factories, plan.limits.maxParallel, stopped);

      if (stale) break;
      if (cancelled || (signal && signal.aborted)) {
        cancelled = true;
        break;
      }

      const requiredVerified = stage.tasks.every(
        (task, index) => !task.required || stageState.tasks[index].status === 'VERIFIED'
      );
      if (!requiredVerified) {
        stageState.status = 'BLOCKED';
        state.status = 'BLOCKED';
        await commit();
        break;
      }
      stageState.status = 'VERIFIED';
      if (!(await commit())) break;
    }

    if (stale) return latestPersistedResult(ctx, paths);
    if (cancelled || (signal && signal.aborted)) {
      applyCancellation(state);
      await commit();
      if (stale) return latestPersistedResult(ctx, paths);
      return buildResult(state);
    }
    if (state.status === 'BLOCKED') return buildResult(state);

    const allVerified = state.stages.every((stage) => stage.status === 'VERIFIED');
    if (!allVerified) {
      state.status = 'BLOCKED';
      await commit();
      if (stale) return latestPersistedResult(ctx, paths);
      return buildResult(state);
    }

    // Re-check cancellation immediately before the final COMPLETED write.
    if (signal && signal.aborted) {
      applyCancellation(state);
      await commit();
      if (stale) return latestPersistedResult(ctx, paths);
      return buildResult(state);
    }
    state.status = 'COMPLETED';
    await commit();
    if (stale) return latestPersistedResult(ctx, paths);
    return buildResult(state);
  }

  return run();
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/**
 * Create the staged-workflow service.
 *
 * @param {object} options
 * @param {(request: {scope: object, role: 'worker'|'reviewer', executionId: string,
 *   targetProfileId: string, prompt: string, signal?: AbortSignal}) =>
 *   Promise<{text?: string, error?: any, cancelled?: boolean}>} options.runNode
 * @param {(text: string) => boolean} [options.containsSecret]
 * @param {(scope: object, profileId: string) => (object|undefined)} [options.authorizeProfile]
 *   Synchronous grant check. Throws on denial. May return undefined for the
 *   owner Profile; returning undefined for another Profile is a denial. When
 *   absent, only the owner Profile is authorized.
 */
export function createStagedWorkflowService({
  runNode,
  containsSecret,
  authorizeProfile,
} = {}) {
  if (typeof runNode !== 'function') {
    throw new TypeError('createStagedWorkflowService requires a runNode function.');
  }
  if (containsSecret !== undefined && typeof containsSecret !== 'function') {
    throw new TypeError('containsSecret must be a function when provided.');
  }
  if (authorizeProfile !== undefined && typeof authorizeProfile !== 'function') {
    throw new TypeError('authorizeProfile must be a function when provided.');
  }
  const service = {
    runNode,
    containsSecret: containsSecret || (() => false),
    authorizeProfile: authorizeProfile || null,
  };
  const active = new Map();

  /**
   * Synchronous validation shared by prepare() and run(): trusted scope,
   * complete plan schema, credential scan and current Profile authorization.
   * It performs no writes and never calls runNode.
   */
  function preflight(scope, plan) {
    const ctx = resolveScope(scope);
    const normalized = validateStagedWorkflowPlan(plan);
    if (!scanForSecrets(normalized, service.containsSecret)) {
      invalid('Plan contains credential-like content.');
    }
    authorizePlan(service.authorizeProfile, ctx, scope, normalized);
    return { ctx, normalized };
  }

  /**
   * Validate exactly like run() and return the normalized plan (defaults
   * applied, optional Profile ids preserved only when provided). No storage is
   * created and no model work starts. The stable fingerprint is available as a
   * non-enumerable `fingerprint` property for server-side binding.
   */
  function prepare(scope, plan) {
    return presentPlan(preflight(scope, plan).normalized);
  }

  async function run(scope, plan, signal) {
    // Full revalidation happens on every run even after a successful prepare:
    // grants may have changed and callers can submit a different plan.
    const { ctx, normalized } = preflight(scope, plan);
    const paths = scopePaths(ctx, normalized.workflowId);

    const inFlight = active.get(paths.file);
    if (inFlight) {
      if (inFlight.fingerprint !== normalized.fingerprint) {
        fail(
          'WORKFLOW_CONFLICT',
          `Workflow ${JSON.stringify(normalized.workflowId)} already exists with a different plan.`,
          409
        );
      }
      fail(
        'WORKFLOW_BUSY',
        `Workflow ${JSON.stringify(normalized.workflowId)} is already running.`,
        409
      );
    }

    const existing = readOwnedState(ctx, paths);
    if (existing) {
      if (existing.planFingerprint !== normalized.fingerprint) {
        fail(
          'WORKFLOW_CONFLICT',
          `Workflow ${JSON.stringify(normalized.workflowId)} already exists with a different plan.`,
          409
        );
      }
      if (existing.status === 'RUNNING') {
        return buildResult(interruptOrphan(paths.file, existing));
      }
      return buildResult(existing);
    }

    const dir = ensureScopeDir(ctx, paths);
    if (countStoredRecords(dir) >= L.maxWorkflowsPerScope) {
      fail(
        'WORKFLOW_LIMIT',
        `This scope already has ${L.maxWorkflowsPerScope} workflows; finish or remove one first.`,
        429
      );
    }

    const state = initialState(ctx, normalized);
    if (fs.existsSync(paths.file)) {
      fail(
        'WORKFLOW_BUSY',
        `Workflow ${JSON.stringify(normalized.workflowId)} was created concurrently.`,
        409
      );
    }
    writeAtomic(paths.file, JSON.stringify(state));
    active.set(paths.file, { fingerprint: normalized.fingerprint, state });
    try {
      return await executeWorkflow(service, ctx, paths, normalized, state, signal);
    } finally {
      active.delete(paths.file);
    }
  }

  function list(scope) {
    const ctx = resolveScope(scope);
    const paths = scopePaths(ctx, 'list');
    const dir = existingScopeDir(ctx, paths);
    if (!dir) return { workflows: [] };

    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return { workflows: [] };
      throw error;
    }

    const workflows = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const file = path.join(dir, entry.name);
      const live = active.get(file);
      if (live) {
        // A live run in this process is never an orphan.
        if (path.join(dir, hash(live.state.workflowId) + '.json') !== file) continue;
        workflows.push(publicMetadata(live.state));
        continue;
      }
      let state;
      try {
        state = readStateFile(file);
      } catch {
        continue; // corrupt or foreign record: never expose, never delete
      }
      if (!state || !sameOwner(state.owner, ctx)) continue;
      // Only the record whose canonical hashed path is this exact file is ours.
      if (path.join(dir, hash(state.workflowId) + '.json') !== file) continue;
      if (state.status === 'RUNNING') {
        state = interruptOrphan(file, state);
      }
      workflows.push(publicMetadata(state));
    }

    workflows.sort((a, b) => {
      const byTime = b.updatedAt.localeCompare(a.updatedAt);
      return byTime !== 0 ? byTime : a.id.localeCompare(b.id);
    });
    return { workflows: workflows.slice(0, L.maxListedWorkflows) };
  }

  return { prepare, run, list };
}
