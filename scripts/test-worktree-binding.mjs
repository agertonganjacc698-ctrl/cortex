/**
 * K2 worktree-binding helper tests.
 *
 * Run: node --test scripts/test-worktree-binding.mjs
 *
 * Every test builds its own temp root and real local Git repositories. No
 * network is used, no global Git config is written, and the Cortex repository
 * itself is never touched. This suite imports only the standalone helper.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  WORKTREE_BINDING_ERROR_CODES,
  WorktreeBindingError,
  bindWorktree,
  spawnSyncGitRunner,
} from '../server/worktree-binding.mjs';

const COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const REPO_SELECTION_ENV_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
];

// ---------------------------------------------------------------------------
// Fixtures and small helpers
// ---------------------------------------------------------------------------

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-worktree-binding-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function fixtureGitEnv() {
  const env = { ...process.env };
  for (const key of REPO_SELECTION_ENV_KEYS) delete env[key];
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

function git(repo, args, options = {}) {
  return execFileSync('git', args, {
    cwd: repo,
    encoding: 'utf8',
    env: fixtureGitEnv(),
    ...options,
  });
}

function initRepo(dir, { files = {}, bare = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, bare ? ['init', '--bare', '-q'] : ['init', '-q']);
  if (!bare) {
    // Identity and signing are local to the fixture repository only.
    git(dir, ['config', 'user.name', 'Cortex Worktree Test']);
    git(dir, ['config', 'user.email', 'cortex-worktree@example.invalid']);
    git(dir, ['config', 'commit.gpgsign', 'false']);
    git(dir, ['config', 'tag.gpgSign', 'false']);
    git(dir, ['config', 'core.autocrlf', 'false']);
    for (const [name, content] of Object.entries(files)) {
      const target = path.join(dir, name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, 'utf8');
    }
  }
  return dir;
}

function commitAll(repo, message) {
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', message]);
  return git(repo, ['rev-parse', 'HEAD']).trim();
}

function canonical(target) {
  return typeof fs.realpathSync.native === 'function'
    ? fs.realpathSync.native(target)
    : fs.realpathSync(target);
}

function readText(target) {
  return fs.readFileSync(target, 'utf8');
}

function readWorktreeBinding(jsonPath) {
  return JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
}

function worktreeSnapshot(worktreePath) {
  return {
    head: git(worktreePath, ['rev-parse', 'HEAD']).trim(),
    status: git(worktreePath, ['status', '--porcelain', '--untracked-files=all']),
    topLevel: canonical(git(worktreePath, ['rev-parse', '--show-toplevel']).trim()),
  };
}

function listedWorktreePaths(repo) {
  return git(repo, ['worktree', 'list', '--porcelain'])
    .split(/\r?\n/)
    .filter((line) => line.startsWith('worktree '))
    .map((line) => path.resolve(line.slice('worktree '.length)));
}

function trySymlink(target, link) {
  try {
    fs.symlinkSync(target, link, 'dir');
    return true;
  } catch {
    return false;
  }
}

/**
 * Run `fn` and require a fail-closed helper error with the expected stable
 * code. Every caught helper error in this suite goes through here, so the
 * "instanceof WorktreeBindingError + known code" contract is checked universally.
 */
function expectBindingError(fn, expectedCode) {
  let caught = null;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, `expected WorktreeBindingError(${expectedCode}) but nothing was thrown`);
  assert.ok(
    caught instanceof WorktreeBindingError,
    `expected WorktreeBindingError but got ${caught && caught.name}: ${caught && caught.message}`
  );
  assert.equal(caught.code, expectedCode);
  assert.ok(
    Object.prototype.hasOwnProperty.call(WORKTREE_BINDING_ERROR_CODES, caught.code),
    `error code ${caught.code} must be listed in WORKTREE_BINDING_ERROR_CODES`
  );
  assert.ok(caught.details && typeof caught.details === 'object');
  return caught;
}

// ---------------------------------------------------------------------------
// Base pinning and repository selection
// ---------------------------------------------------------------------------

