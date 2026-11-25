// Tests for server/profiles.mjs (WP-2a).
// All profile data is created under a fresh mkdtemp root; the real HOME is never used.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  createProfileRegistry,
  acquireProfileLock,
  releaseProfileLock,
  isProcessAlive,
  ProfileError,
  PROFILE_ERROR_CODES,
  DEFAULT_PROFILE_ID,
  TOMBSTONE_FILE,
  LOCK_FILE,
} from '../server/profiles.mjs';

function makeRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-profiles-test-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  return root;
}

function expectProfileError(fn, code) {
  let caught;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(
    caught instanceof ProfileError,
    `expected ProfileError(${code}), got ${caught ? caught.name : 'no error'}`
  );
  assert.equal(
    caught.code,
    code,
    `expected error code ${code}, got ${caught.code}: ${caught.message}`
  );
  return caught;
}

test('default profile maps the existing ~/.cortex layout and creates nothing', (t) => {
  const root = makeRoot(t);
  const registry = createProfileRegistry({ rootDir: root });
  const expected = {
    id: 'default',
    home: root,
    agentDir: path.join(root, 'agent'),
    sessionDir: path.join(root, 'sessions'),
    memoryDir: path.join(root, 'memories'),
    skillsDir: path.join(root, 'agent', 'skills'),
    stateDir: root,
    authPath: path.join(root, 'agent', 'auth.json'),
    modelsPath: path.join(root, 'agent', 'models.json'),
    systemPath: path.join(root, 'agent', 'SYSTEM.md'),
    appendSystemPath: path.join(root, 'agent', 'APPEND_SYSTEM.md'),
    isDefault: true,
  };

  assert.deepEqual(registry.resolve(), expected);
  assert.deepEqual(registry.resolve(DEFAULT_PROFILE_ID), expected);
  assert.deepEqual(registry.resolve(null), expected);
  assert.equal(registry.exists(), true);
  assert.equal(registry.exists(DEFAULT_PROFILE_ID), true);
  assert.equal(registry.exists('missing'), false);

  // resolve() is read-only: no agent/sessions/profiles directories appear.
  assert.equal(fs.existsSync(path.join(root, 'agent')), false);
  assert.equal(fs.existsSync(path.join(root, 'sessions')), false);
  assert.equal(fs.existsSync(path.join(root, 'profiles')), false);

  // The default profile is always listed, even before any directory exists.
  const list = registry.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, 'default');
  assert.equal(list[0].isDefault, true);
  assert.equal(list[0].home, root);
});

test('default profile is available when rootDir does not exist yet', (t) => {
  const temp = makeRoot(t);
  const root = path.join(temp, 'not-created');
  const registry = createProfileRegistry({ rootDir: root });

  assert.equal(registry.list().length, 1);
  assert.equal(registry.resolve().home, root);
  expectProfileError(
    () => registry.resolve('ghost'),
    PROFILE_ERROR_CODES.PROFILE_NOT_FOUND
  );
  assert.equal(fs.existsSync(root), false);
});

test('create builds named paths, metadata, model config, and never copies auth', (t) => {
  const root = makeRoot(t);
  // Seed default auth to prove a new profile does not inherit credentials.
  fs.mkdirSync(path.join(root, 'agent'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'agent', 'auth.json'),
    JSON.stringify({ deepseek: { key: 'default-secret' } })
  );

  const registry = createProfileRegistry({ rootDir: root });
  const ctx = registry.create({
    id: 'coder',
    description: '  Coding agent  ',
    model: 'deepseek-chat',
  });

  const home = path.join(root, 'profiles', 'coder');
  assert.deepEqual(ctx, {
    id: 'coder',
    home,
    agentDir: path.join(home, 'agent'),
    sessionDir: path.join(home, 'sessions'),
    memoryDir: path.join(home, 'memories'),
    skillsDir: path.join(home, 'agent', 'skills'),
    stateDir: path.join(home, 'state'),
    authPath: path.join(home, 'agent', 'auth.json'),
    modelsPath: path.join(home, 'agent', 'models.json'),
    systemPath: path.join(home, 'agent', 'SYSTEM.md'),
    appendSystemPath: path.join(home, 'agent', 'APPEND_SYSTEM.md'),
    isDefault: false,
  });
  assert.equal(ctx.isDefault, false);

  for (const dir of [
    ctx.home,
    ctx.agentDir,
    ctx.sessionDir,
    ctx.memoryDir,
    ctx.skillsDir,
    ctx.stateDir,
  ]) {
    assert.equal(fs.statSync(dir).isDirectory(), true, `${dir} should be a directory`);
  }

  // Auth is opt-in; creation must not fork the default credentials.
  assert.equal(fs.existsSync(ctx.authPath), false);

  const meta = JSON.parse(
    fs.readFileSync(path.join(home, 'profile.json'), 'utf8')
  );
  assert.equal(meta.schemaVersion, 1);
  assert.equal(meta.id, 'coder');
  assert.equal(meta.description, 'Coding agent');
  assert.equal(meta.model, 'deepseek-chat');
  assert.equal(Number.isNaN(Date.parse(meta.createdAt)), false);

  const config = JSON.parse(
    fs.readFileSync(path.join(ctx.agentDir, 'config.json'), 'utf8')
  );
  assert.deepEqual(config, { model: 'deepseek-chat' });

  const listed = registry.list().find((profile) => profile.id === 'coder');
  assert.deepEqual(listed, {
    id: 'coder',
    name: '',
    isDefault: false,
    home,
    description: 'Coding agent',
    model: 'deepseek-chat',
    createdAt: meta.createdAt,
  });
  assert.equal(registry.exists('coder'), true);
  assert.deepEqual(registry.resolve('coder'), ctx);
});

