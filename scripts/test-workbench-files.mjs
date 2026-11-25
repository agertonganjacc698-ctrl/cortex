import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createWorkbenchPage,
  readWorkbenchPage,
  saveWorkbenchPage,
  searchWorkbenchFiles,
} from '../server/workbench-files.mjs';

const PAGE_DIR = '工作台页面';
const tempDirs = [];

async function tempDir() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cortex-workbench-files-'));
  tempDirs.push(directory);
  return directory;
}

async function writeFile(file, content = '') {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content, 'utf8');
}

function git(cwd, args) {
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_OPTIONAL_LOCKS: '0',
  };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[key];
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function gitAvailable() {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

test.after(async () => {
  for (const directory of tempDirs) {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('searches tracked and untracked files in a space-containing subdirectory root', {
  skip: !gitAvailable(),
}, async () => {
  const base = await tempDir();
  const repo = path.join(base, 'repo with spaces');
  const nested = path.join(repo, 'nested dir');
  await writeFile(path.join(repo, 'src', 'Alpha Notes.md'), '# Alpha\n');
  await writeFile(path.join(repo, 'src', 'alpha-helper.mjs'), 'export {};\n');
  await writeFile(path.join(repo, '.gitignore'), 'ignored/\n');
  await writeFile(path.join(repo, 'ignored', 'alpha-hidden.md'), '# hidden\n');
  await writeFile(path.join(nested, 'local alpha.md'), '# local\n');
  await writeFile(path.join(repo, 'nested-other alpha.md'), '# outside nested root\n');
  git(repo, ['init', '-q']);
  git(repo, ['add', '-A']);
  await writeFile(path.join(repo, 'docs with spaces', 'alpha plan.md'), '# untracked\n');

  const all = await searchWorkbenchFiles(repo, 'alpha');
  assert.equal(all.truncated, false);
  assert.deepEqual(all.files.map((file) => file.path), [
    'src/Alpha Notes.md',
    'src/alpha-helper.mjs',
    'docs with spaces/alpha plan.md',
    'nested-other alpha.md',
    'nested dir/local alpha.md',
  ]);
  assert.ok(all.files.every((file) => file.name && !file.path.startsWith('/')));

  const local = await searchWorkbenchFiles(nested, 'alpha');
  assert.deepEqual(local.files, [{ path: 'local alpha.md', name: 'local alpha.md' }]);
});

test('caps ranked results and reports truncation', { skip: !gitAvailable() }, async () => {
  const root = await tempDir();
  git(root, ['init', '-q']);
  await Promise.all(Array.from({ length: 35 }, (_, index) => (
    writeFile(path.join(root, 'many', `item-${String(index).padStart(2, '0')}.md`), '# item\n')
  )));
  const result = await searchWorkbenchFiles(root, 'item-');
  assert.equal(result.files.length, 30);
  assert.equal(result.truncated, true);
  assert.equal(new Set(result.files.map((file) => file.path)).size, 30);
});

test('fallback skips internal/build dirs and symlinks, and honors abort', async () => {
  const base = await tempDir();
  const root = path.join(base, 'fallback root');
  const outside = path.join(base, 'outside');
  await writeFile(path.join(root, 'src', 'plain note.md'), '# plain\n');
  for (const skipped of ['.cortex', 'node_modules', 'build', 'virtual']) {
    await writeFile(path.join(root, skipped, 'plain hidden.md'), '# hidden\n');
  }
  await writeFile(path.join(outside, 'secret.md'), '# secret\n');
  await fs.mkdir(path.join(root, 'linked dir'), { recursive: true });
  await fs.symlink(outside, path.join(root, 'linked dir', 'escape'));
  await fs.symlink(path.join(outside, 'secret.md'), path.join(root, 'linked file.md'));

  const visible = await searchWorkbenchFiles(root, 'plain');
  assert.deepEqual(visible.files, [{ path: 'src/plain note.md', name: 'plain note.md' }]);
  assert.deepEqual((await searchWorkbenchFiles(root, 'secret')).files, []);

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    searchWorkbenchFiles(root, 'plain', { signal: controller.signal }),
    (error) => error.name === 'AbortError',
  );
});

test('creates pages without clobbering and detects revision conflicts', async () => {
  const root = await tempDir();
  const first = await createWorkbenchPage(root, '会议记录');
  const second = await createWorkbenchPage(root, '会议记录');
  assert.equal(first.path, `${PAGE_DIR}/会议记录.md`);
  assert.equal(second.path, `${PAGE_DIR}/会议记录 2.md`);
  assert.notEqual(first.path, second.path);
  assert.equal(first.title, '会议记录');

  const loaded = await readWorkbenchPage(root, first.path);
  assert.equal(loaded.content, '# 会议记录\n\n');
  const content = '# 会议记录\n\n更新后的内容\n';
  const saved = await saveWorkbenchPage(root, first.path, {
    content, revision: loaded.revision,
  });
  assert.equal(saved.content, content);
  assert.equal(saved.title, '会议记录');
  assert.notEqual(saved.revision, loaded.revision);
  assert.equal((await readWorkbenchPage(root, second.path)).content, '# 会议记录\n\n');

  await assert.rejects(
    saveWorkbenchPage(root, first.path, { content: '# stale\n', revision: loaded.revision }),
    (error) => error.status === 409 && /其他修改/.test(error.message),
  );
  assert.equal((await readWorkbenchPage(root, first.path)).content, content);
});

test('rejects page traversal, oversized content, and symlinked pages', async () => {
  const base = await tempDir();
  const root = path.join(base, 'safe root');
  await fs.mkdir(root);
  const page = await createWorkbenchPage(root, '安全页面');
  await assert.rejects(readWorkbenchPage(root, '../outside.md'), (error) => error.status === 400);
  await assert.rejects(
    saveWorkbenchPage(root, page.path, { content: 'x'.repeat(256 * 1024 + 1), revision: page.revision }),
    (error) => error.status === 413,
  );

  const outside = path.join(base, 'outside.md');
  await writeFile(outside, '# outside\n');
  await fs.unlink(path.join(root, page.path));
  await fs.symlink(outside, path.join(root, page.path));
  await assert.rejects(
    readWorkbenchPage(root, page.path),
    (error) => error.status === 403 && /符号链接/.test(error.message),
  );

  const directoryRoot = path.join(base, 'page dir symlink');
  await fs.mkdir(directoryRoot);
  await fs.symlink(path.dirname(outside), path.join(directoryRoot, PAGE_DIR));
  await assert.rejects(
    readWorkbenchPage(directoryRoot, `${PAGE_DIR}/outside.md`),
    (error) => error.status === 403 && /符号链接/.test(error.message),
  );
});