test('explicit repo pins an explicit tag instead of the current HEAD', (t) => {
  const root = tempRoot(t);
  const repoA = initRepo(path.join(root, 'repo-a'), { files: { 'shared.txt': 'v1\n' } });
  const commit1 = commitAll(repoA, 'commit one');
  git(repoA, ['tag', 'pin-one']);
  fs.writeFileSync(path.join(repoA, 'shared.txt'), 'v2\n');
  const commit2 = commitAll(repoA, 'commit two');
  assert.match(commit1, COMMIT_PATTERN);
  assert.notEqual(commit1, commit2);

  const statusBefore = git(repoA, ['status', '--porcelain', '--untracked-files=all']);
  const worktreeRoot = path.join(root, 'managed');
  const result = bindWorktree({
    repoRoot: repoA,
    worktreeRoot,
    profileId: 'profile-1',
    taskId: 'task-1',
    baseRef: 'pin-one',
  });

  assert.equal(result.created, true);
  assert.equal(result.recovered, false);
  assert.equal(result.reused, false);
  assert.equal(result.baseRef, 'pin-one');
  assert.equal(result.baseCommit, commit1);
  assert.equal(result.headCommit, commit1);
  assert.equal(result.repoRoot, canonical(repoA));
  assert.equal(result.worktreeRoot, canonical(worktreeRoot));
  assert.equal(result.binding.state, 'active');
  assert.equal(result.binding.worktreeGitDir, result.worktreeGitDir);

  assert.equal(git(result.worktreePath, ['rev-parse', 'HEAD']).trim(), commit1);
  assert.equal(readText(path.join(result.worktreePath, 'shared.txt')), 'v1\n');

  // The original checkout is untouched: still commit2, clean, same content.
  assert.equal(git(repoA, ['rev-parse', 'HEAD']).trim(), commit2);
  assert.equal(readText(path.join(repoA, 'shared.txt')), 'v2\n');
  assert.equal(git(repoA, ['status', '--porcelain', '--untracked-files=all']), statusBefore);
});

test('default base is HEAD of the explicit repository, not of another repository', (t) => {
  const root = tempRoot(t);
  const repoA = initRepo(path.join(root, 'repo-a'), { files: { 'shared.txt': 'alpha\n' } });
  const commitA = commitAll(repoA, 'repo a');
  const repoB = initRepo(path.join(root, 'repo-b'), { files: { 'shared.txt': 'beta\n' } });
  const commitB = commitAll(repoB, 'repo b');
  assert.notEqual(commitA, commitB);

  const result = bindWorktree({
    repoRoot: repoA,
    worktreeRoot: path.join(root, 'managed'),
    profileId: 'profile-1',
    taskId: 'task-1',
  });

  assert.equal(result.baseRef, 'HEAD');
  assert.equal(result.baseCommit, commitA);
  assert.notEqual(result.baseCommit, commitB);
  assert.equal(result.headCommit, commitA);
  assert.equal(git(result.worktreePath, ['rev-parse', 'HEAD']).trim(), commitA);
  assert.equal(readText(path.join(result.worktreePath, 'shared.txt')), 'alpha\n');
  assert.equal(git(repoB, ['rev-parse', 'HEAD']).trim(), commitB);
});

// ---------------------------------------------------------------------------
// Linked-worktree identity and persistence
// ---------------------------------------------------------------------------

test('managed worktree is detached and the binding file matches the result', (t) => {
  const root = tempRoot(t);
  const repoA = initRepo(path.join(root, 'repo-a'), { files: { 'shared.txt': 'content\n' } });
  const commit = commitAll(repoA, 'commit one');

  const result = bindWorktree({
    repoRoot: repoA,
    worktreeRoot: path.join(root, 'managed'),
    profileId: 'profile-1',
    taskId: 'task-1',
  });

  assert.equal(result.baseCommit, commit);
  assert.equal(result.repoRoot, canonical(repoA));
  assert.equal(result.commonDir, canonical(path.join(canonical(repoA), '.git')));

  // A linked worktree carries a `.git` file, never a directory or symlink.
  const dotGitPath = path.join(result.worktreePath, '.git');
  const dotGitStats = fs.lstatSync(dotGitPath);
  assert.equal(dotGitStats.isFile(), true);
  assert.equal(dotGitStats.isSymbolicLink(), false);

  // Git's admin state for the worktree lives under <commonDir>/worktrees.
  const worktreesRoot = path.join(result.commonDir, 'worktrees');
  const relativeAdmin = path.relative(worktreesRoot, result.worktreeGitDir);
  assert.ok(relativeAdmin.length > 0);
  assert.equal(relativeAdmin.startsWith('..'), false);
  assert.equal(path.isAbsolute(relativeAdmin), false);

  const commonRaw = git(result.worktreePath, ['rev-parse', '--git-common-dir']).trim();
  const commonResolved = path.isAbsolute(commonRaw)
    ? commonRaw
    : path.resolve(result.worktreePath, commonRaw);
  assert.equal(canonical(commonResolved), result.commonDir);
  assert.equal(
    canonical(git(result.worktreePath, ['rev-parse', '--show-toplevel']).trim()),
    result.worktreePath
  );

  // Detached HEAD: symbolic-ref exits 1.
  let symbolicError = null;
  try {
    git(result.worktreePath, ['symbolic-ref', '-q', 'HEAD']);
  } catch (error) {
    symbolicError = error;
  }
  assert.ok(symbolicError);
  assert.equal(symbolicError.status, 1);

  assert.deepEqual(result.scope, { profileId: 'profile-1', taskId: 'task-1' });
  assert.equal(result.binding.scopeKey.length, 64);
  assert.deepEqual(readWorktreeBinding(result.bindingPath), result.binding);
});

