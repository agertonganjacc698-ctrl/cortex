#!/usr/bin/env node
/**
 * Pure policy tests for the Cortex subagent v2 extension and durable store.
 * These tests never spawn a model or the engine.
 *
 * Run: node --test scripts/test-subagent-policy.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  READ_ONLY_TOOLS,
  buildResultReport,
  buildSpawnArgs,
  canonicalRole,
  continuationBindingContext,
  correctionPrompt,
  deliveryMetadata,
  deriveWorktreeTaskId,
  detectExplicitGitRoot,
  detectGitRepo,
  effectiveTools,
  extractJsonOutput,
  groupResults,
  isReadOnlyRole,
  loadWorktreeBindingModule,
  prepareWorktreeBinding,
  resolveBudget,
  resolveRolePolicy,
  roleArgs,
  schemaValidate,
  shouldAllowRole,
  shouldCorrectSchema,
  validateTaskOutput,
  worktreeBindingModuleCandidates,
  worktreePlan,
} from '../server/extensions/cortex-subagent.js';
import { createSubagentStore } from '../server/subagent-store.mjs';

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'count', 'items', 'tags'],
  properties: {
    title: { type: 'string', minLength: 2 },
    count: { type: 'integer', minimum: 1 },
    items: { type: 'array', minItems: 1, items: { type: 'string' } },
    tags: { type: 'array', items: { enum: ['a', 'b'] } },
  },
};

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

// Direct-test bootstrap: production only accepts the single absolute path
// configured by Core, so these tests inject the concrete packaged helper.
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE_BINDING_MODULE = path.resolve(
  TEST_DIR,
  '..',
  'server',
  'worktree-binding.mjs'
);

const GIT_AVAILABLE = (() => {
  try {
    const result = spawnSync('git', ['--version'], {
      encoding: 'utf8',
      timeout: 10000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return !result.error && result.status === 0;
  } catch {
    return false;
  }
})();

function runGit(cwd, args) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 30000,
    maxBuffer: 8 * 1024 * 1024,
  });
  assert.equal(
    result.error,
    undefined,
    `git ${args.join(' ')} failed to start: ${result.error?.message}`
  );
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result;
}

test('read-only roles pass --tools and --no-mcp; worker does not', () => {
  for (const role of ['scout', 'planner', 'reviewer']) {
    const spec = roleArgs(role);
    assert.deepEqual(spec.args.slice(0, 3), ['--tools', 'read,grep,find,ls', '--no-mcp']);
    assert.deepEqual(spec.args.slice(3), [
      '--exclude-tools',
      'bash,edit,write,powershell',
    ]);
    assert.deepEqual(spec.tools, [...READ_ONLY_TOOLS]);
    assert.equal(spec.noMcp, true);
    assert.equal(isReadOnlyRole(role), true);

    const spawn = buildSpawnArgs({
      role,
      provider: 'test-provider',
      model: 'test-model',
      thinking: 'low',
    });
    const toolsIndex = spawn.args.indexOf('--tools');
    assert.ok(toolsIndex >= 0, `${role} must pass --tools`);
    assert.equal(spawn.args[toolsIndex + 1], 'read,grep,find,ls');
    assert.ok(spawn.args.includes('--no-mcp'), `${role} must pass --no-mcp`);
    assert.ok(spawn.args.includes('--exclude-tools'));
    // The allowlist value must immediately follow the flag.
    assert.ok(toolsIndex < spawn.args.indexOf('--provider'));
  }

  const worker = roleArgs('worker');
  assert.deepEqual(worker.args, []);
  assert.equal(worker.tools, null);
  assert.equal(worker.noMcp, false);

  const workerSpawn = buildSpawnArgs({ role: 'worker' });
  assert.equal(workerSpawn.args.includes('--tools'), false);
  assert.equal(workerSpawn.args.includes('--no-mcp'), false);
  assert.equal(workerSpawn.args.includes('--no-session'), true);
});

test('parent tool intersection never grants write tools to read-only roles', () => {
  const parentTools = ['read', 'write', 'edit', 'bash', 'grep', 'find', 'ls'];
  assert.deepEqual(effectiveTools('scout', parentTools), ['read', 'grep', 'find', 'ls']);
  assert.deepEqual(effectiveTools('planner', ['write', 'bash']), []);
  const spec = roleArgs('scout', { parentTools: ['read', 'write'] });
  assert.ok(spec.args.includes('--no-mcp'));
  assert.equal(spec.args[spec.args.indexOf('--tools') + 1], 'read');

  // Workers inherit the parent's intersection, minus delegation/blocked tools.
  const worker = roleArgs('worker', {
    parentTools: ['read', 'write', 'subagent', 'clarify', 'memory'],
  });
  assert.deepEqual(worker.tools, ['read', 'write']);
  assert.equal(worker.args[0], '--tools');
  assert.equal(worker.args[1], 'read,write');

  // No tools inherited at all must disable tools instead of falling back to
  // engine defaults (which would grant more than the parent had).
  assert.deepEqual(effectiveTools('worker', ['subagent']), []);
  assert.deepEqual(roleArgs('worker', { parentTools: ['subagent'] }).args, [
    '--no-tools',
  ]);
});

test('orchestrator is allowed only below max depth and degrades to a leaf', () => {
  assert.equal(shouldAllowRole('orchestrator', { depth: 0, maxDepth: 2 }), true);
  assert.equal(shouldAllowRole('orchestrator', { depth: 1, maxDepth: 2 }), true);
  assert.equal(shouldAllowRole('orchestrator', { depth: 2, maxDepth: 2 }), false);
  assert.equal(shouldAllowRole('worker', { depth: 9, maxDepth: 2 }), true);

  const allowed = resolveRolePolicy({
    agent: 'orchestrator',
    depth: 0,
    maxDepth: 2,
    parentTools: ['read', 'write'],
  });
  assert.equal(allowed.role, 'orchestrator');
  assert.equal(allowed.degraded, false);
  assert.equal(allowed.readOnly, false);
  assert.deepEqual(allowed.tools, ['read', 'write']);

  const degraded = resolveRolePolicy({
    agent: 'orchestrator',
    depth: 2,
    maxDepth: 2,
    parentTools: ['read', 'write'],
  });
  assert.equal(degraded.role, 'worker');
  assert.equal(degraded.requestedRole, 'orchestrator');
  assert.equal(degraded.degraded, true);
  assert.match(degraded.reason, /depth 2/);
  // Degrading never adds tools.
  assert.deepEqual(degraded.tools, ['read', 'write']);

  // Read-only roles are not degraded by depth and never become writers.
  const scout = resolveRolePolicy({ agent: 'scout', depth: 5, maxDepth: 2 });
  assert.equal(scout.role, 'scout');
  assert.equal(scout.readOnly, true);
  assert.deepEqual(scout.tools, [...READ_ONLY_TOOLS]);

  assert.equal(canonicalRole(' Scout '), 'scout');
  assert.equal(canonicalRole(''), 'worker');
  assert.equal(resolveRolePolicy({ agent: 'exploit' }).readOnly, false);
});

test('schema validation accepts valid output and reports invalid paths', () => {
  const valid = schemaValidate(
    { title: 'ok', count: 2, items: ['one'], tags: ['a'] },
    SCHEMA
  );
  assert.equal(valid.valid, true);
  assert.deepEqual(valid.errors, []);

  const invalid = schemaValidate(
    { title: 'x', count: 0, items: [], extra: true },
    SCHEMA
  );
  assert.equal(invalid.valid, false);
  const messages = invalid.errors.map((error) => `${error.path}: ${error.message}`).join('\n');
  assert.match(messages, /\$: missing required property "tags"/);
  assert.match(messages, /title: .*shorter than 2/);
  assert.match(messages, /count: .*less than minimum 1/);
  assert.match(messages, /items: .*minimum is 1/);
  assert.match(messages, /\$: unexpected property "extra"/);

  const badEnum = schemaValidate(
    { title: 'ok', count: 1, items: ['x'], tags: ['c'] },
    SCHEMA
  );
  assert.equal(badEnum.valid, false);
  assert.match(badEnum.errors[0].path, /tags\[0\]/);
  assert.match(badEnum.errors[0].message, /enum/);

  // anyOf / oneOf / required coverage.
  const union = schemaValidate(5, { anyOf: [{ type: 'string' }, { type: 'integer' }] });
  assert.equal(union.valid, true);
  const one = schemaValidate(5, { oneOf: [{ type: 'integer' }, { type: 'number' }] });
  assert.equal(one.valid, false);
  assert.match(one.errors[0].message, /oneOf/);
});

test('strict JSON parsing allows a fenced block and retains raw text', () => {
  assert.equal(extractJsonOutput('{"a":1}').ok, true);
  const fenced = 'Result follows:\n```json\n{"a":1}\n```\nDone.';
  const parsed = extractJsonOutput(fenced);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.value, { a: 1 });
  assert.equal(parsed.mode, 'fenced');
  assert.equal(parsed.raw, fenced);

  // Prose-wrapped JSON without a fence is intentionally rejected.
  assert.equal(extractJsonOutput('result: {"a":1}').ok, false);
  assert.equal(extractJsonOutput('```json\n{bad}\n```').ok, false);
  assert.equal(extractJsonOutput('   ').ok, false);
});

test('validateTaskOutput flags invalid schema output and never discards raw', () => {
  const goodRaw = '```json\n{"title":"ok","count":1,"items":["x"],"tags":["a"]}\n```';
  const good = validateTaskOutput(goodRaw, SCHEMA);
  assert.equal(good.schema_valid, true);
  assert.equal(good.raw, goodRaw);
  assert.equal(good.mode, 'fenced');

  const badRaw = '{"title":"ok","count":"nope"}';
  const bad = validateTaskOutput(badRaw, SCHEMA);
  assert.equal(bad.schema_valid, false);
  assert.equal(bad.raw, badRaw);
  assert.ok(bad.schema_errors.length > 0);

  const brokenJson = 'not json at all';
  const broken = validateTaskOutput(brokenJson, SCHEMA);
  assert.equal(broken.schema_valid, false);
  assert.equal(broken.raw, brokenJson);
  assert.match(broken.schema_errors[0].message, /strict JSON parse failed/);

  const noSchema = validateTaskOutput('plain text', undefined);
  assert.equal(noSchema.schema_valid, null);
  assert.equal(noSchema.raw, 'plain text');
});

test('schema correction is allowed once and includes raw plus errors', () => {
  const validation = validateTaskOutput('{"title":"ok"}', SCHEMA);
  assert.equal(validation.schema_valid, false);

  const first = { schema: SCHEMA, validation, error: null, raw: validation.raw };
  assert.equal(shouldCorrectSchema(first), true);
  assert.equal(shouldCorrectSchema({ ...first, correctionUsed: true }), false);
  assert.equal(shouldCorrectSchema({ ...first, error: 'timed out' }), false);
  assert.equal(shouldCorrectSchema({ ...first, raw: '   ' }), false);
  assert.equal(shouldCorrectSchema({ ...first, schema: undefined }), false);
  assert.equal(
    shouldCorrectSchema({
      ...first,
      validation: { schema_valid: true, schema_errors: [] },
    }),
    false
  );

  const prompt = correctionPrompt({
    task: 'Do the thing',
    raw: validation.raw,
    schema: SCHEMA,
    errors: validation.schema_errors,
  });
  assert.match(prompt, /Previous response:\n\{"title":"ok"\}/);
  assert.match(prompt, /missing required property "count"/);
  assert.match(prompt, /Return only the corrected JSON value/);
  assert.match(prompt, /Do not do additional work/);
});

test('group delivery batches same-group results and keeps others separate', () => {
  const entries = [
    { id: 'a', group: 'g1' },
    { id: 'b', group: null },
    { id: 'c', group: 'g1' },
    { id: 'd', group: 'g2' },
  ];
  const sections = groupResults(entries);
  assert.equal(sections.length, 3);
  assert.deepEqual(sections[0].entries.map((entry) => entry.id), ['a', 'c']);
  assert.equal(sections[1].group, null);
  assert.deepEqual(sections[1].entries.map((entry) => entry.id), ['b']);
  assert.deepEqual(sections[2].entries.map((entry) => entry.id), ['d']);

  const meta = deliveryMetadata(entries, '2026-01-01T00:00:00.000Z');
  assert.deepEqual(meta.map((group) => group.ids), [['a', 'c'], ['b'], ['d']]);
  assert.ok(meta.every((group) => group.deliveredAt === '2026-01-01T00:00:00.000Z'));

  const results = [
    {
      id: 'a',
      role: 'scout',
      status: 'completed',
      group: 'g1',
      isolation: 'shared',
      schema_valid: null,
      text: 'alpha',
      error: null,
    },
    {
      id: 'c',
      role: 'worker',
      status: 'failed',
      group: 'g1',
      isolation: 'shared',
      schema_valid: false,
      schema_errors: [{ path: '$', message: 'bad output' }],
      text: 'partial',
      error: 'engine failed',
    },
    {
      id: 'b',
      role: 'worker',
      status: 'completed',
      group: null,
      isolation: 'shared',
      schema_valid: null,
      text: 'bravo',
      error: null,
    },
  ];
  const report = buildResultReport(results);
  assert.match(report, /### Group: g1/);
  assert.match(report, /alpha/);
  assert.match(report, /partial/);
  assert.match(report, /Schema errors:\n\$: bad output/);
  assert.equal((report.match(/### Group: g1/g) || []).length, 1);
  assert.match(report, /### Subagent 3 — worker \(COMPLETED\)/);
});

test('durable store enforces transitions and is keyed by parent session', () => {
  const dir = tempDir('cortex-subagent-store-');
  try {
    const store = createSubagentStore(dir);
    const created = store.create({
      id: 's1',
      sessionId: 'parent-a',
      task: 'do work',
      status: 'queued',
      ownerPid: process.pid,
    });
    assert.equal(created.status, 'queued');

    const running = store.update('parent-a', 's1', { status: 'running' });
    assert.equal(running.status, 'running');
    assert.ok(running.startedAt);

    const completed = store.update('parent-a', 's1', {
      status: 'completed',
      raw: 'done',
      schemaValid: true,
    });
    assert.equal(completed.status, 'completed');
    assert.ok(completed.finishedAt);
    assert.equal(completed.raw, 'done');

    assert.throws(
      () => store.update('parent-a', 's1', { status: 'running' }),
      /Invalid subagent status transition/
    );
    assert.equal(store.get('parent-b', 's1'), null);
    assert.equal(store.list('parent-a').length, 1);
    assert.equal(store.list('parent-b').length, 0);
    assert.equal(store.update('parent-a', 'missing', { status: 'running' }), null);
  } finally {
    cleanup(dir);
  }
});

test('recover turns dead queued/running records into interrupted', () => {
  const dir = tempDir('cortex-subagent-recover-');
  try {
    const store = createSubagentStore(dir);
    store.create({ id: 'dead-running', sessionId: 'p', status: 'running', ownerPid: 424242 });
    store.create({ id: 'dead-queued', sessionId: 'p', status: 'queued', ownerPid: 424242 });
    store.create({ id: 'live-running', sessionId: 'p', status: 'running', ownerPid: 9999 });
    store.create({
      id: 'completed',
      sessionId: 'p',
      status: 'completed',
      ownerPid: 424242,
    });

    const result = store.recover('p', { isAlive: (pid) => pid === 9999 });
    assert.equal(result.count, 2);
    assert.deepEqual(result.recovered.map((record) => record.id).sort(), [
      'dead-queued',
      'dead-running',
    ]);
    assert.equal(store.get('p', 'dead-running').status, 'interrupted');
    assert.match(store.get('p', 'dead-running').recoveryNote, /no longer running/);
    assert.equal(store.get('p', 'dead-queued').status, 'interrupted');
    assert.equal(store.get('p', 'live-running').status, 'running');
    assert.equal(store.get('p', 'completed').status, 'completed');

    // Recovery does not resurrect or redeliver a terminal result.
    const first = store.markDelivered('p', ['completed']);
    assert.deepEqual(first.delivered, ['completed']);
    const second = store.markDelivered('p', ['completed']);
    assert.deepEqual(second.delivered, []);
    assert.deepEqual(second.alreadyDelivered, ['completed']);
  } finally {
    cleanup(dir);
  }
});

test('markDelivered is idempotent and reports missing ids', () => {
  const dir = tempDir('cortex-subagent-delivery-');
  try {
    const store = createSubagentStore(dir);
    store.create({ id: 'one', sessionId: 'p', status: 'completed', group: 'g' });
    store.create({ id: 'two', sessionId: 'p', status: 'completed' });

    const first = store.markDelivered('p', ['one', 'two'], {
      deliveredAt: '2026-02-02T00:00:00.000Z',
    });
    assert.deepEqual(first.delivered.sort(), ['one', 'two']);
    assert.equal(store.get('p', 'one').deliveryGroup, 'g');

    const second = store.markDelivered('p', ['one', 'two']);
    assert.deepEqual(second.delivered, []);
    assert.deepEqual(second.alreadyDelivered.sort(), ['one', 'two']);
    assert.equal(store.get('p', 'one').deliveredAt, '2026-02-02T00:00:00.000Z');

    const missing = store.markDelivered('p', ['nope']);
    assert.deepEqual(missing.missing, ['nope']);
    assert.deepEqual(store.listUndelivered('p'), []);
  } finally {
    cleanup(dir);
  }
});

test('TTL cleanup removes only terminal, delivered records', () => {
  const dir = tempDir('cortex-subagent-cleanup-');
  try {
    const store = createSubagentStore(dir);
    const now = Date.now();
    const old = new Date(now - 60_000).toISOString();
    store.create({
      id: 'old-delivered',
      sessionId: 'p',
      status: 'completed',
      updatedAt: old,
      deliveredAt: old,
    });
    store.create({
      id: 'old-undelivered',
      sessionId: 'p',
      status: 'completed',
      updatedAt: old,
    });
    store.create({
      id: 'fresh-delivered',
      sessionId: 'p',
      status: 'completed',
      updatedAt: new Date(now).toISOString(),
      deliveredAt: new Date(now).toISOString(),
    });

    const result = store.cleanup('p', { ttlMs: 1000, now });
    assert.deepEqual(result.removed, ['old-delivered']);
    assert.equal(store.get('p', 'old-undelivered') !== null, true);
    assert.equal(store.get('p', 'fresh-delivered') !== null, true);
  } finally {
    cleanup(dir);
  }
});

test('worktree plan falls back explicitly outside git', () => {
  const dir = tempDir('cortex-subagent-nogit-');
  try {
    const repoRoot = detectGitRepo(dir);
    assert.equal(repoRoot, null);

    const plan = worktreePlan({
      isolation: 'worktree',
      cwd: dir,
      repoRoot,
      stateDir: path.join(dir, 'state'),
      id: 'abc',
    });
    assert.equal(plan.mode, 'shared');
    assert.equal(plan.isolation, 'shared');
    assert.equal(plan.fallback, true);
    assert.match(plan.note, /not inside a git repository/);

    const shared = worktreePlan({ isolation: 'shared', cwd: dir });
    assert.equal(shared.mode, 'shared');
    assert.equal(shared.fallback, false);

    const planned = worktreePlan({
      isolation: 'worktree',
      cwd: '/repo',
      repoRoot: '/repo',
      stateDir: '/tmp/cortex-state',
      id: 'abc',
    });
    assert.equal(planned.mode, 'worktree');
    assert.equal(planned.detached, true);
    assert.equal(planned.worktreePath, '/tmp/cortex-state/subagents/worktrees/abc');
  } finally {
    cleanup(dir);
  }
});

test('shared mode plan remains unchanged', () => {
  const cwd = path.join(os.tmpdir(), 'cortex-shared-cwd');
  assert.deepEqual(worktreePlan({ isolation: 'shared', cwd }), {
    mode: 'shared',
    isolation: 'shared',
    cwd,
    fallback: false,
    note: null,
  });
  const fallback = worktreePlan({ isolation: 'worktree', cwd, repoRoot: null });
  assert.equal(fallback.mode, 'shared');
  assert.equal(fallback.fallback, true);
  assert.match(fallback.note, /not inside a git repository/);
});

test('worktree binding identity is stable per lineage and whitespace-free', () => {
  const taskId = deriveWorktreeTaskId('session-1', 'root-1');
  assert.equal(taskId, deriveWorktreeTaskId('session-1', 'root-1'));
  assert.notEqual(taskId, deriveWorktreeTaskId('session-1', 'root-2'));
  assert.notEqual(taskId, deriveWorktreeTaskId('session-2', 'root-1'));
  // The NUL separator keeps id boundaries unambiguous.
  assert.notEqual(deriveWorktreeTaskId('ab', 'c'), deriveWorktreeTaskId('a', 'bc'));
  assert.match(taskId, /^sub-[0-9a-f]{64}$/);
  assert.ok(taskId.length <= 256);
  assert.equal(/\s/.test(taskId), false);
});

test('binding module candidates honor only the absolute Core-configured path', () => {
  const absoluteEnv = path.join(
    os.tmpdir(),
    'cortex-packaged',
    'worktree-binding.mjs'
  );

  assert.deepEqual(
    worktreeBindingModuleCandidates({ CORTEX_WORKTREE_BINDING_MODULE: absoluteEnv }),
    [absoluteEnv]
  );

  for (const env of [
    {},
    { CORTEX_WORKTREE_BINDING_MODULE: 'relative/worktree-binding.mjs' },
    { CORTEX_WORKTREE_BINDING_MODULE: '' },
    { CORTEX_WORKTREE_BINDING_MODULE: null },
  ]) {
    assert.deepEqual(worktreeBindingModuleCandidates(env), []);
  }
});

test('unavailable binding helper is reported instead of falling back', async () => {
  const dir = tempDir('cortex-subagent-binding-missing-');
  try {
    let imported = false;
    const loaded = await loadWorktreeBindingModule({
      env: { CORTEX_WORKTREE_BINDING_MODULE: 'relative/worktree-binding.mjs' },
      importModule: () => {
        imported = true;
        return import('node:path');
      },
    });
    assert.equal(loaded.module, null);
    assert.equal(imported, false);
    assert.deepEqual(loaded.candidates, []);
    assert.match(
      loaded.error,
      /CORTEX_WORKTREE_BINDING_MODULE must be an absolute path/
    );
  } finally {
    cleanup(dir);
  }
});

test('a configured helper never falls back to a mutable Profile-local copy', async () => {
  const dir = tempDir('cortex-subagent-binding-no-fallback-');
  try {
    const agentDir = path.join(dir, 'agent');
    const extensionsDir = path.join(agentDir, 'extensions');
    fs.mkdirSync(extensionsDir, { recursive: true });
    // Both would be loadable if a module-relative fallback existed.
    fs.writeFileSync(
      path.join(agentDir, 'worktree-binding.mjs'),
      'export const bindWorktree = () => ({});\n'
    );
    fs.writeFileSync(
      path.join(extensionsDir, 'worktree-binding.mjs'),
      'export const bindWorktree = () => ({});\n'
    );

    // 1. A configured path that does not exist is not replaced by a sibling.
    const missing = path.join(dir, 'missing-worktree-binding.mjs');
    let imports = 0;
    const missingResult = await loadWorktreeBindingModule({
      env: { CORTEX_WORKTREE_BINDING_MODULE: missing },
      importModule: () => {
        imports += 1;
        return import('node:path');
      },
    });
    assert.equal(missingResult.module, null);
    assert.equal(imports, 0);
    assert.deepEqual(missingResult.candidates, [missing]);

    // 2. An existing but invalid configured helper is terminal: no sibling.
    const broken = path.join(dir, 'broken-worktree-binding.mjs');
    fs.writeFileSync(broken, 'export const notBindWorktree = true;\n');
    imports = 0;
    const brokenResult = await loadWorktreeBindingModule({
      env: { CORTEX_WORKTREE_BINDING_MODULE: broken },
      importModule: (url) => {
        imports += 1;
        assert.ok(url.startsWith('file:'));
        return import(url);
      },
    });
    assert.equal(brokenResult.module, null);
    assert.equal(brokenResult.path, null);
    assert.equal(imports, 1);
    assert.match(brokenResult.error, /does not export a bindWorktree function/);
  } finally {
    cleanup(dir);
  }
});

test('worktree binding fails closed without an explicit ctx.cwd', async () => {
  const dir = tempDir('cortex-subagent-binding-cwd-');
  try {
    let loaded = false;
    const result = await prepareWorktreeBinding({
      cwd: undefined,
      stateDir: path.join(dir, 'state'),
      sessionId: 'session-1',
      rootId: 'root-1',
      env: {},
      loadModule: async () => {
        loaded = true;
        return { module: null, path: null, candidates: [], error: 'unexpected load' };
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'WORKTREE_CWD_REQUIRED');
    assert.match(result.message, /ctx\.cwd/);
    assert.equal(loaded, false);
  } finally {
    cleanup(dir);
  }
});

test('binding uses the explicit git root, managed root and stable identity', async () => {
  const dir = tempDir('cortex-subagent-binding-args-');
  try {
    const repoRoot = fs.realpathSync.native(dir);
    const stateDir = path.join(dir, 'state');
    const captured = [];
    const fakeModule = {
      bindWorktree(options) {
        captured.push(options);
        return {
          repoRoot: options.repoRoot,
          commonDir: path.join(options.repoRoot, '.git'),
          worktreeRoot: options.worktreeRoot,
          worktreePath: path.join(options.worktreeRoot, 'wt-fake'),
          bindingPath: path.join(options.worktreeRoot, '.cortex-bindings', 'fake.json'),
          baseRef: 'HEAD',
          baseCommit: 'a'.repeat(40),
          headCommit: 'a'.repeat(40),
          created: true,
          recovered: false,
          reused: false,
        };
      },
    };
    const options = {
      cwd: dir,
      stateDir,
      sessionId: 'session-args',
      rootId: 'root-args',
      env: { CORTEX_PROFILE: 'profile-x' },
      runner: () => ({ status: 0, stdout: `${dir}\n`, stderr: '' }),
    };
    const result = await prepareWorktreeBinding({
      ...options,
      loadModule: async () => ({
        module: fakeModule,
        path: '/fake/worktree-binding.mjs',
        candidates: [],
        error: null,
      }),
    });
    assert.equal(result.ok, true, result.message);
    assert.equal(captured.length, 1);
    assert.deepEqual(captured[0], {
      repoRoot,
      worktreeRoot: path.join(stateDir, 'subagents', 'worktrees'),
      profileId: 'profile-x',
      taskId: deriveWorktreeTaskId('session-args', 'root-args'),
    });
    assert.equal(result.baseCommit, 'a'.repeat(40));
    assert.equal(result.reused, false);

    const failure = await prepareWorktreeBinding({
      ...options,
      env: {},
      loadModule: async () => ({
        module: {
          bindWorktree() {
            const error = new Error(
              'this profile/task scope is already bound to a different repository'
            );
            error.name = 'WorktreeBindingError';
            error.code = 'BINDING_REPO_MISMATCH';
            throw error;
          },
        },
        path: '/fake/worktree-binding.mjs',
        candidates: [],
        error: null,
      }),
    });
    assert.equal(failure.ok, false);
    assert.equal(failure.code, 'BINDING_REPO_MISMATCH');
    assert.match(failure.message, /different repository/);
  } finally {
    cleanup(dir);
  }
});

test('continuation preserves worktree isolation and lineage root', () => {
  const record = { id: 'sub_child', isolation: 'worktree', rootId: 'root-lineage' };
  assert.deepEqual(continuationBindingContext({}, record), {
    isolation: 'worktree',
    rootId: 'root-lineage',
  });
  assert.deepEqual(continuationBindingContext({}, { id: 'legacy', isolation: 'worktree' }), {
    isolation: 'worktree',
    rootId: 'legacy',
  });
  assert.equal(continuationBindingContext({ isolation: 'shared' }, record).isolation, 'shared');
  assert.deepEqual(continuationBindingContext({}, { id: 'x', isolation: 'shared' }), {
    isolation: 'shared',
    rootId: 'x',
  });
  assert.equal(
    continuationBindingContext({ isolation: 'worktree' }, { id: 'x', isolation: 'shared' })
      .isolation,
    'worktree'
  );
});

test(
  'managed binding uses the explicit repo and state root and fails closed across repos',
  { skip: GIT_AVAILABLE ? false : 'git is not available' },
  async () => {
    const base = tempDir('cortex-subagent-binding-git-');
    const repoA = path.join(base, 'repo-a');
    const repoB = path.join(base, 'repo-b');
    const nested = path.join(repoA, 'nested');
    const stateDir = path.join(base, 'state');
    try {
      for (const repo of [repoA, repoB]) {
        fs.mkdirSync(repo, { recursive: true });
        runGit(repo, ['init', '-q']);
        runGit(repo, ['config', 'user.email', 'test@example.com']);
        runGit(repo, ['config', 'user.name', 'Cortex Test']);
        runGit(repo, ['config', 'commit.gpgsign', 'false']);
        fs.writeFileSync(path.join(repo, 'README.md'), `# ${path.basename(repo)}\n`);
        runGit(repo, ['add', 'README.md']);
        runGit(repo, ['commit', '-q', '-m', 'init']);
      }
      fs.mkdirSync(nested, { recursive: true });

      const first = await prepareWorktreeBinding({
        cwd: nested,
        stateDir,
        sessionId: 'session-1',
        rootId: 'lineage-1',
        env: { CORTEX_WORKTREE_BINDING_MODULE: WORKTREE_BINDING_MODULE },
      });
      assert.equal(first.ok, true, first.message);
      const canonicalRepoA = fs.realpathSync.native(repoA);
      const canonicalRoot = fs.realpathSync.native(
        path.join(stateDir, 'subagents', 'worktrees')
      );
      assert.equal(first.repoRoot, canonicalRepoA);
      assert.equal(first.worktreeRoot, canonicalRoot);
      assert.equal(first.profileId, 'default');
      assert.equal(first.taskId, deriveWorktreeTaskId('session-1', 'lineage-1'));
      assert.equal(first.reused, false);
      assert.equal(fs.statSync(first.worktreePath).isDirectory(), true);
      assert.ok(fs.existsSync(first.bindingPath));
      assert.ok(first.baseCommit);

      const reused = await prepareWorktreeBinding({
        cwd: nested,
        stateDir,
        sessionId: 'session-1',
        rootId: 'lineage-1',
        env: { CORTEX_WORKTREE_BINDING_MODULE: WORKTREE_BINDING_MODULE },
      });
      assert.equal(reused.ok, true, reused.message);
      assert.equal(reused.reused, true);
      assert.equal(reused.worktreePath, first.worktreePath);

      const otherLineage = await prepareWorktreeBinding({
        cwd: nested,
        stateDir,
        sessionId: 'session-1',
        rootId: 'lineage-2',
        env: { CORTEX_WORKTREE_BINDING_MODULE: WORKTREE_BINDING_MODULE },
      });
      assert.equal(otherLineage.ok, true, otherLineage.message);
      assert.notEqual(otherLineage.taskId, first.taskId);
      assert.notEqual(otherLineage.worktreePath, first.worktreePath);

      const wrongRepo = await prepareWorktreeBinding({
        cwd: repoB,
        stateDir,
        sessionId: 'session-1',
        rootId: 'lineage-1',
        env: { CORTEX_WORKTREE_BINDING_MODULE: WORKTREE_BINDING_MODULE },
      });
      assert.equal(wrongRepo.ok, false);
      assert.equal(wrongRepo.code, 'BINDING_REPO_MISMATCH');
      assert.match(wrongRepo.message, /different repository/);
      assert.equal(fs.existsSync(first.worktreePath), true);
    } finally {
      cleanup(base);
    }
  }
);

test('detectExplicitGitRoot rejects missing, relative and non-Git cwd values', () => {
  const dir = tempDir('cortex-subagent-explicit-root-');
  try {
    const missing = detectExplicitGitRoot(undefined);
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'WORKTREE_CWD_REQUIRED');

    const relative = detectExplicitGitRoot('relative/path');
    assert.equal(relative.ok, false);
    assert.equal(relative.code, 'WORKTREE_CWD_NOT_ABSOLUTE');
    assert.match(relative.message, /relative\/path/);

    const absent = detectExplicitGitRoot(path.join(dir, 'missing-cwd'));
    assert.equal(absent.ok, false);
    assert.equal(absent.code, 'WORKTREE_CWD_MISSING');
    assert.ok(absent.message.includes(path.join(dir, 'missing-cwd')));

    // Inject the Git result so this stays deterministic regardless of where
    // the host temp directory lives.
    const notGit = detectExplicitGitRoot(dir, () => ({
      status: 128,
      stdout: '',
      stderr: 'fatal: not a git repository',
    }));
    assert.equal(notGit.ok, false);
    assert.equal(notGit.code, 'WORKTREE_NOT_GIT');
    assert.ok(notGit.message.includes(dir));
    assert.match(notGit.message, /not a git repository/);

    const unresolved = detectExplicitGitRoot(dir, () => ({
      status: 0,
      stdout: `${path.join(dir, 'missing-root')}\n`,
      stderr: '',
    }));
    assert.equal(unresolved.ok, false);
    assert.equal(unresolved.code, 'WORKTREE_ROOT_UNRESOLVED');
    assert.ok(unresolved.message.includes(dir));
    assert.ok(unresolved.message.includes(path.join(dir, 'missing-root')));
  } finally {
    cleanup(dir);
  }
});

test('budgets have safe defaults and clamp hostile values', () => {
  const defaults = resolveBudget({});
  assert.equal(defaults.maxConcurrent, 4);
  assert.equal(defaults.maxDepth, 2);
  assert.equal(defaults.timeoutMs, 300000);
  assert.equal(defaults.outputCap, 50000);
  assert.equal(defaults.depth, 0);

  const clamped = resolveBudget({
    CORTEX_SUBAGENT_MAX_CONCURRENT: '99',
    CORTEX_SUBAGENT_MAX_DEPTH: '99',
    CORTEX_SUBAGENT_TIMEOUT_MS: '1',
    CORTEX_SUBAGENT_OUTPUT_CAP: '99999999',
    CORTEX_SUBAGENT_DEPTH: '3',
  });
  assert.equal(clamped.maxConcurrent, 16);
  assert.equal(clamped.maxDepth, 8);
  assert.equal(clamped.timeoutMs, 1000);
  assert.equal(clamped.outputCap, 1000000);
  assert.equal(clamped.depth, 3);

  const minimum = resolveBudget({
    CORTEX_SUBAGENT_MAX_CONCURRENT: '0',
    CORTEX_SUBAGENT_MAX_DEPTH: '-1',
    CORTEX_SUBAGENT_TTL_MS: '0',
  });
  assert.equal(minimum.maxConcurrent, 1);
  assert.equal(minimum.maxDepth, 0);
  assert.equal(minimum.ttlMs, 0);
});