test('create without a model writes no config.json and lists model null', (t) => {
  const root = makeRoot(t);
  const registry = createProfileRegistry({ rootDir: root });
  const ctx = registry.create({ id: 'plain' });

  assert.equal(fs.existsSync(path.join(ctx.agentDir, 'config.json')), false);
  const listed = registry.list().find((profile) => profile.id === 'plain');
  assert.equal(listed.model, null);
  assert.equal(listed.description, '');
});

test('create validates description/model and supports a structured model', (t) => {
  const root = makeRoot(t);
  const registry = createProfileRegistry({ rootDir: root });

  expectProfileError(
    () => registry.create({ id: 'bad-description', description: 42 }),
    PROFILE_ERROR_CODES.INVALID_ARGUMENT
  );
  expectProfileError(
    () => registry.create({ id: 'bad-model-string', model: '   ' }),
    PROFILE_ERROR_CODES.INVALID_ARGUMENT
  );
  expectProfileError(
    () => registry.create({ id: 'bad-model-array', model: [] }),
    PROFILE_ERROR_CODES.INVALID_ARGUMENT
  );

  const circular = {};
  circular.self = circular;
  expectProfileError(
    () => registry.create({ id: 'circular-model', model: circular }),
    PROFILE_ERROR_CODES.INVALID_ARGUMENT
  );
  assert.equal(registry.exists('circular-model'), false);
  assert.equal(
    fs.existsSync(path.join(root, 'profiles', 'circular-model')),
    false
  );

  const ctx = registry.create({
    id: 'structured',
    model: { provider: 'deepseek', modelId: 'chat' },
  });
  const config = JSON.parse(
    fs.readFileSync(path.join(ctx.agentDir, 'config.json'), 'utf8')
  );
  assert.deepEqual(config, { model: { provider: 'deepseek', modelId: 'chat' } });
  assert.equal(
    registry.list().find((profile) => profile.id === 'structured').model,
    'chat'
  );
});

test('invalid ids and traversal are rejected without creating paths', (t) => {
  const root = makeRoot(t);
  const registry = createProfileRegistry({ rootDir: root });

  const invalidIds = [
    '',
    'Coder',
    'coder name',
    '-coder',
    '.coder',
    '_coder',
    'coder/evil',
    'coder\\evil',
    '../coder',
    '..',
    '.',
    'a/../../b',
    'cö',
    'a'.repeat(65),
  ];

  for (const id of invalidIds) {
    expectProfileError(
      () => registry.create({ id }),
      PROFILE_ERROR_CODES.INVALID_PROFILE_ID
    );
    expectProfileError(
      () => registry.resolve(id),
      PROFILE_ERROR_CODES.INVALID_PROFILE_ID
    );
    assert.equal(registry.exists(id), false, `${JSON.stringify(id)} must not exist`);
  }

  expectProfileError(
    () => registry.create({ id: 123 }),
    PROFILE_ERROR_CODES.INVALID_PROFILE_ID
  );

  assert.equal(fs.existsSync(path.join(root, 'profiles')), false);
  assert.equal(fs.existsSync(path.join(root, 'evil')), false);
});