// ---------------------------------------------------------------------------
// Restart reuse, local commits and scope independence
// ---------------------------------------------------------------------------

test('restart reuse keeps the worktree and preserves local edits', (t) => {
  const root = tempRoot(t);
  const repoA = initRepo(path.join(root, 'repo-a'), { files: { 'shared.txt': 'base\n' } });
  const commit = commitAll(repoA, 'commit one');
  const options = {
    repoRoot: repoA,
    worktreeRoot: path.join(root, 'managed'),
    profileId: 'profile-1',
    taskId: 'task-1',
  };

  const first = bindWorktree(options);
  assert.equal(first.created, true);
  fs.writeFileSync(path.join(first.worktreePath, 'shared.txt'), 'local edit\n');
  fs.writeFileSync(path.join(first.worktreePath, 'untracked.txt'), 'untracked\n');

  const second = bindWorktree(options);

  assert.equal(second.reused, true);
  assert.equal(second.created, false);
  assert.equal(second.recovered, false);
  assert.equal(second.worktreePath, first.worktreePath);
  assert.equal(second.baseCommit, first.baseCommit);
  assert.equal(second.headCommit, first.baseCommit);
  assert.equal(second.baseCommit, commit);

  // No reset / clean: both the dirty edit and the untracked file survive.
  assert.equal(readText(path.join(second.worktreePath, 'shared.txt')), 'local edit\n');
  assert.equal(readText(path.join(second.worktreePath, 'untracked.txt')), 'untracked\n');
  const status = git(second.worktreePath, ['status', '--porcelain', '--untracked-files=all']);
  assert.match(status, /M shared\.txt/);
  assert.match(status, /\?\? untracked\.txt/);
  assert.deepEqual(readWorktreeBinding(second.bindingPath), second.binding);
});

test('a commit inside the managed worktree is accepted as descendant of the pin', (t) => {
  const root = tempRoot(t);
  const repoA = initRepo(path.join(root, 'repo-a'), { files: { 'shared.txt': 'base\n' } });
  commitAll(repoA, 'commit one');
  const options = {
    repoRoot: repoA,
    worktreeRoot: path.join(root, 'managed'),
    profileId: 'profile-1',
    taskId: 'task-1',
  };

  const first = bindWorktree(options);
  fs.writeFileSync(path.join(first.worktreePath, 'inside.txt'), 'inside\n');
  git(first.worktreePath, ['add', '-A']);
  git(first.worktreePath, ['commit', '-q', '-m', 'managed commit']);
  const newHead = git(first.worktreePath, ['rev-parse', 'HEAD']).trim();
  assert.match(newHead, COMMIT_PATTERN);
  assert.notEqual(newHead, first.baseCommit);
  // Throws if baseCommit is not an ancestor of newHead.
  git(first.worktreePath, ['merge-base', '--is-ancestor', first.baseCommit, newHead]);

  const second = bindWorktree(options);

  assert.equal(second.reused, true);
  assert.equal(second.created, false);
  assert.equal(second.recovered, false);
  assert.equal(second.baseCommit, first.baseCommit);
  assert.equal(second.headCommit, newHead);
  assert.equal(git(second.worktreePath, ['rev-parse', 'HEAD']).trim(), newHead);
  assert.equal(readText(path.join(second.worktreePath, 'inside.txt')), 'inside\n');
  assert.deepEqual(readWorktreeBinding(second.bindingPath), second.binding);
});

