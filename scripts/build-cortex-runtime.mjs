#!/usr/bin/env node
/**
 * Build the pinned "ordinary" Cortex runtime based on Pi from verified, versioned inputs.
 *
 * Inputs are pinned in scripts/cortex-runtime/lock.json:
 *   - upstream Pi source tar.gz (sha256)
 *   - scripts/cortex-runtime/engine.patch (sha256)
 *   - @earendil-works/pi-ai npm tarball (sha512 SRI)
 *
 * The build always starts from a fresh os.tmpdir() tree, verifies every hash
 * before use, extracts the catalog's dist/providers/data into packages/ai,
 * applies the approved patch with `git apply`, then runs
 * `npm ci --ignore-scripts` and `npm run build:offline`. Only after the RPC
 * bundle is complete and a real get_commands RPC smoke test with a TypeScript
 * extension passes, it is published rollback-safely to
 * runtime/packages/coding-agent/dist/bundle.
 *
 * Also stages the verified source archive's top-level LICENSE verbatim at
 * <out-dir>/LICENSE, plus the fresh npm ci's jiti and typebox packages under
 * <out-dir>/node_modules so downstream packaging can ship the extension loader
 * and extension schema runtime.
 *
 * Short usage:
 *   node scripts/build-cortex-runtime.mjs [--offline] [--cache-dir DIR]
 *     [--source-archive FILE] [--catalog-archive FILE]
 *     [--out-dir DIR] [--lock FILE] [--keep]
 *
 * See scripts/cortex-runtime/README.md for details.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const REPO_ROOT = path.resolve(HERE, '..');
export const DEFAULT_LOCK_PATH = path.join(REPO_ROOT, 'scripts', 'cortex-runtime', 'lock.json');
export const DEFAULT_CACHE_DIR = path.join(REPO_ROOT, '.cache', 'cortex-runtime');
export const DEFAULT_OUT_DIR = path.join(REPO_ROOT, 'runtime');
export const RPC_BUNDLE_REL = path.join('packages', 'coding-agent', 'dist', 'bundle');
export const RPC_ENTRY_REL = path.join(RPC_BUNDLE_REL, 'rpc-entry.js');
export const CATALOG_DATA_REL = path.join('packages', 'ai', 'src', 'providers', 'data');
// Runtime support packages that downstream packaging copies from the output
// root into the app's core node_modules. Only these two are staged.
export const SUPPORT_PACKAGES = ['jiti', 'typebox'];
export const RPC_SMOKE_COMMAND = 'cortex-runtime-smoke';

const SHA256_RE = /^[0-9a-f]{64}$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;
const INTEGRITY_RE = /^sha512-([A-Za-z0-9+/]+={0,2})$/;
const DOWNLOAD_TIMEOUT_MS = 300_000;

export class BuildError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BuildError';
  }
}

function fail(message) {
  throw new BuildError(message);
}

function log(message) {
  console.log(`[cortex-runtime] ${message}`);
}

function assertObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(`${label} must be an object`);
  }
}

function assertExactKeys(value, expectedKeys, label) {
  const actual = Object.keys(value);
  const missing = expectedKeys.filter((key) => !actual.includes(key));
  const extra = actual.filter((key) => !expectedKeys.includes(key));
  if (missing.length || extra.length) {
    const parts = [];
    if (missing.length) parts.push(`missing ${missing.join(', ')}`);
    if (extra.length) parts.push(`unexpected ${extra.join(', ')}`);
    fail(`${label} has invalid keys (${parts.join('; ')})`);
  }
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    fail(`${label} must be a non-empty string`);
  }
  if (value.includes('\0')) {
    fail(`${label} must not contain NUL bytes`);
  }
  return value;
}

function assertSha256(value, label) {
  if (typeof value !== 'string' || !SHA256_RE.test(value)) {
    fail(`${label} must be a lowercase 64-character sha256 hex digest`);
  }
  return value;
}

function assertPinnedUrl(value, label) {
  const text = assertNonEmptyString(value, label);
  let url;
  try {
    url = new URL(text);
  } catch {
    fail(`${label} must be an absolute URL`);
  }
  if (url.protocol !== 'https:') {
    fail(`${label} must use https`);
  }
  return text;
}

function assertSafeRelativePath(value, label) {
  const text = assertNonEmptyString(value, label);
  if (path.isAbsolute(text) || /^[A-Za-z]:/.test(text)) {
    fail(`${label} must be a relative path`);
  }
  const segments = text.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0 || segments.some((segment) => segment === '.' || segment === '..')) {
    fail(`${label} must stay inside the repository`);
  }
  return text;
}

function isPathInside(parent, child) {
  const relative = path.relative(parent, child);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function pathExists(target) {
  try {
    fs.lstatSync(target);
    return true;
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    throw error;
  }
}

function readFileOrFail(filePath, label) {
  try {
    return fs.readFileSync(filePath);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      fail(`${label} not found: ${filePath}`);
    }
    fail(`cannot read ${label} (${filePath}): ${error.message}`);
  }
}

function assertFile(filePath, label) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (error) {
    if (error && error.code === 'ENOENT') fail(`${label} missing: ${filePath}`);
    fail(`cannot stat ${label} (${filePath}): ${error.message}`);
  }
  if (!stat.isFile()) fail(`${label} is not a regular file: ${filePath}`);
  return stat;
}

function assertDirectory(dirPath, label) {
  let stat;
  try {
    stat = fs.statSync(dirPath);
  } catch (error) {
    if (error && error.code === 'ENOENT') fail(`${label} missing: ${dirPath}`);
    fail(`cannot stat ${label} (${dirPath}): ${error.message}`);
  }
  if (!stat.isDirectory()) fail(`${label} is not a directory: ${dirPath}`);
  return stat;
}

function countRegularFiles(dirPath) {
  let count = 0;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) count += 1;
    }
  };
  walk(dirPath);
  return count;
}

/** Lowercase sha256 hex digest of a file. Throws BuildError if unreadable. */
export function sha256File(filePath) {
  const data = readFileOrFail(filePath, 'file');
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** Fail closed unless filePath has exactly expectedHex (lowercase sha256). */
export function verifySha256(filePath, expectedHex, label = 'file') {
  assertSha256(expectedHex, `${label} expected sha256`);
  const actual = sha256File(filePath);
  if (actual !== expectedHex) {
    fail(`${label} sha256 mismatch: expected ${expectedHex}, got ${actual} (${filePath})`);
  }
  return actual;
}

/**
 * Parse an SRI string. Only sha512 is accepted, and the digest must be the
 * full 64-byte sha512 value.
 */
export function parseIntegrity(integrity) {
  if (typeof integrity !== 'string') {
    fail('integrity must be a string');
  }
  const match = INTEGRITY_RE.exec(integrity);
  if (!match) {
    fail('integrity must use the sha512-<base64> form');
  }
  const digest = Buffer.from(match[1], 'base64');
  if (digest.length !== 64) {
    fail('integrity does not contain a full sha512 digest');
  }
  return { algorithm: 'sha512', digest };
}

/** Verify an npm SRI string (sha512) against a file's bytes. */
export function verifyIntegrity(filePath, integrity) {
  const { algorithm, digest } = parseIntegrity(integrity);
  const data = readFileOrFail(filePath, 'file');
  const actual = crypto.createHash(algorithm).update(data).digest();
  if (actual.length !== digest.length || !crypto.timingSafeEqual(actual, digest)) {
    fail(
      `catalog integrity mismatch: expected sha512-${digest.toString('base64')}, ` +
        `got sha512-${actual.toString('base64')} (${filePath})`
    );
  }
  return actual.toString('base64');
}

/**
 * Read and validate scripts/cortex-runtime/lock.json. Unknown keys are rejected so
 * a drifted schema cannot silently weaken the pinned inputs.
 */
export function loadLock(lockPath = DEFAULT_LOCK_PATH) {
  const resolved = path.resolve(lockPath);
  let text;
  try {
    text = fs.readFileSync(resolved, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') fail(`lock file not found: ${resolved}`);
    fail(`cannot read lock file (${resolved}): ${error.message}`);
  }

  let lock;
  try {
    lock = JSON.parse(text);
  } catch (error) {
    fail(`invalid lock JSON (${resolved}): ${error.message}`);
  }

  assertObject(lock, 'lock');
  const hasOverlay = Object.hasOwn(lock, 'overlay');
  assertExactKeys(lock, hasOverlay ? ['source', 'patch', 'catalog', 'overlay'] : ['source', 'patch', 'catalog'], 'lock');

  assertObject(lock.source, 'lock.source');
  assertExactKeys(lock.source, ['commit', 'url', 'sha256'], 'lock.source');
  assertNonEmptyString(lock.source.commit, 'lock.source.commit');
  if (!COMMIT_RE.test(lock.source.commit)) {
    fail('lock.source.commit must be a lowercase 40-character git commit');
  }
  assertPinnedUrl(lock.source.url, 'lock.source.url');
  assertSha256(lock.source.sha256, 'lock.source.sha256');

  assertObject(lock.patch, 'lock.patch');
  assertExactKeys(lock.patch, ['path', 'sha256'], 'lock.patch');
  assertSafeRelativePath(lock.patch.path, 'lock.patch.path');
  assertSha256(lock.patch.sha256, 'lock.patch.sha256');

  if (hasOverlay) {
    assertObject(lock.overlay, 'lock.overlay');
    assertExactKeys(lock.overlay, ['path', 'sha256'], 'lock.overlay');
    assertSafeRelativePath(lock.overlay.path, 'lock.overlay.path');
    assertSha256(lock.overlay.sha256, 'lock.overlay.sha256');
  }

  assertObject(lock.catalog, 'lock.catalog');
  assertExactKeys(lock.catalog, ['url', 'integrity'], 'lock.catalog');
  assertPinnedUrl(lock.catalog.url, 'lock.catalog.url');
  assertNonEmptyString(lock.catalog.integrity, 'lock.catalog.integrity');
  parseIntegrity(lock.catalog.integrity);

  return lock;
}

/** Fail closed unless dirPath is a directory containing at least one file. */
export function assertCatalogDataDir(dirPath) {
  const resolved = path.resolve(dirPath);
  assertDirectory(resolved, 'catalog data directory');
  const count = countRegularFiles(resolved);
  if (count === 0) {
    fail(`catalog data directory has no regular files: ${resolved}`);
  }
  return count;
}

/**
 * Rollback-safe publish: copy to a sibling staging path, park an existing
 * target at a sibling backup, rename staging into place, and restore the
 * backup on failure. This is NOT atomic for concurrent readers (the target is
 * briefly absent between the two renames) and NOT serialized across builds.
 */
export function publishPathRollbackSafe(sourcePath, targetPath) {
  const source = path.resolve(sourcePath);
  const target = path.resolve(targetPath);

  let sourceStat;
  try {
    sourceStat = fs.lstatSync(source);
  } catch (error) {
    if (error && error.code === 'ENOENT') fail(`publish source missing: ${source}`);
    fail(`cannot stat publish source (${source}): ${error.message}`);
  }
  if (!sourceStat.isDirectory() && !sourceStat.isFile()) {
    fail(`publish source must be a regular file or directory: ${source}`);
  }
  if (source === target) {
    fail('publish source and target must be different paths');
  }
  if (target.startsWith(`${source}${path.sep}`)) {
    fail('publish target must not be inside the publish source');
  }

  const parent = path.dirname(target);
  const base = path.basename(target);
  fs.mkdirSync(parent, { recursive: true });
  const suffix = `${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
  const staging = path.join(parent, `.${base}.staging-${suffix}`);
  const backup = path.join(parent, `.${base}.backup-${suffix}`);
  let targetMoved = false;
  let stagingMoved = false;
  let preserveBackup = false;

  try {
    if (sourceStat.isDirectory()) {
      fs.cpSync(source, staging, {
        recursive: true,
        dereference: false,
        preserveTimestamps: true,
        errorOnExist: true,
        force: false,
        verbatimSymlinks: true,
      });
    } else {
      fs.copyFileSync(source, staging);
      fs.chmodSync(staging, sourceStat.mode & 0o7777);
    }

    if (pathExists(target)) {
      fs.renameSync(target, backup);
      targetMoved = true;
    }

    try {
      fs.renameSync(staging, target);
      stagingMoved = true;
    } catch (error) {
      if (targetMoved) {
        try {
          fs.renameSync(backup, target);
          targetMoved = false;
        } catch (restoreError) {
          preserveBackup = true;
          fail(
            `failed to publish ${target} (${error.message}); previous target ` +
              `could not be restored (${restoreError.message}); backup kept at ${backup}`
          );
        }
      }
      fail(`failed to publish ${target}: ${error.message}`);
    }
  } finally {
    if (!stagingMoved) {
      fs.rmSync(staging, { recursive: true, force: true });
    }
    if (targetMoved && !preserveBackup) {
      // The new target is in place; a leftover backup is harmless.
      try {
        fs.rmSync(backup, { recursive: true, force: true });
      } catch {
        // Best effort: never turn a successful publish into a failure.
      }
    }
  }

  return target;
}

function extractTarArchive(archivePath, destination, label) {
  fs.mkdirSync(destination, { recursive: true });
  log(`extracting ${label}...`);
  try {
    execFileSync('tar', ['-xzf', archivePath, '-C', destination], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
  } catch (error) {
    const detail = error && error.stderr ? String(error.stderr).trim() : error.message;
    if (error && error.code === 'ENOENT') {
      fail(`tar is required to extract ${label} but was not found on PATH`);
    }
    fail(`failed to extract ${label} (${archivePath}): ${detail}`);
  }
}

function findSourceRoot(extractRoot) {
  const hasRootPackageJson = () => {
    try {
      return fs.statSync(path.join(extractRoot, 'package.json')).isFile();
    } catch {
      return false;
    }
  };
  if (hasRootPackageJson()) return extractRoot;

  const directories = fs
    .readdirSync(extractRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== '__MACOSX');
  if (directories.length !== 1) {
    fail(`expected one top-level source directory, found ${directories.length} in ${extractRoot}`);
  }
  const root = path.join(extractRoot, directories[0].name);
  try {
    if (!fs.statSync(path.join(root, 'package.json')).isFile()) throw new Error('not a file');
  } catch {
    fail(`source archive root has no package.json: ${root}`);
  }
  return root;
}

function assertSourceLayout(sourceRoot) {
  assertFile(path.join(sourceRoot, 'package.json'), 'source package.json');
  assertFile(
    path.join(sourceRoot, 'packages', 'coding-agent', 'package.json'),
    'source packages/coding-agent/package.json'
  );
  assertFile(path.join(sourceRoot, 'packages', 'ai', 'package.json'), 'source packages/ai/package.json');

  const npmLock = ['package-lock.json', 'npm-shrinkwrap.json'].find((name) => {
    try {
      return fs.statSync(path.join(sourceRoot, name)).isFile();
    } catch {
      return false;
    }
  });
  if (!npmLock) {
    fail('source archive has neither package-lock.json nor npm-shrinkwrap.json (required by npm ci)');
  }
}

function assertRpcBundle(bundleDir, label) {
  assertDirectory(bundleDir, label);
  const entry = path.join(bundleDir, 'rpc-entry.js');
  const stat = assertFile(entry, `${label} rpc-entry.js`);
  if (stat.size === 0) fail(`${label} rpc-entry.js is empty: ${entry}`);
  if (countRegularFiles(bundleDir) === 0) fail(`${label} contains no files: ${bundleDir}`);
  return entry;
}

function readPackageJsonFile(dirPath, label) {
  const packagePath = path.join(dirPath, 'package.json');
  assertFile(packagePath, `${label} package.json`);
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
  } catch (error) {
    fail(`${label} has invalid package.json (${packagePath}): ${error.message}`);
  }
  assertObject(pkg, `${label} package.json`);
  return pkg;
}

/**
 * Validate a runtime support package tree. The whole package directory is
 * copied (including LICENSE files); only jiti and typebox are eligible.
 */
export function inspectSupportPackage(dirPath, name) {
  const resolved = path.resolve(dirPath);
  assertDirectory(resolved, `support package ${name}`);
  const pkg = readPackageJsonFile(resolved, `support package ${name}`);
  if (pkg.name !== name) {
    fail(`support package ${name} has package.json name ${JSON.stringify(pkg.name)} at ${resolved}`);
  }
  if (typeof pkg.version !== 'string' || pkg.version.trim() === '') {
    fail(`support package ${name} has no version at ${resolved}`);
  }
  if (countRegularFiles(resolved) === 0) {
    fail(`support package ${name} contains no files: ${resolved}`);
  }
  const license =
    fs
      .readdirSync(resolved, { withFileTypes: true })
      .find((entry) => entry.isFile() && /^(licen[cs]e|copying)(\..*)?$/i.test(entry.name))
      ?.name || null;
  return { dir: resolved, name, version: pkg.version, license, fileCount: countRegularFiles(resolved) };
}

function packageDirIfNamed(candidate, name) {
  try {
    const stat = fs.lstatSync(candidate);
    if (!stat.isDirectory() && !stat.isSymbolicLink()) return null;
    const real = fs.realpathSync(candidate);
    if (!fs.statSync(real).isDirectory()) return null;
    const packagePath = path.join(real, 'package.json');
    if (!fs.existsSync(packagePath)) return null;
    const pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
    return pkg.name === name ? real : null;
  } catch {
    return null;
  }
}

function findPackageRootFromEntry(entryPath, name) {
  let dir = path.dirname(entryPath);
  for (;;) {
    const packagePath = path.join(dir, 'package.json');
    if (fs.existsSync(packagePath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
        if (pkg.name === name) return dir;
      } catch {
        // Keep walking; a malformed package.json is not our target.
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Locate jiti/typebox in the exact npm ci tree that just built the runtime.
 * Never falls back to the Cortex checkout's own node_modules.
 */
export function resolveSupportPackage(sourceRoot, name) {
  const root = path.resolve(sourceRoot);
  const codingAgentRoot = path.join(root, 'packages', 'coding-agent');
  const candidates = [
    path.join(codingAgentRoot, 'node_modules', name),
    path.join(root, 'node_modules', name),
  ];
  const packagesRoot = path.join(root, 'packages');
  try {
    for (const entry of fs.readdirSync(packagesRoot, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        candidates.push(path.join(packagesRoot, entry.name, 'node_modules', name));
      }
    }
  } catch {
    // packages/ is checked elsewhere during source layout validation.
  }

  for (const candidate of candidates) {
    const found = packageDirIfNamed(candidate, name);
    if (found) return inspectSupportPackage(found, name);
  }

  for (const base of [path.join(codingAgentRoot, 'package.json'), path.join(root, 'package.json')]) {
    if (!fs.existsSync(base)) continue;
    let resolved;
    try {
      const requireFrom = createRequire(base);
      for (const specifier of [`${name}/package.json`, name]) {
        try {
          resolved = requireFrom.resolve(specifier);
          break;
        } catch {
          // Try the next specifier/base.
        }
      }
    } catch {
      // Fall through to the explicit failure below.
    }
    if (resolved) {
      const found = findPackageRootFromEntry(resolved, name);
      if (found) return inspectSupportPackage(found, name);
    }
  }

  fail(`npm ci did not install required runtime support package "${name}" under ${root}`);
}

function stageRpcBundle(builtBundle, stageRoot) {
  const stagedBundle = path.join(stageRoot, RPC_BUNDLE_REL);
  fs.mkdirSync(path.dirname(stagedBundle), { recursive: true });
  fs.cpSync(builtBundle, stagedBundle, {
    recursive: true,
    dereference: true,
    preserveTimestamps: true,
  });
  assertRpcBundle(stagedBundle, 'staged RPC bundle');
  return stagedBundle;
}

function stageSupportPackages(stageRoot, supportPackages) {
  const staged = [];
  for (const pkg of supportPackages) {
    const target = path.join(stageRoot, 'node_modules', pkg.name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.cpSync(pkg.dir, target, {
      recursive: true,
      dereference: true,
      preserveTimestamps: true,
    });
    staged.push(inspectSupportPackage(target, pkg.name));
  }
  return staged;
}

function rpcSmokeEnv(agentDir, home) {
  // Deliberately minimal: no inherited API keys, no real profile env.
  const env = {
    PATH: process.env.PATH || '',
    HOME: home,
    USERPROFILE: home,
    TMPDIR: process.env.TMPDIR || os.tmpdir(),
    LANG: process.env.LANG || 'C.UTF-8',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    PI_CODING_AGENT_DIR: agentDir,
  };
  if (process.platform === 'win32') {
    for (const key of ['SystemRoot', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP']) {
      if (process.env[key]) env[key] = process.env[key];
    }
  }
  return env;
}

function rpcSmokeExtensionSource() {
  // TypeScript + typebox intentionally exercise jiti transpilation and bare
  // module resolution. get_commands is the authority on registration.
  return String.raw`
import { Type } from "typebox";

const marker: string = "cortex-runtime-smoke";
const schema = Type.Object({ smoke: Type.Boolean() });
const description = "Pinned runtime smoke " + schema.type;
const handler = async () => {};

export default function (engine: any) {
  if (!engine || typeof engine.registerCommand !== "function") {
    throw new Error("extension API has no registerCommand");
  }
  // Cover the two common registration shapes; get_commands decides.
  try { engine.registerCommand(marker, { description, handler }); } catch {}
  try { engine.registerCommand({ name: marker, invocationName: marker, description, handler }); } catch {}
}
`;
}

function assertRegisteredExtensionCommand({ rpcEntry, stageRoot, fixtureRoot }) {
  assertFile(rpcEntry, 'staged rpc-entry.js');
  const root = path.resolve(fixtureRoot);
  fs.rmSync(root, { recursive: true, force: true });
  const agentDir = path.join(root, 'agent');
  const extensionsDir = path.join(agentDir, 'extensions');
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  for (const dir of [extensionsDir, home, workspace]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  fs.writeFileSync(
    path.join(extensionsDir, 'runtime-smoke-extension.ts'),
    rpcSmokeExtensionSource(),
    'utf8'
  );
  // Downstream packaging places typebox next to extension files, matching
  // cortex-core's extension seeding.
  const typeboxSource = path.join(stageRoot, 'node_modules', 'typebox');
  inspectSupportPackage(typeboxSource, 'typebox');
  fs.cpSync(typeboxSource, path.join(extensionsDir, 'node_modules', 'typebox'), {
    recursive: true,
    dereference: true,
  });

  const input =
    JSON.stringify({ id: 'smoke-state', type: 'get_state' }) +
    '\n' +
    JSON.stringify({ id: 'smoke-commands', type: 'get_commands' }) +
    '\n';
  const result = spawnSync(process.execPath, [rpcEntry, '--no-session'], {
    cwd: workspace,
    env: rpcSmokeEnv(agentDir, home),
    input,
    encoding: 'utf8',
    timeout: 15_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  const timedOut = Boolean(result.error && result.error.code === 'ETIMEDOUT');
  if (result.error && !timedOut) {
    fail(`RPC smoke could not run ${rpcEntry}: ${result.error.message}`);
  }

  let response;
  for (const line of String(result.stdout || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (message && message.type === 'response' && message.command === 'get_commands') {
      response = message;
    }
  }

  const stderr = String(result.stderr || '').trim();
  if (!response) {
    fail(
      `RPC get_commands produced no response ` +
        `(status ${result.status}, signal ${result.signal || 'none'})` +
        (stderr ? `\nstderr:\n${stderr.slice(-4000)}` : '')
    );
  }
  if (response.success === false) {
    fail(`RPC get_commands failed: ${response.error || 'unknown error'}`);
  }

  const commands = Array.isArray(response.data) ? response.data : response.data?.commands;
  const names = Array.isArray(commands)
    ? commands.map((entry) => entry?.name ?? entry?.invocationName).filter(Boolean)
    : [];
  const registered = names.some(
    (name) => name === RPC_SMOKE_COMMAND || String(name).endsWith(`:${RPC_SMOKE_COMMAND}`)
  );
  if (!registered) {
    fail(
      `RPC get_commands did not list /${RPC_SMOKE_COMMAND}: ` +
        JSON.stringify(response.data ?? response).slice(0, 4000)
    );
  }
  return response;
}

function resolvePatchPath(lock) {
  const resolved = path.resolve(REPO_ROOT, lock.patch.path);
  if (!isPathInside(REPO_ROOT, resolved)) {
    fail(`lock.patch.path escapes the repository: ${lock.patch.path}`);
  }
  return resolved;
}

function cacheFileName(url, fallback, label) {
  let base;
  try {
    base = path.basename(new URL(url).pathname);
  } catch {
    fail(`invalid ${label} URL: ${url}`);
  }
  if (!base || !/^[A-Za-z0-9._-]+$/.test(base)) base = fallback;
  if (!base) fail(`could not derive a cache filename for ${label}`);
  return base;
}

async function downloadArchive(url, destination, verify) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const temp = path.join(
    path.dirname(destination),
    `.download-${process.pid}-${crypto.randomBytes(8).toString('hex')}`
  );
  log(`downloading ${url}`);
  let buffer;
  try {
    const response = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    if (!response.ok) {
      fail(`download failed for ${url}: HTTP ${response.status}`);
    }
    buffer = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    if (error instanceof BuildError) throw error;
    fail(`download failed for ${url}: ${error.message}`);
  }
  if (buffer.length === 0) fail(`download was empty: ${url}`);

  try {
    fs.writeFileSync(temp, buffer, { mode: 0o600 });
    verify(temp);
    fs.renameSync(temp, destination);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
  log(`cached verified archive at ${destination}`);
  return destination;
}

async function ensureArchive({ label, url, explicitPath, cachePath, offline, verify }) {
  if (explicitPath) {
    const resolved = path.resolve(explicitPath);
    if (!pathExists(resolved)) {
      fail(`${label} archive not found: ${resolved}`);
    }
    assertFile(resolved, `${label} archive`);
    verify(resolved);
    log(`using ${label} archive ${resolved}`);
    return resolved;
  }

  if (pathExists(cachePath)) {
    assertFile(cachePath, `${label} cache entry`);
    verify(cachePath);
    log(`using cached ${label} archive ${cachePath}`);
    return cachePath;
  }

  if (offline) {
    fail(
      `offline mode: ${label} archive is not cached at ${cachePath}; ` +
        `pass --${label === 'source' ? 'source-archive' : 'catalog-archive'} or seed the cache`
    );
  }

  await downloadArchive(url, cachePath, verify);
  return cachePath;
}

function run(command, args, cwd, label) {
  log(`${label}: ${command} ${args.join(' ')}`);
  try {
    execFileSync(command, args, { cwd, stdio: 'inherit', env: process.env });
  } catch (error) {
    fail(`${label} failed (exit ${error.status ?? 'unknown'}): ${command} ${args.join(' ')}`);
  }
}

function npmCommand() {
  return process.platform === 'win32' ? 'npm.cmd' : 'npm';
}

/**
 * Build and publish the pinned runtime.
 *
 * options:
 *   lockPath, cacheDir, sourceArchive, catalogArchive, outDir, offline, keep
 * All paths may be relative to process.cwd(); defaults are repo-based.
 */
export async function buildPiRuntime(options = {}) {
  const lockPath = path.resolve(options.lockPath || DEFAULT_LOCK_PATH);
  const cacheDir = path.resolve(options.cacheDir || DEFAULT_CACHE_DIR);
  const outDir = path.resolve(options.outDir || DEFAULT_OUT_DIR);
  const offline = Boolean(options.offline);
  const keep = Boolean(options.keep);

  const lock = loadLock(lockPath);
  const patchPath = resolvePatchPath(lock);
  verifySha256(patchPath, lock.patch.sha256, 'engine.patch');
  const overlayPath = lock.overlay ? resolvePatchPath({ patch: lock.overlay }) : undefined;
  if (overlayPath) verifySha256(overlayPath, lock.overlay.sha256, 'overlay patch');

  const sourceCacheName = `pi-source-${lock.source.commit}.tar.gz`;
  const catalogCacheName = cacheFileName(lock.catalog.url, 'pi-ai-catalog.tgz', 'catalog');

  const sourceArchive = await ensureArchive({
    label: 'source',
    url: lock.source.url,
    explicitPath: options.sourceArchive,
    cachePath: path.join(cacheDir, sourceCacheName),
    offline,
    verify: (file) => verifySha256(file, lock.source.sha256, 'source archive'),
  });

  const catalogArchive = await ensureArchive({
    label: 'catalog',
    url: lock.catalog.url,
    explicitPath: options.catalogArchive,
    cachePath: path.join(cacheDir, catalogCacheName),
    offline,
    verify: (file) => verifyIntegrity(file, lock.catalog.integrity),
  });

  let buildRoot;
  try {
    buildRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-runtime-'));
    const extractRoot = path.join(buildRoot, 'source');
    const catalogRoot = path.join(buildRoot, 'catalog');

    extractTarArchive(sourceArchive, extractRoot, 'Pi source');
    const sourceRoot = findSourceRoot(extractRoot);
    assertSourceLayout(sourceRoot);
    const sourceLicense = path.join(sourceRoot, 'LICENSE');
    assertFile(sourceLicense, 'upstream Pi LICENSE');
    const licenseSha256 = sha256File(sourceLicense);

    extractTarArchive(catalogArchive, catalogRoot, 'pi-ai catalog');
    const catalogData = path.join(catalogRoot, 'package', 'dist', 'providers', 'data');
    const dataFileCount = assertCatalogDataDir(catalogData);
    log(`verified catalog data (${dataFileCount} files) from ${catalogArchive}`);

    const catalogTarget = path.join(sourceRoot, CATALOG_DATA_REL);
    fs.mkdirSync(catalogTarget, { recursive: true });
    fs.cpSync(catalogData, catalogTarget, {
      recursive: true,
      force: true,
      dereference: true,
      preserveTimestamps: true,
    });

    log('applying approved engine.patch with git apply...');
    try {
      execFileSync('git', ['apply', '--whitespace=nowarn', patchPath], {
        cwd: sourceRoot,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
    } catch (error) {
      const detail = error && error.stderr ? String(error.stderr).trim() : error.message;
      if (error && error.code === 'ENOENT') {
        fail('git is required to apply engine.patch but was not found on PATH');
      }
      fail(`git apply failed for ${patchPath}: ${detail}`);
    }

    if (overlayPath) {
      log('applying verified overlay patch...');
      try {
        execFileSync('git', ['apply', '--whitespace=nowarn', overlayPath], {
          cwd: sourceRoot,
          stdio: ['ignore', 'ignore', 'pipe'],
        });
      } catch (error) {
        const detail = error && error.stderr ? String(error.stderr).trim() : error.message;
        fail(`git apply failed for ${overlayPath}: ${detail}`);
      }
    }

    const npm = npmCommand();
    const ciArgs = ['ci', '--ignore-scripts', '--no-audit', '--no-fund'];
    // --offline is an explicit no-network switch: enforce it for npm too.
    if (offline) ciArgs.push('--offline');
    run(npm, ciArgs, sourceRoot, 'npm ci');
    run(npm, ['run', 'build:offline'], sourceRoot, 'npm run build:offline');

    const builtBundle = path.join(sourceRoot, RPC_BUNDLE_REL);
    assertRpcBundle(builtBundle, 'built RPC bundle');

    const supportPackages = SUPPORT_PACKAGES.map((name) => resolveSupportPackage(sourceRoot, name));
    for (const pkg of supportPackages) {
      log(
        `fresh npm ci support: ${pkg.name}@${pkg.version}` +
          (pkg.license ? ` (${pkg.license})` : '')
      );
    }

    const stageRoot = path.join(buildRoot, 'publish');
    const stagedBundle = stageRpcBundle(builtBundle, stageRoot);
    const stagedSupport = stageSupportPackages(stageRoot, supportPackages);
    const stagedLicense = path.join(stageRoot, 'LICENSE');
    fs.copyFileSync(sourceLicense, stagedLicense);
    verifySha256(stagedLicense, licenseSha256, 'staged upstream LICENSE');
    const stagedEntry = path.join(stagedBundle, 'rpc-entry.js');

    log(`RPC smoke test: get_commands must list /${RPC_SMOKE_COMMAND}`);
    assertRegisteredExtensionCommand({
      rpcEntry: stagedEntry,
      stageRoot,
      fixtureRoot: path.join(buildRoot, 'smoke'),
    });
    log(`RPC smoke test passed: /${RPC_SMOKE_COMMAND} is registered`);

    // Publish support dependencies first so a successfully published bundle
    // always has its runtime deps. Each path is rollback-safe on its own; the
    // set of paths is not swapped atomically.
    const publishedSupport = [];
    for (const pkg of stagedSupport) {
      const target = path.join(outDir, 'node_modules', pkg.name);
      publishPathRollbackSafe(pkg.dir, target);
      const published = inspectSupportPackage(target, pkg.name);
      publishedSupport.push(published.dir);
      log(`published support dependency (rollback-safe): ${published.dir}`);
    }

    const publishedLicense = path.join(outDir, 'LICENSE');
    publishPathRollbackSafe(stagedLicense, publishedLicense);
    verifySha256(publishedLicense, licenseSha256, 'published upstream LICENSE');
    log(`published upstream LICENSE verbatim (rollback-safe): ${publishedLicense}`);

    const targetBundle = path.join(outDir, RPC_BUNDLE_REL);
    publishPathRollbackSafe(stagedBundle, targetBundle);
    const publishedEntry = assertRpcBundle(targetBundle, 'published RPC bundle');
    log(`published RPC bundle (rollback-safe): ${publishedEntry}`);

    return {
      lock,
      sourceArchive,
      catalogArchive,
      patchPath,
      buildRoot,
      builtBundle,
      publishedBundle: targetBundle,
      publishedEntry,
      publishedLicense,
      licenseSha256,
      publishedSupport,
      supportPackages: stagedSupport,
      rpcSmokeCommand: RPC_SMOKE_COMMAND,
    };
  } finally {
    if (buildRoot) {
      if (keep) {
        log(`kept fresh build tree: ${buildRoot}`);
      } else {
        try {
          fs.rmSync(buildRoot, { recursive: true, force: true });
        } catch (error) {
          log(`warning: could not remove fresh build tree ${buildRoot}: ${error.message}`);
        }
      }
    }
  }
}

export function parseArgs(argv = []) {
  const options = { offline: false, keep: false, help: false };
  const valueFlags = new Map([
    ['--lock', 'lockPath'],
    ['--cache-dir', 'cacheDir'],
    ['--cache', 'cacheDir'],
    ['--source-archive', 'sourceArchive'],
    ['--catalog-archive', 'catalogArchive'],
    ['--out-dir', 'outDir'],
    ['--out', 'outDir'],
  ]);

  for (let index = 0; index < argv.length; index += 1) {
    let arg = argv[index];
    if (arg === '-h') arg = '--help';

    if (arg === '--help') {
      options.help = true;
      continue;
    }
    if (arg === '--offline') {
      options.offline = true;
      continue;
    }
    if (arg === '--keep') {
      options.keep = true;
      continue;
    }

    let key = arg;
    let inlineValue;
    const equals = arg.indexOf('=');
    if (equals !== -1) {
      key = arg.slice(0, equals);
      inlineValue = arg.slice(equals + 1);
    }

    if (!valueFlags.has(key)) {
      fail(`unknown argument: ${arg}`);
    }
    let value = inlineValue;
    if (value === undefined) {
      index += 1;
      value = argv[index];
    }
    if (value === undefined || value === '' || value.startsWith('--')) {
      fail(`${key} requires a value`);
    }
    options[valueFlags.get(key)] = value;
  }

  return options;
}

export function usage() {
  return [
    'Pinned Cortex runtime build (ordinary Pi upstream inputs; no profiles or user state).',
    '',
    'Usage:',
    '  node scripts/build-cortex-runtime.mjs [options]',
    '',
    'Options:',
    '  --offline                 Never use the network. Requires cached or explicit',
    '                            archives and an npm cache (`npm ci --offline`).',
    '  --cache-dir <dir>         Verified archive cache (default: .cache/cortex-runtime).',
    '  --source-archive <file>   Use an existing Pi source tar.gz (sha256 pinned).',
    '  --catalog-archive <file>  Use an existing pi-ai npm tgz (sha512 pinned).',
    '  --out-dir <dir>           Publish root (default: runtime). The bundle goes to',
    '                            <out-dir>/packages/coding-agent/dist/bundle.',
    '  --lock <file>             Lock file (default: scripts/cortex-runtime/lock.json).',
    '  --keep                    Keep the fresh os.tmpdir() build tree.',
    '  -h, --help                Show this help.',
    '',
    'Every input is hash-verified before use. The staged output includes',
    'node_modules/jiti and node_modules/typebox from the fresh npm ci, publishes',
    'the source archive\'s top-level LICENSE verbatim, and must pass a',
    'get_commands RPC smoke test with a TypeScript extension before',
    'publishing. Any mismatch, missing asset, failed step, or missing command',
    'fails closed without replacing an existing published bundle.',
  ].join('\n');
}

function printUsage() {
  console.log(usage());
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    printUsage();
    return { help: true };
  }
  log(`lock: ${path.resolve(options.lockPath || DEFAULT_LOCK_PATH)}`);
  const result = await buildPiRuntime(options);
  log(`done: ${result.publishedEntry}`);
  return result;
}

function isDirectInvocation() {
  if (typeof process.argv[1] !== 'string') return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isDirectInvocation()) {
  main().catch((error) => {
    if (error instanceof BuildError) {
      console.error(`[cortex-runtime] error: ${error.message}`);
    } else {
      console.error('[cortex-runtime] unexpected error:', error);
    }
    process.exitCode = 1;
  });
}