test('ghost directories are not listed, resolved, or silently reused', (t) => {
  const root = makeRoot(t);
  const ghostHome = path.join(root, 'profiles', 'ghost');
  fs.mkdirSync(path.join(ghostHome, 'sessions'), { recursive: true });
  fs.writeFileSync(
    path.join(ghostHome, 'sessions', 'keep.jsonl'),
    'user data'
  );

  const registry = createProfileRegistry({ rootDir: root });
  assert.deepEqual(registry.list().map((profile) => profile.id), ['default']);
  assert.equal(registry.exists('ghost'), false);
  expectProfileError(
    () => registry.resolve('ghost'),
    PROFILE_ERROR_CODES.PROFILE_NOT_FOUND
  );
  expectProfileError(
    () => registry.create({ id: 'ghost' }),
    PROFILE_ERROR_CODES.PROFILE_DIR_CONFLICT
  );

  // Refusal must not rmtree or overwrite the existing directory.
  assert.equal(
    fs.existsSync(path.join(ghostHome, 'sessions', 'keep.jsonl')),
    true
  );
  assert.equal(fs.existsSync(path.join(ghostHome, 'profile.json')), false);
});

test('list recognizes every identity marker and skips invalid/default dirs', (t) => {
  const root = makeRoot(t);
  const profiles = path.join(root, 'profiles');
  const cases = [
    ['alpha', ['profile.json'], '{}'],
    ['beta', ['config.json'], '{}'],
    ['delta', ['SYSTEM.md'], 'identity'],
    ['epsilon', ['agent', 'config.json'], '{}'],
    ['gamma', ['agent', 'auth.json'], '{}'],
    ['zeta', ['agent', 'SYSTEM.md'], 'identity'],
  ];
  for (const [id, parts, content] of cases) {
    const file = path.join(profiles, id, ...parts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  // Not profiles: marker-less ghost, invalid id, and a stray profiles/default.
  fs.mkdirSync(path.join(profiles, 'ghost', 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(profiles, 'Bad_Name'), { recursive: true });
  fs.writeFileSync(path.join(profiles, 'Bad_Name', 'profile.json'), '{}');
  fs.mkdirSync(path.join(profiles, 'default'), { recursive: true });
  fs.writeFileSync(path.join(profiles, 'default', 'profile.json'), '{}');

  const registry = createProfileRegistry({ rootDir: root });
  assert.deepEqual(
    registry.list().map((profile) => profile.id),
    ['default', 'alpha', 'beta', 'delta', 'epsilon', 'gamma', 'zeta']
  );
  for (const [id] of cases) {
    assert.equal(registry.exists(id), true, `${id} should exist`);
    assert.equal(registry.resolve(id).id, id);
  }
});

test('create refuses duplicates and existing non-identity paths', (t) => {
  const root = makeRoot(t);
  const registry = createProfileRegistry({ rootDir: root });
  registry.create({ id: 'dup' });
  expectProfileError(
    () => registry.create({ id: 'dup' }),
    PROFILE_ERROR_CODES.PROFILE_EXISTS
  );

  const filePath = path.join(root, 'profiles', 'afile');
  fs.writeFileSync(filePath, 'not a directory');
  expectProfileError(
    () => registry.create({ id: 'afile' }),
    PROFILE_ERROR_CODES.PROFILE_DIR_CONFLICT
  );
  assert.equal(fs.readFileSync(filePath, 'utf8'), 'not a directory');

  // Tombstoned leftovers are refused, never rmtree'd by create.
  const tombedHome = path.join(root, 'profiles', 'tombed');
  fs.mkdirSync(tombedHome, { recursive: true });
  fs.writeFileSync(path.join(tombedHome, 'profile.json'), '{}');
  fs.writeFileSync(path.join(tombedHome, TOMBSTONE_FILE), '{"id":"tombed"}');
  expectProfileError(
    () => registry.create({ id: 'tombed' }),
    PROFILE_ERROR_CODES.PROFILE_DIR_CONFLICT
  );
  assert.equal(fs.existsSync(path.join(tombedHome, 'profile.json')), true);
});

test('default profile cannot be created or removed', (t) => {
  const root = makeRoot(t);
  const registry = createProfileRegistry({ rootDir: root });

  expectProfileError(
    () => registry.create({ id: DEFAULT_PROFILE_ID }),
    PROFILE_ERROR_CODES.DEFAULT_PROFILE_IMMUTABLE
  );
  expectProfileError(
    () => registry.remove(DEFAULT_PROFILE_ID, { confirm: DEFAULT_PROFILE_ID }),
    PROFILE_ERROR_CODES.DEFAULT_PROFILE_IMMUTABLE
  );
  assert.equal(registry.exists(DEFAULT_PROFILE_ID), true);
});

test('remove requires confirm === id and deletes the profile tree', (t) => {
  const root = makeRoot(t);
  const registry = createProfileRegistry({ rootDir: root });
  const ctx = registry.create({ id: 'temp' });

  expectProfileError(
    () => registry.remove('temp'),
    PROFILE_ERROR_CODES.CONFIRMATION_REQUIRED
  );
  expectProfileError(
    () => registry.remove('temp', { confirm: 'other' }),
    PROFILE_ERROR_CODES.CONFIRMATION_REQUIRED
  );
  assert.equal(registry.exists('temp'), true);
  assert.equal(fs.existsSync(ctx.home), true);

  registry.remove('temp', { confirm: 'temp' });
  assert.equal(registry.exists('temp'), false);
  assert.equal(fs.existsSync(ctx.home), false);
  assert.deepEqual(registry.list().map((profile) => profile.id), ['default']);
  expectProfileError(
    () => registry.remove('temp', { confirm: 'temp' }),
    PROFILE_ERROR_CODES.PROFILE_NOT_FOUND
  );
});

test('remove refuses an unknown or ghost id', (t) => {
  const root = makeRoot(t);
  const ghostHome = path.join(root, 'profiles', 'ghost');
  fs.mkdirSync(path.join(ghostHome, 'sessions'), { recursive: true });
  const registry = createProfileRegistry({ rootDir: root });

  expectProfileError(
    () => registry.remove('missing', { confirm: 'missing' }),
    PROFILE_ERROR_CODES.PROFILE_NOT_FOUND
  );
  expectProfileError(
    () => registry.remove('ghost', { confirm: 'ghost' }),
    PROFILE_ERROR_CODES.PROFILE_DIR_CONFLICT
  );
  assert.equal(fs.existsSync(ghostHome), true);
});

test('profile lock admits one writer, refuses a second, and releases by owner', (t) => {
  const root = makeRoot(t);
  const registry = createProfileRegistry({ rootDir: root });
  const ctx = registry.create({ id: 'locker' });

  const lock = acquireProfileLock(ctx, process.pid);
  assert.equal(lock.path, path.join(ctx.agentDir, LOCK_FILE));
  assert.equal(lock.pid, process.pid);
  assert.equal(typeof lock.time, 'number');
  assert.equal(Number.isNaN(Date.parse(lock.acquiredAt)), false);

  const onDisk = JSON.parse(fs.readFileSync(lock.path, 'utf8'));
  assert.equal(onDisk.pid, process.pid);
  assert.equal(typeof onDisk.time, 'number');
  assert.equal(onDisk.profile, 'locker');

  expectProfileError(
    () => acquireProfileLock(ctx, process.pid),
    PROFILE_ERROR_CODES.PROFILE_LOCKED
  );
  // process.pid is alive, so another pid cannot release its lock.
  expectProfileError(
    () => releaseProfileLock(ctx, process.pid + 1),
    PROFILE_ERROR_CODES.PROFILE_LOCK_OWNED_BY_OTHER
  );
  assert.equal(fs.existsSync(lock.path), true);

  assert.equal(releaseProfileLock(ctx, process.pid), true);
  assert.equal(fs.existsSync(lock.path), false);
  assert.equal(releaseProfileLock(ctx, process.pid), false);

  acquireProfileLock(ctx, process.pid);
  assert.equal(releaseProfileLock(ctx, process.pid), true);
});

test('stale locks (dead pid and old malformed file) are recovered', (t) => {
  const root = makeRoot(t);
  const registry = createProfileRegistry({ rootDir: root });
  const ctx = registry.create({ id: 'stale' });
  const lockPath = path.join(ctx.agentDir, LOCK_FILE);

  const child = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  const deadPid = child.pid;
  assert.ok(Number.isInteger(deadPid) && deadPid > 0);
  assert.equal(isProcessAlive(deadPid), false);

  const oldTime = Date.now() - 60_000;
  fs.writeFileSync(
    lockPath,
    JSON.stringify({
      pid: deadPid,
      time: oldTime,
      acquiredAt: new Date(oldTime).toISOString(),
      profile: 'stale',
    })
  );
  const recovered = acquireProfileLock(ctx, process.pid);
  assert.equal(recovered.pid, process.pid);
  assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, process.pid);
  assert.equal(releaseProfileLock(ctx, process.pid), true);

  // A malformed lock is ambiguous; only an old one is stale.
  fs.writeFileSync(lockPath, 'not-json');
  const oldDate = new Date(Date.now() - 60_000);
  fs.utimesSync(lockPath, oldDate, oldDate);
  acquireProfileLock(ctx, process.pid);
  assert.equal(releaseProfileLock(ctx, process.pid), true);
});

test('remove refuses a profile with a live engine lock', (t) => {
  const root = makeRoot(t);
  const registry = createProfileRegistry({ rootDir: root });
  const ctx = registry.create({ id: 'busy' });

  acquireProfileLock(ctx, process.pid);
  expectProfileError(
    () => registry.remove('busy', { confirm: 'busy' }),
    PROFILE_ERROR_CODES.PROFILE_LOCKED
  );
  // The lock check happens before the tombstone: nothing was half-deleted.
  assert.equal(fs.existsSync(ctx.home), true);
  assert.equal(fs.existsSync(path.join(ctx.home, TOMBSTONE_FILE)), false);

  releaseProfileLock(ctx, process.pid);
  registry.remove('busy', { confirm: 'busy' });
  assert.equal(fs.existsSync(ctx.home), false);
});

test(
  'remove tombstones before deletion; failed removals stay hidden and retryable',
  { skip: process.platform === 'win32' },
  (t) => {
    const root = makeRoot(t);
    const registry = createProfileRegistry({ rootDir: root });
    const ctx = registry.create({ id: 'stuck' });

    // Make one nested directory unwritable so recursive removal fails after the
    // tombstone has already been written.
    const blocked = path.join(ctx.stateDir, 'blocked');
    fs.mkdirSync(blocked, { recursive: true });
    fs.writeFileSync(path.join(blocked, 'keep.txt'), 'user data');
    fs.chmodSync(blocked, 0o500);

    try {
      expectProfileError(
        () => registry.remove('stuck', { confirm: 'stuck' }),
        PROFILE_ERROR_CODES.PROFILE_REMOVE_FAILED
      );
    } finally {
      fs.chmodSync(blocked, 0o700);
    }

    const tombstonePath = path.join(ctx.home, TOMBSTONE_FILE);
    assert.equal(fs.existsSync(tombstonePath), true);
    const tombstone = JSON.parse(fs.readFileSync(tombstonePath, 'utf8'));
    assert.equal(tombstone.id, 'stuck');
    assert.equal(typeof tombstone.deletedAt, 'string');

    // Tombstoned profiles disappear immediately from every read path.
    assert.equal(registry.exists('stuck'), false);
    assert.deepEqual(registry.list().map((profile) => profile.id), ['default']);
    expectProfileError(
      () => registry.resolve('stuck'),
      PROFILE_ERROR_CODES.PROFILE_NOT_FOUND
    );

    // Retrying removal is allowed once the obstruction is gone.
    registry.remove('stuck', { confirm: 'stuck' });
    assert.equal(fs.existsSync(ctx.home), false);
  }
);

test('two profiles keep memory, sessions, skills, and auth isolated', (t) => {
  const root = makeRoot(t);
  const registry = createProfileRegistry({ rootDir: root });
  const alpha = registry.create({ id: 'alpha' });
  const beta = registry.create({ id: 'beta' });

  for (const key of [
    'home',
    'agentDir',
    'sessionDir',
    'memoryDir',
    'skillsDir',
    'stateDir',
    'authPath',
    'modelsPath',
    'systemPath',
    'appendSystemPath',
  ]) {
    assert.notEqual(alpha[key], beta[key], `${key} must be profile-scoped`);
  }

  fs.writeFileSync(path.join(alpha.memoryDir, 'MEMORY.md'), 'alpha only');
  assert.equal(fs.existsSync(path.join(beta.memoryDir, 'MEMORY.md')), false);
  assert.deepEqual(
    registry.list().map((profile) => profile.id),
    ['default', 'alpha', 'beta']
  );
});

test('invalid registry roots are rejected', () => {
  expectProfileError(
    () => createProfileRegistry({ rootDir: '' }),
    PROFILE_ERROR_CODES.INVALID_ARGUMENT
  );
  expectProfileError(
    () => createProfileRegistry({ rootDir: 42 }),
    PROFILE_ERROR_CODES.INVALID_ARGUMENT
  );
  expectProfileError(
    () => createProfileRegistry(null),
    PROFILE_ERROR_CODES.INVALID_ARGUMENT
  );
  expectProfileError(
    () => createProfileRegistry('not-an-object'),
    PROFILE_ERROR_CODES.INVALID_ARGUMENT
  );
});