test('distinct profile/task scopes receive independent worktrees in one repository', (t) => {
  const root = tempRoot(t);
  const repoA = initRepo(path.join(root, 'repo-a'), { files: { 'shared.txt': 'shared-base\n' } });
  const commit = commitAll(repoA, 'commit one');
  const worktreeRoot = path.join(root, 'managed');

  const one = bindWorktree({
    repoRoot: repoA,
    worktreeRoot,
    profileId: 'profile-a',
    taskId: 'task-a',
  });
  const two = bindWorktree({
    repoRoot: repoA,
    worktreeRoot,
    profileId: 'profile-b',
    taskId: 'task-b',
  });

  assert.notEqual(one.worktreePath, two.worktreePath);
  assert.notEqual(one.bindingPath, two.bindingPath);
  assert.notEqual(one.worktreeGitDir, two.worktreeGitDir);
  assert.equal(path.dirname(one.worktreePath), canonical(worktreeRoot));
  assert.equal(path.dirname(two.worktreePath), canonical(worktreeRoot));

  fs.writeFileSync(path.join(one.worktreePath, 'shared.txt'), 'one\n');
  fs.writeFileSync(path.join(two.worktreePath, 'shared.txt'), 'two\n');

  assert.equal(readText(path.join(one.worktreePath, 'shared.txt')), 'one\n');
  assert.equal(readText(path.join(two.worktreePath, 'shared.txt')), 'two\n');
  assert.equal(readText(path.join(repoA, 'shared.txt')), 'shared-base\n');
  assert.equal(git(repoA, ['status', '--porcelain', '--untracked-files=all']), '');
  assert.equal(git(one.worktreePath, ['rev-parse', 'HEAD']).trim(), commit);
  assert.equal(git(two.worktreePath, ['rev-parse', 'HEAD']).trim(), commit);
});

test('identically named files in two repositories stay isolated', (t) => {
  const root = tempRoot(t);
  const repoA = initRepo(path.join(root, 'repo-a'), { files: { 'shared.txt': 'alpha\n' } });
  const repoB = initRepo(path.join(root, 'repo-b'), { files: { 'shared.txt': 'beta\n' } });
  const commitA = commitAll(repoA, 'repo a');
  const commitB = commitAll(repoB, 'repo b');
  assert.notEqual(commitA, commitB);

  const scope = { profileId: 'shared-profile', taskId: 'shared-task' };
  const rootA = path.join(root, 'managed-a');
  const rootB = path.join(root, 'managed-b');

  const bindingA = bindWorktree({ repoRoot: repoA, worktreeRoot: rootA, ...scope });
  const bindingB = bindWorktree({ repoRoot: repoB, worktreeRoot: rootB, ...scope });

  assert.equal(readText(path.join(bindingA.worktreePath, 'shared.txt')), 'alpha\n');
  assert.equal(readText(path.join(bindingB.worktreePath, 'shared.txt')), 'beta\n');
  assert.notEqual(bindingA.worktreePath, bindingB.worktreePath);

  const snapshotBefore = worktreeSnapshot(bindingA.worktreePath);
  const bindingBefore = readWorktreeBinding(bindingA.bindingPath);

  // Same profile/task scope against repo B, reusing repo A's managed root.
  const error = expectBindingError(
    () => bindWorktree({ repoRoot: repoB, worktreeRoot: rootA, ...scope }),
    'BINDING_REPO_MISMATCH'
  );
  assert.equal(error.details.bound.repoRoot, canonical(repoA));
  assert.equal(error.details.requested.repoRoot, canonical(repoB));

  // Repo A's worktree and persisted binding are untouched.
  assert.deepEqual(worktreeSnapshot(bindingA.worktreePath), snapshotBefore);
  assert.deepEqual(readWorktreeBinding(bindingA.bindingPath), bindingBefore);
  assert.equal(readText(path.join(bindingA.worktreePath, 'shared.txt')), 'alpha\n');
});

// ---------------------------------------------------------------------------
// Fail-closed validation
// ---------------------------------------------------------------------------

test('repo-root and path validation fails closed with stable codes', (t) => {
  const root = tempRoot(t);
  const repoA = initRepo(path.join(root, 'repo-a'), { files: { 'shared.txt': 'x\n' } });
  commitAll(repoA, 'commit one');
  const worktreeRoot = path.join(root, 'managed');
  const base = { worktreeRoot, profileId: 'profile-1', taskId: 'task-1' };

  expectBindingError(
    () => bindWorktree({ ...base, repoRoot: path.join(root, 'does-not-exist') }),
    'REPO_ROOT_MISSING'
  );

  const plainDir = path.join(root, 'plain-dir');
  fs.mkdirSync(plainDir);
  expectBindingError(() => bindWorktree({ ...base, repoRoot: plainDir }), 'REPO_NOT_GIT');

  const subDir = path.join(repoA, 'subdir');
  fs.mkdirSync(subDir);
  fs.writeFileSync(path.join(subDir, 'file.txt'), 'sub\n');
  expectBindingError(() => bindWorktree({ ...base, repoRoot: subDir }), 'REPO_ROOT_NOT_TOP_LEVEL');

  const bareRepo = initRepo(path.join(root, 'bare.git'), { bare: true });
  expectBindingError(() => bindWorktree({ ...base, repoRoot: bareRepo }), 'REPO_BARE');

  expectBindingError(
    () => bindWorktree({ ...base, repoRoot: 'relative/repo' }),
    'REPO_ROOT_NOT_ABSOLUTE'
  );
  expectBindingError(
    () =>
      bindWorktree({
        repoRoot: repoA,
        worktreeRoot: 'relative-worktrees',
        profileId: 'profile-1',
        taskId: 'task-1',
      }),
    'WORKTREE_ROOT_NOT_ABSOLUTE'
  );

  // Every failure above happens before the managed root is created.
  assert.equal(fs.existsSync(worktreeRoot), false);
});

