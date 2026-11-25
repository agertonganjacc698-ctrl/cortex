import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  sha256File,
  verifySha256,
  parseIntegrity,
  verifyIntegrity,
  loadLock,
  assertCatalogDataDir,
  publishPathRollbackSafe,
  inspectSupportPackage,
  resolveSupportPackage,
  SUPPORT_PACKAGES,
  RPC_SMOKE_COMMAND,
} from '../build-cortex-runtime.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const CORTEX_RUNTIME_DIR = path.join(REPO_ROOT, 'scripts', 'cortex-runtime');
const LOCK_PATH = path.join(CORTEX_RUNTIME_DIR, 'lock.json');
const PATCH_PATH = path.join(CORTEX_RUNTIME_DIR, 'engine.patch');
const BUILD_SCRIPT = path.join(REPO_ROOT, 'scripts', 'build-cortex-runtime.mjs');

const PINNED_PATCH_SHA256 =
  '88ec472c5b81ce0aeeeba5350fbc27b7a2e60585ccbce90aea160c98a3728d9e';

const EXPECTED_LOCK = {
  source: {
    commit: 'c1d4b0ac3e35dc4eb1c5d00d90bf54003cf517c0',
    url: 'https://codeload.github.com/earendil-works/pi/tar.gz/c1d4b0ac3e35dc4eb1c5d00d90bf54003cf517c0',
    sha256: 'a9d0405d286359555ce6bb6bc546c901fb9ba9d0e19d75b27dbb71ce0e425f0d',
  },
  patch: {
    path: 'scripts/cortex-runtime/engine.patch',
    sha256: PINNED_PATCH_SHA256,
  },
  catalog: {
    url: 'https://registry.npmjs.org/@earendil-works/pi-ai/-/pi-ai-1.5.2.tgz',
    integrity:
      'sha512-2tWPSnV3qzfiDIY3aWluBag3vC++Vs+VsXt/UquSU5onPMohPih72FUhIhaqmDdMYubOgB3Byl9uF4Vk40JLvQ==',
  },
};

function tempDir(t, prefix = 'cortex-runtime-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  });
  return dir;
}