test('base reassignment guards reject conflicting pins', (t) => {
  const root = tempRoot(t);
  const repoA = initRepo(path.join(root, 'repo-a'), { files: { 'shared.txt': 'one\n' } });
  const commit1 = commitAll(repoA, 'commit one');
  git(repoA, ['tag', 'pin-one']);
  fs.writeFileSync(path.join(repoA, 'shared.txt'), 'two\n');
  const commit2 = commitAll(repoA, 'commit two');
  assert.notEqual(commit1, commit2);

  const options = {
    repoRoot: repoA,
    worktreeRoot: path.join(root, 'managed'),
    profileId: 'profile-1',
    taskId: 'task-1',
  };
  const first = bindWorktree({ ...options, baseRef: 'pin-one' });
  assert.equal(first.baseCommit, commit1);
  const bindingBefore = readWorktreeBinding(first.bindingPath);

  // Different explicit baseRef after binding.
  const refError = expectBindingError(
    () => bindWorktree({ ...options, baseRef: 'HEAD' }),
    'BINDING_BASE_MISMATCH'
  );
  assert.equal(refError.details.bound, 'pin-one');
  assert.equal(refError.details.requested, 'HEAD');

  // Explicit wrong baseCommit on a first bind for a fresh scope.
  const wrongCommit = 'a'.repeat(40);
  const freshOptions = { ...options, taskId: 'task-2' };
  const freshError = expectBindingError(
    () => bindWorktree({ ...freshOptions, baseRef: 'pin-one', baseCommit: wrongCommit }),
    'BASE_COMMIT_MISMATCH'
  );
  assert.equal(freshError.details.expectedBaseCommit, wrongCommit);
  assert.match(freshError.details.baseCommit, COMMIT_PATTERN);

  // Explicit wrong baseCommit after binding.
  const commitError = expectBindingError(
    () => bindWorktree({ ...options, baseCommit: wrongCommit }),
    'BINDING_BASE_MISMATCH'
  );
  assert.equal(commitError.details.bound, commit1);
  assert.equal(commitError.details.requested, wrongCommit);

  // Only the original binding was persisted; nothing else changed.
  const bindingDir = path.dirname(first.bindingPath);
  const jsonFiles = fs.readdirSync(bindingDir).filter((name) => name.endsWith('.json'));
  assert.deepEqual(jsonFiles, [path.basename(first.bindingPath)]);
  assert.deepEqual(readWorktreeBinding(first.bindingPath), bindingBefore);
  assert.equal(git(first.worktreePath, ['rev-parse', 'HEAD']).trim(), commit1);
  assert.equal(git(repoA, ['rev-parse', 'HEAD']).trim(), commit2);
});

test('a retargeted repository symlink is rejected as a repo mismatch', (t) => {
  const root = tempRoot(t);
  const repoA = initRepo(path.join(root, 'repo-a'), { files: { 'shared.txt': 'alpha\n' } });
  const repoB = initRepo(path.join(root, 'repo-b'), { files: { 'shared.txt': 'beta\n' } });
  commitAll(repoA, 'repo a');
  commitAll(repoB, 'repo b');

  const link = path.join(root, 'repo-link');
  if (!trySymlink(repoA, link)) {
    t.skip('symlink creation is unavailable on this platform');
    return;
  }

  const options = {
    repoRoot: link,
    worktreeRoot: path.join(root, 'managed'),
    profileId: 'profile-1',
    taskId: 'task-1',
  };
  const first = bindWorktree(options);
  assert.equal(first.repoRoot, canonical(repoA));
  assert.equal(readText(path.join(first.worktreePath, 'shared.txt')), 'alpha\n');
  const snapshotBefore = worktreeSnapshot(first.worktreePath);
  const bindingBefore = readWorktreeBinding(first.bindingPath);

  fs.unlinkSync(link);
  if (!trySymlink(repoB, link)) {
    t.skip('symlink recreation is unavailable on this platform');
    return;
  }

  const error = expectBindingError(() => bindWorktree(options), 'BINDING_REPO_MISMATCH');
  assert.equal(error.details.requested.repoRoot, canonical(repoB));
  assert.deepEqual(worktreeSnapshot(first.worktreePath), snapshotBefore);
  assert.deepEqual(readWorktreeBinding(first.bindingPath), bindingBefore);
  assert.equal(readText(path.join(first.worktreePath, 'shared.txt')), 'alpha\n');
});

test('a worktree root inside the repository is rejected before creation', (t) => {
  const root = tempRoot(t);
  const repoA = initRepo(path.join(root, 'repo-a'), { files: { 'shared.txt': 'x\n' } });
  commitAll(repoA, 'commit one');
  const entriesBefore = fs.readdirSync(repoA).sort();
  const insideRoot = path.join(repoA, 'managed-worktrees');

  const error = expectBindingError(
    () =>
      bindWorktree({
        repoRoot: repoA,
        worktreeRoot: insideRoot,
        profileId: 'profile-1',
        taskId: 'task-1',
      }),
    'WORKTREE_ROOT_INSIDE_REPO'
  );

  assert.equal(error.details.repoRoot, canonical(repoA));
  assert.equal(error.details.worktreeRoot, path.join(canonical(repoA), 'managed-worktrees'));
  assert.equal(fs.existsSync(insideRoot), false);
  assert.deepEqual(fs.readdirSync(repoA).sort(), entriesBefore);
});

// ---------------------------------------------------------------------------
// Occupied / missing / corrupt managed state
// ---------------------------------------------------------------------------

test('an occupied managed path without a binding is reported, not adopted', (t) => {
  const root = tempRoot(t);
  const repoA = initRepo(path.join(root, 'repo-a'), { files: { 'shared.txt': 'base\n' } });
  commitAll(repoA, 'commit one');
  const options = {
    repoRoot: repoA,
    worktreeRoot: path.join(root, 'managed'),
    profileId: 'profile-1',
    taskId: 'task-1',
  };

  const first = bindWorktree(options);
  const markerPath = path.join(first.worktreePath, 'marker.txt');
  fs.writeFileSync(markerPath, 'keep\n');
  const snapshotBefore = worktreeSnapshot(first.worktreePath);

  // Remove only the test-owned binding JSON; the worktree itself stays.
  fs.unlinkSync(first.bindingPath);
  assert.equal(fs.existsSync(first.bindingPath), false);

  const error = expectBindingError(() => bindWorktree(options), 'WORKTREE_PATH_OCCUPIED');
  assert.equal(error.details.path, first.worktreePath);
  assert.equal(error.details.isDirectory, true);

  assert.equal(readText(markerPath), 'keep\n');
  assert.deepEqual(worktreeSnapshot(first.worktreePath), snapshotBefore);
  // Fail-closed: no new binding was persisted and the scope lock was released.
  assert.equal(fs.existsSync(first.bindingPath), false);
  assert.equal(fs.existsSync(first.lockPath), false);
});

test('a symlinked managed worktree path is rejected and never deleted', (t) => {
  const root = tempRoot(t);
  const repoA = initRepo(path.join(root, 'repo-a'), { files: { 'shared.txt': 'base\n' } });
  commitAll(repoA, 'commit one');
  const options = {
    repoRoot: repoA,
    worktreeRoot: path.join(root, 'managed'),
    profileId: 'profile-1',
    taskId: 'task-1',
  };

  const first = bindWorktree(options);
  const outside = path.join(root, 'outside-dir');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'sentinel.txt'), 'sentinel\n');

  // Fixture setup: replace the managed worktree with a symlink elsewhere.
  fs.rmSync(first.worktreePath, { recursive: true, force: true });
  if (!trySymlink(outside, first.worktreePath)) {
    t.skip('symlink creation is unavailable on this platform');
    return;
  }

  const error = expectBindingError(() => bindWorktree(options), 'WORKTREE_PATH_SYMLINK');
  assert.equal(error.details.worktreePath, first.worktreePath);

  // Nothing was followed, deleted or rewritten.
  assert.equal(fs.lstatSync(first.worktreePath).isSymbolicLink(), true);
  assert.equal(readText(path.join(outside, 'sentinel.txt')), 'sentinel\n');
  assert.equal(readText(path.join(first.worktreePath, 'sentinel.txt')), 'sentinel\n');
});