function listNames(dir) {
  return fs.readdirSync(dir).sort();
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function sha512Integrity(bytes) {
  return `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
}

// Every file and directory below root, as relative paths. Used to prove that a
// failed build or a publish left no output and no staging residue behind.
function collectEntries(root) {
  const entries = [];
  if (!fs.existsSync(root)) return entries;
  if (!fs.statSync(root).isDirectory()) return ['.'];

  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      entries.push(path.relative(root, fullPath));
      if (entry.isDirectory()) walk(fullPath);
    }
  };

  walk(root);
  return entries.sort();
}

// ---------------------------------------------------------------------------
// a) lock.json pins the exact source, patch, and catalog inputs
// ---------------------------------------------------------------------------

test('lock.json pins the exact source, patch, and catalog inputs', () => {
  const lock = JSON.parse(fs.readFileSync(LOCK_PATH, 'utf8'));
  assert.deepEqual(lock, EXPECTED_LOCK);

  // The default-path loader must resolve the real lock and agree with it.
  assert.deepEqual(loadLock(), EXPECTED_LOCK);

  assert.equal(lock.patch.path, path.relative(REPO_ROOT, PATCH_PATH));
  assert.ok(fs.statSync(PATCH_PATH).isFile());

  // Hash the real patch independently of the implementation under test.
  const actualPatchSha256 = sha256Hex(fs.readFileSync(PATCH_PATH));
  assert.equal(actualPatchSha256, PINNED_PATCH_SHA256);
  assert.equal(actualPatchSha256, lock.patch.sha256);
  assert.equal(sha256File(PATCH_PATH), PINNED_PATCH_SHA256);
});

test('context overlay is pinned and malformed overlays fail closed', (t) => {
  const lock = loadLock(path.join(CORTEX_RUNTIME_DIR, 'context-lock.json'));
  assert.deepEqual({ source: lock.source, patch: lock.patch, catalog: lock.catalog }, EXPECTED_LOCK);
  assert.equal(sha256File(path.join(REPO_ROOT, lock.overlay.path)), lock.overlay.sha256);
  const file = path.join(tempDir(t), 'lock.json');
  for (const overlay of [null, {}, { ...lock.overlay, path: '../outside' }, { ...lock.overlay, sha256: 'bad' }, { ...lock.overlay, extra: true }]) {
    fs.writeFileSync(file, JSON.stringify({ ...lock, overlay }));
    assert.throws(() => loadLock(file));
  }
});

// ---------------------------------------------------------------------------
// b) sha256File / verifySha256
// ---------------------------------------------------------------------------

test('sha256File and verifySha256 accept known bytes and fail closed', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'hello.bin');
  fs.writeFileSync(file, 'hello');

  const knownSha256 =
    '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824';

  assert.equal(sha256File(file), knownSha256);
  assert.match(sha256File(file), /^[0-9a-f]{64}$/);
  assert.doesNotThrow(() => verifySha256(file, knownSha256));

  assert.throws(() => verifySha256(file, '0'.repeat(64)));

  const missing = path.join(dir, 'missing.bin');
  assert.throws(() => sha256File(missing));
  assert.throws(() => verifySha256(missing, knownSha256));
});

// ---------------------------------------------------------------------------
// c) parseIntegrity / verifyIntegrity
// ---------------------------------------------------------------------------

test('integrity parsing and verification accept only a matching sha512', (t) => {
  const dir = tempDir(t);
  const payload = Buffer.from('cortex pi runtime integrity payload\n');
  const file = path.join(dir, 'payload.bin');
  fs.writeFileSync(file, payload);

  const expectedDigest = createHash('sha512').update(payload).digest();
  const integrity = `sha512-${expectedDigest.toString('base64')}`;

  const parsed = parseIntegrity(integrity);
  assert.equal(parsed.algorithm, 'sha512');
  assert.ok(Buffer.isBuffer(parsed.digest));
  assert.ok(parsed.digest.equals(expectedDigest));

  assert.doesNotThrow(() => verifyIntegrity(file, integrity));

  const wrongIntegrity = sha512Integrity(Buffer.from('some other payload\n'));
  assert.throws(() => verifyIntegrity(file, wrongIntegrity));

  for (const algorithm of ['sha256', 'sha1']) {
    const nonSha512 = `${algorithm}-${createHash(algorithm)
      .update(payload)
      .digest('base64')}`;
    assert.throws(() => parseIntegrity(nonSha512));
    assert.throws(() => verifyIntegrity(file, nonSha512));
  }

  assert.throws(() =>
    verifyIntegrity(path.join(dir, 'missing.bin'), integrity)
  );
});

// ---------------------------------------------------------------------------
// d) loadLock schema validation
// ---------------------------------------------------------------------------

test('loadLock validates the exact schema and formats fail-closed', (t) => {
  const dir = tempDir(t);

  const validPath = path.join(dir, 'valid-lock.json');
  fs.writeFileSync(validPath, `${JSON.stringify(EXPECTED_LOCK, null, 2)}\n`);
  assert.deepEqual(loadLock(validPath), EXPECTED_LOCK);

  const cases = [
    {
      name: 'malformed JSON',
      raw: '{"source": ',
    },
    {
      name: 'missing source',
      mutate(lock) {
        delete lock.source;
      },
    },
    {
      name: 'missing patch path',
      mutate(lock) {
        delete lock.patch.path;
      },
    },
    {
      name: 'bad source sha256',
      mutate(lock) {
        lock.source.sha256 = 'not-a-sha256';
      },
    },
    {
      name: 'short patch sha256',
      mutate(lock) {
        lock.patch.sha256 = 'abc123';
      },
    },
    {
      name: 'unknown top-level key',
      mutate(lock) {
        lock.extra = true;
      },
    },
    {
      name: 'unknown nested key',
      mutate(lock) {
        lock.source.extra = true;
      },
    },
    {
      name: 'bad catalog integrity',
      mutate(lock) {
        lock.catalog.integrity = 'sha512-not_base64!';
      },
    },
    {
      name: 'wrong field type',
      mutate(lock) {
        lock.source.commit = 123;
      },
    },
  ];

  for (const [index, item] of cases.entries()) {
    let body;
    if (item.raw !== undefined) {
      body = item.raw;
    } else {
      const clone = structuredClone(EXPECTED_LOCK);
      item.mutate(clone);
      body = `${JSON.stringify(clone, null, 2)}\n`;
    }

    const lockPath = path.join(dir, `case-${index}.json`);
    fs.writeFileSync(lockPath, body);
    assert.throws(
      () => loadLock(lockPath),
      Error,
      `loadLock accepted ${item.name}`
    );
  }
});

// ---------------------------------------------------------------------------
// e) assertCatalogDataDir
// ---------------------------------------------------------------------------

test('assertCatalogDataDir rejects missing, non-directory, and empty directories', (t) => {
  const root = tempDir(t);

  assert.throws(() => assertCatalogDataDir(path.join(root, 'missing')));

  const notADirectory = path.join(root, 'not-a-dir.txt');
  fs.writeFileSync(notADirectory, 'not a directory');
  assert.throws(() => assertCatalogDataDir(notADirectory));

  const emptyDir = path.join(root, 'empty');
  fs.mkdirSync(emptyDir);
  assert.throws(() => assertCatalogDataDir(emptyDir));

  const populatedDir = path.join(root, 'populated');
  fs.mkdirSync(populatedDir);
  fs.writeFileSync(path.join(populatedDir, 'catalog.json'), '{"models":[]}\n');
  assert.doesNotThrow(() => assertCatalogDataDir(populatedDir));
});

// ---------------------------------------------------------------------------
// f) publishPathRollbackSafe
// ---------------------------------------------------------------------------

test('publishPathRollbackSafe publishes directories and files with no staging residue', (t) => {
  const root = tempDir(t);

  const sourceDir = path.join(root, 'source-dir');
  fs.mkdirSync(path.join(sourceDir, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(sourceDir, 'engine.mjs'), 'export const engine = 1;\n');
  fs.writeFileSync(path.join(sourceDir, 'nested', 'data.txt'), 'nested data\n');

  const publishedDir = path.join(root, 'published-dir');
  publishPathRollbackSafe(sourceDir, publishedDir);
  assert.equal(
    fs.readFileSync(path.join(publishedDir, 'engine.mjs'), 'utf8'),
    'export const engine = 1;\n'
  );
  assert.equal(
    fs.readFileSync(path.join(publishedDir, 'nested', 'data.txt'), 'utf8'),
    'nested data\n'
  );
  assert.deepEqual(listNames(root), ['published-dir', 'source-dir']);

  // Replacing an existing directory must not leave any of its old contents.
  const replacedDir = path.join(root, 'replaced-dir');
  fs.mkdirSync(replacedDir);
  fs.writeFileSync(path.join(replacedDir, 'stale.txt'), 'stale\n');
  publishPathRollbackSafe(sourceDir, replacedDir);
  assert.equal(fs.existsSync(path.join(replacedDir, 'stale.txt')), false);
  assert.equal(
    fs.readFileSync(path.join(replacedDir, 'nested', 'data.txt'), 'utf8'),
    'nested data\n'
  );
  assert.deepEqual(listNames(root), [
    'published-dir',
    'replaced-dir',
    'source-dir',
  ]);

  const sourceFile = path.join(root, 'source.bin');
  const sourceBytes = Buffer.from([0, 1, 2, 3, 255, 254]);
  fs.writeFileSync(sourceFile, sourceBytes);

  const publishedFile = path.join(root, 'published.bin');
  publishPathRollbackSafe(sourceFile, publishedFile);
  assert.ok(fs.readFileSync(publishedFile).equals(sourceBytes));

  const replacedFile = path.join(root, 'replaced.bin');
  fs.writeFileSync(replacedFile, 'old contents');
  publishPathRollbackSafe(sourceFile, replacedFile);
  assert.ok(fs.readFileSync(replacedFile).equals(sourceBytes));

  const expectedNames = [
    'published-dir',
    'published.bin',
    'replaced-dir',
    'replaced.bin',
    'source-dir',
    'source.bin',
  ];
  assert.deepEqual(listNames(root), expectedNames);

  // A missing source must fail closed and create nothing.
  const missingSource = path.join(root, 'missing-source');
  const shouldNotExist = path.join(root, 'missing-target');
  assert.throws(() => publishPathRollbackSafe(missingSource, shouldNotExist));
  assert.equal(fs.existsSync(shouldNotExist), false);
  assert.deepEqual(listNames(root), expectedNames);
});

// ---------------------------------------------------------------------------
// g) runtime support packages jiti/typebox
// ---------------------------------------------------------------------------

test('inspectSupportPackage and resolveSupportPackage only accept jiti/typebox trees', (t) => {
  const sourceRoot = tempDir(t);
  const modules = path.join(sourceRoot, 'node_modules');
  const jitiDir = path.join(modules, 'jiti');
  fs.mkdirSync(jitiDir, { recursive: true });
  fs.writeFileSync(
    path.join(jitiDir, 'package.json'),
    JSON.stringify({ name: 'jiti', version: '2.6.1', main: 'lib/jiti.cjs' })
  );
  fs.writeFileSync(path.join(jitiDir, 'LICENSE'), 'MIT\n');
  fs.mkdirSync(path.join(jitiDir, 'lib'));
  fs.writeFileSync(path.join(jitiDir, 'lib', 'jiti.cjs'), 'module.exports = {};\n');

  const found = resolveSupportPackage(sourceRoot, 'jiti');
  assert.equal(found.name, 'jiti');
  assert.equal(found.version, '2.6.1');
  assert.equal(found.license, 'LICENSE');
  assert.equal(found.dir, fs.realpathSync(jitiDir));

  const info = inspectSupportPackage(jitiDir, 'jiti');
  assert.equal(info.fileCount, found.fileCount);
  assert.throws(() => inspectSupportPackage(jitiDir, 'typebox'));
  assert.throws(() => inspectSupportPackage(path.join(sourceRoot, 'missing'), 'jiti'));
  assert.throws(() => resolveSupportPackage(sourceRoot, 'typebox'));

  assert.deepEqual(SUPPORT_PACKAGES, ['jiti', 'typebox']);
  assert.match(RPC_SMOKE_COMMAND, /^cortex-runtime-smoke$/);
});

// ---------------------------------------------------------------------------
// h) CLI fail-closed offline behavior
// ---------------------------------------------------------------------------

test('CLI fails closed offline when archives are missing and creates no output', (t) => {
  const dir = tempDir(t);
  const outDir = path.join(dir, 'out');

  const result = spawnSync(
    process.execPath,
    [
      BUILD_SCRIPT,
      '--offline',
      '--source-archive',
      path.join(dir, 'missing-source.tar.gz'),
      '--catalog-archive',
      path.join(dir, 'missing-catalog.tgz'),
      '--out-dir',
      outDir,
    ],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 60_000,
    }
  );

  assert.ifError(result.error);
  assert.notEqual(
    result.status,
    0,
    `expected a non-zero exit, got ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`
  );
  assert.deepEqual(collectEntries(outDir), []);
});