test('a missing but Git-registered worktree is reported, never pruned', (t) => {
  const root = tempRoot(t);
  const repoA = initRepo(path.join(root, 'repo-a'), { files: { 'shared.txt': 'base\n' } });
  commitAll(repoA, 'commit one');
  const options = {
    repoRoot: repoA,
    worktreeRoot: path.join(root, 'managed'),
    profileId: 'profile-1',
    taskId: 'task-1',
  };

  const first = bindWorktree(options);
  const bindingBefore = readWorktreeBinding(first.bindingPath);
  assert.ok(listedWorktreePaths(repoA).includes(first.worktreePath));

  // Fixture setup: remove only the worktree directory; Git admin stays.
  fs.rmSync(first.worktreePath, { recursive: true, force: true });
  assert.equal(fs.existsSync(first.worktreePath), false);

  const error = expectBindingError(() => bindWorktree(options), 'WORKTREE_MISSING');
  assert.equal(error.details.worktreePath, first.worktreePath);
  assert.equal(fs.existsSync(first.worktreePath), false);
  assert.ok(
    listedWorktreePaths(repoA).includes(first.worktreePath),
    'the stale Git registration must survive'
  );
  assert.deepEqual(readWorktreeBinding(first.bindingPath), bindingBefore);
});

test('a corrupt binding file fails closed without repairing or deleting', (t) => {
  const root = tempRoot(t);
  const repoA = initRepo(path.join(root, 'repo-a'), { files: { 'shared.txt': 'base\n' } });
  commitAll(repoA, 'commit one');
  const options = {
    repoRoot: repoA,
    worktreeRoot: path.join(root, 'managed'),
    profileId: 'profile-1',
    taskId: 'task-1',
  };

  const first = bindWorktree(options);
  fs.writeFileSync(path.join(first.worktreePath, 'edited.txt'), 'edited\n');
  const snapshotBefore = worktreeSnapshot(first.worktreePath);
  const corrupt = '{ definitely not json\n';
  fs.writeFileSync(first.bindingPath, corrupt);

  const error = expectBindingError(() => bindWorktree(options), 'BINDING_INVALID');
  assert.equal(error.details.bindingPath, first.bindingPath);
  assert.equal(readText(first.bindingPath), corrupt);
  assert.deepEqual(worktreeSnapshot(first.worktreePath), snapshotBefore);
  assert.equal(readText(path.join(first.worktreePath, 'edited.txt')), 'edited\n');
});

test('a held scope lock reports busy and leaves the worktree alone', (t) => {
  const root = tempRoot(t);
  const repoA = initRepo(path.join(root, 'repo-a'), { files: { 'shared.txt': 'base\n' } });
  commitAll(repoA, 'commit one');
  const options = {
    repoRoot: repoA,
    worktreeRoot: path.join(root, 'managed'),
    profileId: 'profile-1',
    taskId: 'task-1',
  };

  const first = bindWorktree(options);
  fs.writeFileSync(path.join(first.worktreePath, 'edited.txt'), 'edited\n');
  const snapshotBefore = worktreeSnapshot(first.worktreePath);
  const owner = { pid: process.pid, startedAt: new Date().toISOString() };
  fs.writeFileSync(first.lockPath, `${JSON.stringify(owner)}\n`);

  const error = expectBindingError(() => bindWorktree(options), 'WORKTREE_BUSY');
  assert.equal(error.details.lockPath, first.lockPath);
  assert.deepEqual(error.details.owner, owner);
  // The helper must not steal or delete a lock it did not create.
  assert.equal(fs.existsSync(first.lockPath), true);
  assert.deepEqual(worktreeSnapshot(first.worktreePath), snapshotBefore);
  assert.equal(readText(path.join(first.worktreePath, 'edited.txt')), 'edited\n');

  fs.unlinkSync(first.lockPath);
  const second = bindWorktree(options);
  assert.equal(second.reused, true);
  assert.equal(second.headCommit, first.baseCommit);
  assert.equal(readText(path.join(second.worktreePath, 'edited.txt')), 'edited\n');
});

// ---------------------------------------------------------------------------
// Recovery and runner injection
// ---------------------------------------------------------------------------

test('a creating binding is recovered and adopted without losing edits', (t) => {
  const root = tempRoot(t);
  const repoA = initRepo(path.join(root, 'repo-a'), { files: { 'shared.txt': 'base\n' } });
  commitAll(repoA, 'commit one');
  const options = {
    repoRoot: repoA,
    worktreeRoot: path.join(root, 'managed'),
    profileId: 'profile-1',
    taskId: 'task-1',
  };

  const first = bindWorktree(options);
  fs.writeFileSync(path.join(first.worktreePath, 'edited.txt'), 'edited\n');
  fs.writeFileSync(path.join(first.worktreePath, 'untracked.txt'), 'untracked\n');

  // Simulate a crash between `creating` persistence and activation.
  const record = readWorktreeBinding(first.bindingPath);
  record.state = 'creating';
  record.worktreeGitDir = null;
  record.updatedAt = new Date().toISOString();
  fs.writeFileSync(first.bindingPath, `${JSON.stringify(record, null, 2)}\n`);
  assert.equal(readWorktreeBinding(first.bindingPath).state, 'creating');

  const second = bindWorktree(options);

  assert.equal(second.recovered, true);
  assert.equal(second.reused, false);
  assert.equal(second.created, false);
  assert.equal(second.worktreePath, first.worktreePath);
  assert.equal(second.baseCommit, first.baseCommit);
  assert.equal(second.headCommit, first.baseCommit);
  assert.equal(second.binding.state, 'active');
  assert.equal(second.binding.worktreeGitDir, first.worktreeGitDir);
  assert.equal(readText(path.join(second.worktreePath, 'edited.txt')), 'edited\n');
  assert.equal(readText(path.join(second.worktreePath, 'untracked.txt')), 'untracked\n');
  assert.deepEqual(readWorktreeBinding(second.bindingPath), second.binding);
});

test('the injected Git runner receives argv arrays with absolute cwd', (t) => {
  const root = tempRoot(t);
  const repoA = initRepo(path.join(root, 'repo-a'), { files: { 'shared.txt': 'base\n' } });
  commitAll(repoA, 'commit one');

  const calls = [];
  const runner = (...params) => {
    const [args, context] = params;
    calls.push({
      argCount: params.length,
      args: Array.isArray(args) ? [...args] : args,
      cwd: context && context.cwd,
      env: context && context.env ? { ...context.env } : null,
    });
    // Compose with the exported default runner: argv-only, no shell.
    return spawnSyncGitRunner(args, context);
  };

  const result = bindWorktree({
    repoRoot: repoA,
    worktreeRoot: path.join(root, 'managed'),
    profileId: 'profile-1',
    taskId: 'task-1',
    gitRunner: runner,
  });
  assert.equal(result.created, true);
  assert.ok(calls.length > 0);

  for (const call of calls) {
    assert.equal(call.argCount, 2, 'gitRunner must be called as (args, context)');
    assert.ok(Array.isArray(call.args), 'git args must be an argv array, not a shell string');
    assert.ok(call.args.length > 0);
    for (const arg of call.args) {
      assert.equal(typeof arg, 'string');
      assert.ok(arg.length > 0);
      assert.equal(arg.includes('\0'), false);
      assert.equal(/[\r\n]/.test(arg), false);
    }
    assert.equal(typeof call.cwd, 'string');
    assert.equal(path.isAbsolute(call.cwd), true);
    assert.ok(call.env && typeof call.env === 'object');
    assert.equal(Object.prototype.hasOwnProperty.call(call.env, 'GIT_DIR'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(call.env, 'GIT_WORK_TREE'), false);
  }

  const addCall = calls.find((call) => call.args[0] === 'worktree' && call.args[1] === 'add');
  assert.ok(addCall, 'expected git worktree add to be invoked');
  assert.equal(addCall.args[2], '--detach');
  assert.equal(addCall.args[3], '--');
  assert.equal(addCall.args[4], result.worktreePath);
  assert.equal(addCall.args[5], result.baseCommit);
  assert.equal(addCall.cwd, result.repoRoot);

  const pinCall = calls.find(
    (call) => call.args[0] === 'rev-parse' && call.args[1] === '--verify'
  );
  assert.ok(pinCall);
  assert.deepEqual(pinCall.args, [
    'rev-parse',
    '--verify',
    '--end-of-options',
    'HEAD^{commit}',
  ]);

  // No invocation passed one concatenated command line to a shell.
  assert.equal(calls.some((call) => typeof call.args === 'string'), false);
  assert.equal(
    calls.some((call) => call.args.some((arg) => /^git\s+/.test(arg))),
    false
  );
  assert.equal(typeof spawnSyncGitRunner, 'function');
});

// ---------------------------------------------------------------------------
// Option surface
// ---------------------------------------------------------------------------

test('unknown options fail closed with a typed error', (t) => {
  const root = tempRoot(t);
  const repoA = initRepo(path.join(root, 'repo-a'), { files: { 'shared.txt': 'x\n' } });
  commitAll(repoA, 'commit one');
  const worktreeRoot = path.join(root, 'managed');

  const error = expectBindingError(
    () =>
      bindWorktree({
        repoRoot: repoA,
        worktreeRoot,
        profileId: 'profile-1',
        taskId: 'task-1',
        extraOption: true,
      }),
    'INVALID_OPTIONS'
  );
  assert.match(error.message, /unknown option/);
  assert.equal(fs.existsSync(worktreeRoot), false);

  assert.equal(Object.isFrozen(WORKTREE_BINDING_ERROR_CODES), true);
  for (const code of ['INVALID_OPTIONS', 'BINDING_REPO_MISMATCH', 'WORKTREE_BUSY']) {
    assert.equal(WORKTREE_BINDING_ERROR_CODES[code], code);
  }
});
