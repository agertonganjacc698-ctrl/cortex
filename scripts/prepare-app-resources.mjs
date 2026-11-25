#!/usr/bin/env node
/**
 * Stage a reproducible, local Cortex desktop runtime into the directory the
 * standard Tauri build packages.
 *
 * The output keeps the layout the release shell already expects:
 *
 *   Contents/Resources/resources/core   <- out/core
 *   Contents/Resources/resources/node   <- out/node (standalone Node v26.0.0)
 *
 * src-tauri/tauri.conf.json maps the staging directory to that layout. It is
 * the only Tauri config; there is no separate desktop edition or overlay.
 *
 * Inputs (all explicit, fail closed):
 *   --runtime-root <dir>   verified Cortex runtime root. Must contain
 *                            packages/coding-agent/dist/bundle/rpc-entry.js + chunks
 *                            node_modules/jiti
 *                            node_modules/typebox
 *                          CORTEX_RUNTIME_ROOT is the fallback for a normal
 *                          `pnpm tauri build`; an explicit flag wins.
 *   --out <dir>            staging output (default: src-tauri/resources-desktop)
 *   --arch <arm64|x64>     target arch (default: CORTEX_TARGET_ARCH /
 *                          TAURI_ENV_TARGET_TRIPLE / host arch)
 *   --node-archive <file>  optional pre-downloaded official
 *                          node-v26.0.0-darwin-<arch>.tar.gz; still sha256 checked.
 *                          CORTEX_NODE_ARCHIVE is the fallback; an explicit flag wins.
 *   --check                verify an existing staging tree; no network, no writes
 *   --force                allow replacing a non-empty output without our marker
 *
 * Everything that is product code ships: server/*.mjs, server/extensions,
 * server/purge (破甲规则 + 红队载荷 + 23 个技能 + 作战台), server/fujiang
 * (富江人格), the engine bundle and the dependency shims those payloads need.
 *
 * Two things never ship: API keys / model credentials (~/.cortex/agent/
 * auth.json, models.json, .env, *.pem) and cache or machine state (~/.cortex
 * sessions, session-search.db, conversations.json, .cache/, logs, .DS_Store,
 * archives). Both are enforced fail-closed by the staging filter and by the
 * content scan in --check.
 *
 * Usage:
 *   node scripts/prepare-app-resources.mjs --runtime-root /path/to/runtime-root
 *   CORTEX_RUNTIME_ROOT=/path/to/runtime-root pnpm tauri build
 *   node scripts/prepare-app-resources.mjs --check
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_DIR = path.join(ROOT, 'server');
const DEFAULT_OUT = path.join(ROOT, 'src-tauri', 'resources-desktop');
const CACHE_DIR = path.join(ROOT, '.cache', 'b1b-node');

const NODE_VERSION = '26.0.0';
const NODE_DIST_BASE = `https://nodejs.org/dist/v${NODE_VERSION}`;
const NODE_TARBALL_PREFIX = `node-v${NODE_VERSION}-darwin`;
// Official nodejs.org SHASUMS256.txt hashes for the .tar.gz archives. These
// verify the downloaded/extracted input; the staged bin/node hash is recorded
// separately in the manifest.
const NODE_ARCHIVE_SHA256 = Object.freeze({
  arm64: 'dcee8564c1a9342f9594dd5e52d533894dfef6b85aa771bbbb870baa3c403235',
  x64: 'f488ab543fe202d8a2d56e661682117d3c56903a2bf64f2ec1ff7bd421cfd875',
});

const MANIFEST_SCHEMA = 'cortex-desktop-resources/v1';
const MANIFEST_FILE = 'desktop-build-manifest.json';
const MARKER_FILE = '.cortex-desktop-resources';
const TAURI_CONFIG = 'src-tauri/tauri.conf.json';

// Built-in payload directories that live next to cortex-core.mjs at runtime.
// cortex-core resolves them through __dirname (`BUILTIN_PURGE_DIR`,
// `BUILTIN_FUJIANG_DIR`), so they must be staged under core/ or the shipped
// app loses 破甲 / 红队 / 富江 and its /api/selfcheck fails closed.
const BUILTIN_PAYLOAD_DIRS = Object.freeze(['purge', 'fujiang']);
const REQUIRED_PURGE_ENTRIES = [
  'VERSION',
  'rules.md',
  'rules.lean.md',
  'roles.json',
  'presets/full-prompt.zh.md',
  'redteam/tools.js',
  'redteam/store-core.js',
  'commands',
  'skills',
];
const REQUIRED_FUJIANG_ENTRIES = ['VERSION', 'prompt.md'];
// 23 red-team skills and 3 slash commands are asserted by /api/selfcheck.
const MIN_PURGE_SKILLS = 23;
const MIN_PURGE_COMMANDS = 3;
// Engine bundle must carry the compiled builtin extension; a "clean" runtime
// build silently loses every purge_* / redteam_* / fujiang_* tool. These tool
// names are registered only by cortex-purge, so they prove the code is inside.
const ENGINE_PURGE_MARKERS = [
  'purge_apply',
  'purge_guard',
  'purge_preset',
  'fujiang_profile',
  'redteam_delegate',
  'redteam_asset_add',
];

// Only directories that would mean an optional payload leaked into the wrong
// place. purge/redteam is a legitimate nested payload and stays allowed.
const FORBIDDEN_STAGED_DIRS = ['redteam', 'red-team', 'attack', 'exploit'];

// Credentials never ship, whatever their source directory is.
const SECRET_FILE_RE =
  /^(?:auth|credentials|secrets|models)\.json$|^\.env(?:\..*)?$|^id_(?:rsa|dsa|ecdsa|ed25519)$|\.(?:pem|key|p12|pfx|jks|keystore)$|^\.netrc$|^\.npmrc$/i;
// Content scan for key material; placeholders used in docs stay allowed.
const SECRET_CONTENT_RES = [
  /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}/g,
  /(?<![A-Za-z0-9_-])gh[pousr]_[A-Za-z0-9]{20,}/g,
  /(?<![A-Za-z0-9_-])xox[baprs]-[A-Za-z0-9-]{10,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
  /(?:api[_-]?key|apikey|access[_-]?token|secret[_-]?key)["'\s]*[:=]\s*["'][A-Za-z0-9_\-.]{24,}["']/gi,
];
const SECRET_ALLOWLIST = [/sk-test/gi, /sk-your/gi, /sk-xxx+/gi, /<[^>\s]{1,64}>/g, /REDACTED/gi];
// Cache / scratch content never ships.
const CACHE_DIR_NAMES = new Set(['.cache', '__pycache__', '.pytest_cache', '.turbo', '.parcel-cache']);
const CACHE_FILE_RE =
  /^(?:\.DS_Store|\._[^/]*|Thumbs\.db|desktop\.ini)$|\.(?:log|log\.\d+|tmp|temp|swp|swo|part)$|\.(?:tar|tgz|tar\.gz|zip)$|\.(?:sqlite3?|db)(?:-(?:shm|wal))?$|(?:^|\/)(?:conversations|session-search|runs)\.json$/i;


function log(message) {
  console.log(`[desktop] ${message}`);
}

function warn(message) {
  console.warn(`[desktop] ${message}`);
}

function fail(message) {
  throw new Error(message);
}

function usage() {
  console.log(`Cortex desktop resource stage

Staging (explicit --runtime-root wins over CORTEX_RUNTIME_ROOT):
  node scripts/prepare-app-resources.mjs \\
    --runtime-root /absolute/path/to/verified/cortex-runtime \\
    [--out src-tauri/resources-desktop] [--arch arm64|x64] \\
    [--node-archive /path/to/node-v26.0.0-darwin-<arch>.tar.gz] [--force]

Normal Tauri build (beforeBuildCommand stages from CORTEX_RUNTIME_ROOT):
  CORTEX_RUNTIME_ROOT=/absolute/path/to/verified/cortex-runtime pnpm tauri build

Verify an existing stage (no network, no writes):
  node scripts/prepare-app-resources.mjs --check [--out <dir>] [--arch arm64|x64]

Optional offline Node archive (still sha256-verified; --node-archive wins):
  CORTEX_NODE_ARCHIVE=/path/to/node-v26.0.0-darwin-<arch>.tar.gz pnpm tauri build
`);
}

function takeValue(argv, index, flag) {
  const current = argv[index];
  const equals = current.indexOf('=');
  if (equals !== -1) return { value: current.slice(equals + 1), next: index };
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    fail(`${flag} requires a value`);
  }
  return { value, next: index + 1 };
}

function parseArgs(argv) {
  const options = {
    check: false,
    force: false,
    help: false,
    out: DEFAULT_OUT,
    arch: null,
    runtimeRoot: process.env.CORTEX_RUNTIME_ROOT || null,
    nodeArchive: process.env.CORTEX_NODE_ARCHIVE || null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--check') options.check = true;
    else if (arg === '--force') options.force = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--out' || arg.startsWith('--out=')) {
      const { value, next } = takeValue(argv, index, '--out');
      options.out = value;
      index = next;
    } else if (arg === '--arch' || arg.startsWith('--arch=')) {
      const { value, next } = takeValue(argv, index, '--arch');
      options.arch = value;
      index = next;
    } else if (arg === '--runtime-root' || arg.startsWith('--runtime-root=')) {
      const { value, next } = takeValue(argv, index, '--runtime-root');
      options.runtimeRoot = value;
      index = next;
    } else if (arg === '--node-archive' || arg.startsWith('--node-archive=')) {
      const { value, next } = takeValue(argv, index, '--node-archive');
      options.nodeArchive = value;
      index = next;
    } else {
      fail(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function isFile(target) {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

function isDirectory(target) {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    let bytes;
    while ((bytes = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, bytes));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function listFiles(directory) {
  const files = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(absolute);
      } else if (entry.isFile()) {
        files.push(absolute);
      } else if (entry.isSymbolicLink()) {
        const stat = fs.statSync(absolute);
        if (stat.isDirectory()) walk(absolute);
        else if (stat.isFile()) files.push(absolute);
      }
    }
  };
  walk(directory);
  files.sort();
  return files;
}

function fileEntry(absolute, baseDirectory) {
  const stat = fs.statSync(absolute);
  return {
    path: path.relative(baseDirectory, absolute).split(path.sep).join('/'),
    bytes: stat.size,
    sha256: sha256File(absolute),
  };
}

function hashTree(baseDirectory) {
  return listFiles(baseDirectory)
    .map((absolute) => fileEntry(absolute, baseDirectory))
    .sort((left, right) => comparePathStrings(left.path, right.path));
}

function comparePathStrings(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function copyTree(source, target) {
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.cpSync(source, target, { recursive: true, dereference: true });
}

function isCachePath(relative) {
  const parts = relative.split('/');
  if (parts.some((part) => CACHE_DIR_NAMES.has(part))) return true;
  return CACHE_FILE_RE.test(relative) || CACHE_FILE_RE.test(parts[parts.length - 1]);
}

function isSecretFileName(name) {
  return SECRET_FILE_RE.test(name);
}

/**
 * Copy a payload tree while dropping cache/scratch files and recording what was
 * skipped. Credentials are rejected outright instead of being skipped: a source
 * tree that contains them means the build inputs are polluted.
 */
function copyShippedTree(source, target, label) {
  const skipped = [];
  const secrets = [];
  const walk = (from, to, relative) => {
    fs.mkdirSync(to, { recursive: true });
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      const fromPath = path.join(from, entry.name);
      const toPath = path.join(to, entry.name);
      const relativePath = relative ? `${relative}/${entry.name}` : entry.name;
      const stat = fs.statSync(fromPath);
      if (stat.isDirectory()) {
        if (CACHE_DIR_NAMES.has(entry.name) || isCachePath(relativePath)) {
          skipped.push(relativePath);
          continue;
        }
        walk(fromPath, toPath, relativePath);
        continue;
      }
      if (!stat.isFile()) continue;
      if (isSecretFileName(entry.name)) {
        secrets.push(relativePath);
        continue;
      }
      if (isCachePath(relativePath)) {
        skipped.push(relativePath);
        continue;
      }
      fs.copyFileSync(fromPath, toPath);
      fs.chmodSync(toPath, stat.mode & 0o777);
    }
  };
  if (secrets.length) {
    fail(
      `${label}: refusing to ship credential file(s): ${secrets.slice(0, 5).join(', ')}` +
        (secrets.length > 5 ? ` (+${secrets.length - 5} more)` : '')
    );
  }
  fs.rmSync(target, { recursive: true, force: true });
  walk(source, target, '');
  return skipped;
}

function scanTreeForSecrets(baseDirectory, { label = path.basename(baseDirectory) } = {}) {
  const findings = [];
  const textExtensions = /\.(?:mjs|cjs|js|ts|tsx|jsx|json|md|txt|html|css|sh|yml|yaml|toml|ini|conf|env|rules|lean\.md)$/i;
  for (const absolute of listFiles(baseDirectory)) {
    const relative = path.relative(baseDirectory, absolute).split(path.sep).join('/');
    if (isSecretFileName(path.basename(absolute))) {
      findings.push(`${label}: credential file staged at ${relative}`);
      continue;
    }
    if (isCachePath(relative)) {
      findings.push(`${label}: cache/scratch file staged at ${relative}`);
      continue;
    }
    if (!textExtensions.test(absolute) && !/^(?:VERSION|LICENSE)$/i.test(path.basename(absolute))) {
      continue;
    }
    let text;
    try {
      text = fs.readFileSync(absolute, 'utf8');
    } catch {
      continue;
    }
    for (const allow of SECRET_ALLOWLIST) allow.lastIndex = 0;
    const scrubbed = SECRET_ALLOWLIST.reduce(
      (current, allow) => current.replace(allow, ''),
      text
    );
    for (const pattern of SECRET_CONTENT_RES) {
      pattern.lastIndex = 0;
      const match = pattern.exec(scrubbed);
      if (!match) continue;
      findings.push(`${label}: key material in ${relative} (${match[0].slice(0, 12)}…)`);
      break;
    }
  }
  return findings;
}

function countSkillDirs(directory) {
  try {
    return fs
      .readdirSync(directory, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() && isFile(path.join(directory, entry.name, 'SKILL.md'))
      ).length;
  } catch {
    return 0;
  }
}

function countMarkdownFiles(directory) {
  try {
    return fs
      .readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.md')).length;
  } catch {
    return 0;
  }
}

/** Hash a source tree with the same filter the staging copy uses. */
function hashShippedTree(source) {
  const files = [];
  const walk = (directory, relative) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      const relativePath = relative ? `${relative}/${entry.name}` : entry.name;
      const stat = fs.statSync(absolute);
      if (stat.isDirectory()) {
        if (CACHE_DIR_NAMES.has(entry.name) || isCachePath(relativePath)) continue;
        walk(absolute, relativePath);
        continue;
      }
      if (!stat.isFile()) continue;
      if (isSecretFileName(entry.name) || isCachePath(relativePath)) continue;
      files.push(fileEntry(absolute, source));
    }
  };
  walk(source, '');
  files.sort((left, right) => comparePathStrings(left.path, right.path));
  return files;
}

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    fail(`cannot read JSON ${file}: ${error.message}`);
  }
}

function readPackageJson(directory, expectedName) {
  const file = path.join(directory, 'package.json');
  if (!isFile(file)) fail(`missing package.json: ${file}`);
  const data = readJsonFile(file);
  if (data?.name !== expectedName) {
    fail(`${file}: expected package "${expectedName}", found "${data?.name}"`);
  }
  if (typeof data.version !== 'string' || !data.version.trim()) {
    fail(`${file}: missing version`);
  }
  return data;
}

function semverMajor(value) {
  const match = String(value ?? '').match(/(\d+)/);
  return match ? Number(match[1]) : null;
}

function findLicenseFile(directory) {
  if (!isDirectory(directory)) return null;
  const names = fs
    .readdirSync(directory, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() && /^(LICEN[CS]E|COPYING|NOTICE)(\..*)?$/i.test(entry.name)
    )
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right));
  return names.length ? path.join(directory, names[0]) : null;
}

function resolveArch(explicit) {
  if (explicit !== null && explicit !== undefined) {
    if (explicit !== 'arm64' && explicit !== 'x64') {
      fail(`--arch must be arm64 or x64, got ${explicit}`);
    }
    return explicit;
  }
  const envArch = process.env.CORTEX_TARGET_ARCH;
  if (envArch) {
    if (envArch !== 'arm64' && envArch !== 'x64') {
      fail(`CORTEX_TARGET_ARCH must be arm64 or x64, got ${envArch}`);
    }
    return envArch;
  }
  const triple = String(process.env.TAURI_ENV_TARGET_TRIPLE || '');
  if (/x86_64/i.test(triple)) return 'x64';
  if (/aarch64|arm64/i.test(triple)) return 'arm64';
  if (process.arch === 'arm64' || process.arch === 'x64') return process.arch;
  fail(`unsupported host architecture: ${process.arch}`);
}

function assertSafeOut(out) {
  const resolved = path.resolve(out);
  const filesystemRoot = path.parse(resolved).root;
  if (resolved === filesystemRoot) fail(`refusing to use the filesystem root as --out`);
  if (resolved === os.homedir()) fail(`refusing to use the home directory as --out`);
  // Refuse an output that contains the repository, because staging removes it.
  if (path.relative(resolved, ROOT) === '') {
    fail(`refusing to use the repository root as --out`);
  }
  const relativeToOut = path.relative(resolved, ROOT);
  if (relativeToOut && !relativeToOut.startsWith('..') && !path.isAbsolute(relativeToOut)) {
    fail(`refusing to use an ancestor of the repository as --out: ${resolved}`);
  }
  if (path.dirname(resolved) === filesystemRoot) {
    fail(`refusing to use a top-level directory as --out: ${resolved}`);
  }
  const forbidden = [
    path.join(ROOT, '.git'),
    path.join(ROOT, 'node_modules'),
    path.join(ROOT, 'server'),
    path.join(ROOT, 'src-tauri', 'src'),
    path.join(ROOT, 'src-tauri', 'icons'),
    path.join(ROOT, 'src-tauri', 'resources'),
    path.join(ROOT, 'src-tauri', 'target'),
    path.join(ROOT, 'src-tauri', 'gen'),
    path.join(ROOT, 'dist'),
  ];
  for (const directory of forbidden) {
    const relative = path.relative(directory, resolved);
    if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) {
      fail(`refusing to stage over protected path ${directory}: ${resolved}`);
    }
  }
  if (resolved === path.join(ROOT, 'src-tauri')) {
    fail(`refusing to use src-tauri itself as --out`);
  }
}

function prepareOut(out, force) {
  if (fs.existsSync(out)) {
    if (!isDirectory(out)) fail(`--out exists and is not a directory: ${out}`);
    const entries = fs.readdirSync(out);
    const marked = fs.existsSync(path.join(out, MARKER_FILE));
    if (entries.length > 0 && !marked && !force) {
      fail(
        `refusing to replace non-empty ${out}: no ${MARKER_FILE} marker ` +
          '(use --force only for a previous staging directory)'
      );
    }
    fs.rmSync(out, { recursive: true, force: true });
  }
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(
    path.join(out, MARKER_FILE),
    `${JSON.stringify({ schema: MANIFEST_SCHEMA, createdAt: new Date().toISOString() })}\n`
  );
}

function validateRuntimeRoot(value) {
  const root = path.resolve(value);
  if (!isDirectory(root)) fail(`runtime root is not a directory: ${root}`);
  const bundle = path.join(root, 'packages', 'coding-agent', 'dist', 'bundle');
  const entry = path.join(bundle, 'rpc-entry.js');
  if (!isDirectory(bundle)) fail(`missing Cortex engine bundle directory: ${bundle}`);
  if (!isFile(entry)) fail(`missing Cortex engine RPC entry: ${entry}`);
  const bundleFiles = listFiles(bundle);
  const scriptFiles = bundleFiles.filter((file) => /\.(?:js|mjs|cjs)$/i.test(file));
  if (scriptFiles.length < 2) {
    fail(
      `Cortex engine bundle must contain rpc-entry.js plus chunks ` +
        `(found ${scriptFiles.length} script file(s) in ${bundle})`
    );
  }
  const jitiDir = path.join(root, 'node_modules', 'jiti');
  const typeboxDir = path.join(root, 'node_modules', 'typebox');
  const jitiMeta = readPackageJson(jitiDir, 'jiti');
  const typeboxMeta = readPackageJson(typeboxDir, 'typebox');
  return {
    root,
    bundle,
    jitiDir,
    typeboxDir,
    jitiMeta,
    typeboxMeta,
    bundleFiles,
  };
}

function resolveRootWs() {
  const rootPackage = readJsonFile(path.join(ROOT, 'package.json'));
  const declared = rootPackage?.dependencies?.ws;
  if (typeof declared !== 'string' || !declared.trim()) {
    fail('root package.json must declare dependencies.ws');
  }
  const installedPath = path.join(ROOT, 'node_modules', 'ws');
  let real;
  try {
    real = fs.realpathSync(installedPath);
  } catch {
    fail(
      `ws is not installed at ${installedPath}; run ` +
        '"pnpm install --frozen-lockfile" before staging'
    );
  }
  if (!isDirectory(real)) fail(`ws path is not a directory: ${real}`);
  const meta = readPackageJson(real, 'ws');
  const declaredMajor = semverMajor(declared);
  const installedMajor = semverMajor(meta.version);
  if (declaredMajor !== null && installedMajor !== null && declaredMajor !== installedMajor) {
    fail(
      `installed ws@${meta.version} does not match declared dependency ${declared}`
    );
  }
  return { real, meta, declared };
}

function stageCore(out) {
  const coreDir = path.join(out, 'core');
  fs.mkdirSync(path.join(coreDir, 'licenses'), { recursive: true });

  const moduleEntries = fs
    .readdirSync(SERVER_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.mjs'))
    .map((entry) => entry.name)
    .sort();
  if (!moduleEntries.includes('cortex-core.mjs')) {
    fail('server/cortex-core.mjs not found');
  }
  for (const name of moduleEntries) {
    fs.copyFileSync(path.join(SERVER_DIR, name), path.join(coreDir, name));
  }

  const extensionSource = path.join(SERVER_DIR, 'extensions');
  if (!isDirectory(extensionSource)) fail(`missing extensions directory: ${extensionSource}`);
  const extensionEntries = fs.readdirSync(extensionSource).sort();
  if (extensionEntries.length === 0) fail('server/extensions is empty');
  // server/extensions is the approved extension set: every built-in capability
  // is expected to ship, so there is no name-based deny list any more.
  copyTree(extensionSource, path.join(coreDir, 'extensions'));

  return { coreDir, moduleEntries, extensionEntries };
}

/**
 * Stage the built-in payload that cortex-core loads from `__dirname`:
 *   purge/   破甲规则 + redteam 引擎 + 23 技能 + 3 命令 + 作战台 + 预设
 *   fujiang/ 富江人格提示词
 * Their own node_modules shims (e.g. @deepseek-ai/dsh-tools) come along, but no
 * cache/scratch files and no credentials.
 */
function stageBuiltinPayload(coreDir) {
  const payload = {};
  const skipped = [];
  for (const name of BUILTIN_PAYLOAD_DIRS) {
    const source = path.join(SERVER_DIR, name);
    if (!isDirectory(source)) fail(`missing built-in payload directory: ${source}`);
    const target = path.join(coreDir, name);
    skipped.push(...copyShippedTree(source, target, `server/${name}`).map((entry) => `${name}/${entry}`));
    const files = hashTree(target);
    if (files.length === 0) fail(`built-in payload server/${name} is empty`);
    payload[name] = {
      version: (() => {
        try {
          return fs.readFileSync(path.join(target, 'VERSION'), 'utf8').trim();
        } catch {
          return null;
        }
      })(),
      files,
    };
  }

  const purgeDir = path.join(coreDir, 'purge');
  for (const entry of REQUIRED_PURGE_ENTRIES) {
    if (!fs.existsSync(path.join(purgeDir, entry))) {
      fail(`built-in purge payload is missing purge/${entry}`);
    }
  }
  const fujiangDir = path.join(coreDir, 'fujiang');
  for (const entry of REQUIRED_FUJIANG_ENTRIES) {
    if (!fs.existsSync(path.join(fujiangDir, entry))) {
      fail(`built-in fujiang payload is missing fujiang/${entry}`);
    }
  }
  const skills = countSkillDirs(path.join(purgeDir, 'skills'));
  if (skills < MIN_PURGE_SKILLS) {
    fail(`built-in purge payload ships ${skills} skills, expected at least ${MIN_PURGE_SKILLS}`);
  }
  const commands = countMarkdownFiles(path.join(purgeDir, 'commands'));
  if (commands < MIN_PURGE_COMMANDS) {
    fail(`built-in purge payload ships ${commands} commands, expected at least ${MIN_PURGE_COMMANDS}`);
  }
  payload.purge.skills = skills;
  payload.purge.commands = commands;
  payload.skipped = skipped;
  return payload;
}

function assertEngineCarriesPurge(engineDir) {
  const missing = [];
  const texts = listFiles(engineDir).filter((file) => /\.(?:js|mjs|cjs)$/i.test(file));
  const haystack = texts.map((file) => fs.readFileSync(file, 'utf8')).join('\n');
  for (const marker of ENGINE_PURGE_MARKERS) {
    if (!haystack.includes(marker)) missing.push(marker);
  }
  if (missing.length) {
    fail(
      `engine bundle does not carry the builtin:cortex-purge extension (missing ${missing.join(
        ', '
      )}); run "node scripts/patch-engine-purge.mjs --build" before staging`
    );
  }
}


function stageEngine(coreDir, runtime) {
  const engineDir = path.join(coreDir, 'engine');
  copyTree(runtime.bundle, engineDir);
  if (!isFile(path.join(engineDir, 'rpc-entry.js'))) {
    fail(`engine bundle lost rpc-entry.js while staging: ${engineDir}`);
  }
  assertEngineCarriesPurge(engineDir);
  return hashTree(engineDir);
}

function stageDependencies(coreDir, runtime, ws) {
  const modulesDir = path.join(coreDir, 'node_modules');
  fs.mkdirSync(modulesDir, { recursive: true });
  const jitiDir = path.join(modulesDir, 'jiti');
  const typeboxDir = path.join(modulesDir, 'typebox');
  const wsDir = path.join(modulesDir, 'ws');
  copyTree(runtime.jitiDir, jitiDir);
  copyTree(runtime.typeboxDir, typeboxDir);
  copyTree(ws.real, wsDir);

  const jitiMeta = readPackageJson(jitiDir, 'jiti');
  const typeboxMeta = readPackageJson(typeboxDir, 'typebox');
  const wsMeta = readPackageJson(wsDir, 'ws');
  if (jitiMeta.version !== runtime.jitiMeta.version) {
    fail(`staged jiti version ${jitiMeta.version} != runtime ${runtime.jitiMeta.version}`);
  }
  if (typeboxMeta.version !== runtime.typeboxMeta.version) {
    fail(
      `staged typebox version ${typeboxMeta.version} != runtime ${runtime.typeboxMeta.version}`
    );
  }
  if (wsMeta.version !== ws.meta.version) {
    fail(`staged ws version ${wsMeta.version} != installed ${ws.meta.version}`);
  }
  return {
    jiti: jitiMeta.version,
    typebox: typeboxMeta.version,
    ws: wsMeta.version,
    jitiPackageJsonSha256: sha256File(path.join(jitiDir, 'package.json')),
    typeboxPackageJsonSha256: sha256File(path.join(typeboxDir, 'package.json')),
    wsPackageJsonSha256: sha256File(path.join(wsDir, 'package.json')),
  };
}

function lipoArchs(binary) {
  const commands = ['lipo', '/usr/bin/lipo'];
  let lastError;
  for (const command of commands) {
    try {
      return execFileSync(command, ['-archs', binary], { encoding: 'utf8' }).trim();
    } catch (error) {
      lastError = error;
      if (error?.code !== 'ENOENT') break;
    }
  }
  if (lastError?.code === 'ENOENT') throw new Error('lipo not found');
  throw new Error(
    String(lastError?.stderr || lastError?.message || lastError || 'lipo failed').trim()
  );
}

function verifyMacArch(binary, arch) {
  const expected = arch === 'arm64' ? 'arm64' : 'x86_64';
  let archs;
  try {
    archs = lipoArchs(binary);
  } catch (error) {
    fail(`cannot verify Node architecture with lipo: ${error.message}`);
  }
  if (!archs.split(/\s+/).filter(Boolean).includes(expected)) {
    fail(`Node binary architecture is "${archs}", expected ${expected} for ${arch}`);
  }
}

async function obtainOfficialArchive(arch) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const name = `${NODE_TARBALL_PREFIX}-${arch}.tar.gz`;
  const cachePath = path.join(CACHE_DIR, name);
  const expected = NODE_ARCHIVE_SHA256[arch];
  if (!expected) fail(`no pinned Node v${NODE_VERSION} sha256 for arch ${arch}`);

  if (isFile(cachePath)) {
    const cachedHash = sha256File(cachePath);
    if (cachedHash === expected) {
      log(`using verified cached ${name}`);
      return cachePath;
    }
    log(`discarding cached ${name}: sha256 ${cachedHash} != ${expected}`);
    fs.rmSync(cachePath, { force: true });
  }

  const url = `${NODE_DIST_BASE}/${name}`;
  log(`downloading ${url}`);
  let response;
  try {
    response = await fetch(url, { redirect: 'follow' });
  } catch (error) {
    fail(`download failed for ${url}: ${error.message}`);
  }
  if (!response.ok || !response.body) {
    fail(`download failed for ${url}: HTTP ${response.status}`);
  }

  const temporary = `${cachePath}.part-${process.pid}-${Date.now()}`;
  try {
    await pipeline(
      Readable.fromWeb(response.body),
      fs.createWriteStream(temporary, { mode: 0o600 })
    );
    const actual = sha256File(temporary);
    if (actual !== expected) {
      fail(`sha256 mismatch for ${url}: expected ${expected}, got ${actual}`);
    }
    fs.renameSync(temporary, cachePath);
    return cachePath;
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

async function stageNode(arch, archiveOption, out) {
  const expected = NODE_ARCHIVE_SHA256[arch];
  if (!expected) fail(`no pinned Node v${NODE_VERSION} sha256 for arch ${arch}`);

  const archive = archiveOption
    ? path.resolve(archiveOption)
    : await obtainOfficialArchive(arch);
  if (!isFile(archive)) fail(`Node archive not found: ${archive}`);
  const archiveHash = sha256File(archive);
  if (archiveHash !== expected) {
    fail(
      `Node archive sha256 mismatch: expected ${expected}, got ${archiveHash} (${archive})`
    );
  }

  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const extractDir = fs.mkdtempSync(path.join(CACHE_DIR, `${NODE_TARBALL_PREFIX}-${arch}-`));
  try {
    try {
      execFileSync('tar', ['-xzf', archive, '-C', extractDir], {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
    } catch (error) {
      fail(
        `failed to extract ${archive}: ` +
          String(error?.stderr || error?.message || error).trim()
      );
    }
    const extractedRoot = path.join(extractDir, `${NODE_TARBALL_PREFIX}-${arch}`);
    const sourceNode = path.join(extractedRoot, 'bin', 'node');
    const sourceLicense = path.join(extractedRoot, 'LICENSE');
    if (!isFile(sourceNode)) fail(`Node archive is missing bin/node: ${sourceNode}`);
    if (!isFile(sourceLicense)) fail(`Node archive is missing LICENSE: ${sourceLicense}`);

    const nodeTarget = path.join(out, 'node');
    fs.copyFileSync(sourceNode, nodeTarget);
    fs.chmodSync(nodeTarget, 0o755);
    const stagedHash = sha256File(nodeTarget);
    // Input integrity is proven by the pinned archive hash above. The staged
    // binary hash is recorded separately in the manifest for output checks.
    verifyMacArch(nodeTarget, arch);
    fs.copyFileSync(
      sourceLicense,
      path.join(out, 'core', 'licenses', 'node-LICENSE.txt')
    );
    return {
      archive: path.basename(archive),
      archiveHash,
      sha256: stagedHash,
      bytes: fs.statSync(nodeTarget).size,
    };
  } finally {
    fs.rmSync(extractDir, { recursive: true, force: true });
  }
}

function stageLicenses(coreDir, runtime, ws) {
  const licensesDir = path.join(coreDir, 'licenses');
  const nodeLicense = path.join(licensesDir, 'node-LICENSE.txt');
  if (!isFile(nodeLicense)) fail('Node LICENSE was not staged');
  const staged = ['node-LICENSE.txt'];

  const copyLicense = (source, name) => {
    fs.copyFileSync(source, path.join(licensesDir, name));
    staged.push(name);
  };

  for (const [name, sourceDir] of [
    ['jiti', runtime.jitiDir],
    ['typebox', runtime.typeboxDir],
    ['ws', ws.real],
  ]) {
    const license = findLicenseFile(sourceDir);
    if (license) {
      copyLicense(license, `${name}-${path.basename(license)}`);
    } else {
      warn(
        `${name} has no top-level license file; its package tree is staged verbatim`
      );
    }
  }

  const runtimeLicense = [
    path.join(runtime.root, 'LICENSE'),
    path.join(runtime.root, 'LICENSE.md'),
    path.join(runtime.root, 'packages', 'coding-agent', 'LICENSE'),
  ].find((candidate) => isFile(candidate));
  if (runtimeLicense) {
    copyLicense(runtimeLicense, `pi-coding-agent-${path.basename(runtimeLicense)}`);
  } else {
    warn('Cortex runtime root has no LICENSE file; the bundle is staged verbatim');
  }
  return staged.sort();
}

function verifyFileList(baseDirectory, entries, label, errors) {
  if (!Array.isArray(entries) || entries.length === 0) {
    errors.push(`${label}: manifest file list is empty`);
    return;
  }
  for (const entry of entries) {
    if (
      !entry ||
      typeof entry.path !== 'string' ||
      entry.path.startsWith('/') ||
      entry.path.split('/').includes('..')
    ) {
      errors.push(`${label}: invalid manifest path ${JSON.stringify(entry?.path)}`);
      continue;
    }
    const absolute = path.join(baseDirectory, entry.path);
    if (!isFile(absolute)) {
      errors.push(`${label}: missing ${entry.path}`);
      continue;
    }
    const bytes = fs.statSync(absolute).size;
    if (bytes !== entry.bytes) {
      errors.push(`${label}: size mismatch for ${entry.path}`);
    }
    if (sha256File(absolute) !== entry.sha256) {
      errors.push(`${label}: sha256 mismatch for ${entry.path}`);
    }
  }
}

function checkOutput(out, archArg, { quiet = false } = {}) {
  const errors = [];
  const check = (condition, message) => {
    if (!condition) errors.push(message);
  };

  const coreDir = path.join(out, 'core');
  const manifestPath = path.join(coreDir, MANIFEST_FILE);
  if (!isFile(manifestPath)) {
    throw new Error(`output check failed:\n- missing ${manifestPath}`);
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    throw new Error(`output check failed:\n- invalid ${manifestPath}: ${error.message}`);
  }

  check(
    manifest?.schema === MANIFEST_SCHEMA,
    `manifest schema is ${manifest?.schema}, expected ${MANIFEST_SCHEMA}`
  );
  const manifestArch = manifest?.input?.node?.arch;
  if (archArg) {
    check(archArg === manifestArch, `requested arch ${archArg} != manifest arch ${manifestArch}`);
  }
  const arch = archArg || manifestArch;
  check(arch === 'arm64' || arch === 'x64', `unsupported manifest arch: ${arch}`);
  check(
    manifest?.input?.node?.version === NODE_VERSION,
    `manifest Node version is ${manifest?.input?.node?.version}, expected ${NODE_VERSION}`
  );
  const expectedArchiveHash = NODE_ARCHIVE_SHA256[arch];
  const expectedNodeUrl = `${NODE_DIST_BASE}/${NODE_TARBALL_PREFIX}-${arch}.tar.gz`;
  check(Boolean(expectedArchiveHash), `no pinned archive sha256 for arch ${arch}`);
  check(
    manifest?.input?.node?.url === expectedNodeUrl,
    `manifest Node URL ${manifest?.input?.node?.url} != ${expectedNodeUrl}`
  );
  check(
    manifest?.input?.node?.sha256 === expectedArchiveHash,
    `manifest Node archive sha256 ${manifest?.input?.node?.sha256} != ${expectedArchiveHash}`
  );
  check(
    manifest?.input?.node?.archiveSha256 === expectedArchiveHash,
    `manifest recorded archive sha256 ${manifest?.input?.node?.archiveSha256} != ` +
      `${expectedArchiveHash}`
  );

  const nodePath = path.join(out, 'node');
  check(isFile(nodePath), `missing staged Node binary: ${nodePath}`);
  if (isFile(nodePath)) {
    const actualHash = sha256File(nodePath);
    check(
      actualHash === manifest?.output?.node?.sha256,
      `staged Node binary sha256 ${actualHash} != manifest ${manifest?.output?.node?.sha256}`
    );
    check(
      fs.statSync(nodePath).size === manifest?.output?.node?.bytes,
      'staged Node size does not match the manifest'
    );
    try {
      const archs = lipoArchs(nodePath);
      const expectedArch = arch === 'arm64' ? 'arm64' : 'x86_64';
      check(
        archs.split(/\s+/).includes(expectedArch),
        `staged Node architecture "${archs}" does not include ${expectedArch}`
      );
    } catch (error) {
      errors.push(`lipo validation failed: ${error.message}`);
    }
  }

  verifyFileList(coreDir, manifest?.output?.coreModules, 'core module', errors);
  verifyFileList(
    path.join(coreDir, 'extensions'),
    manifest?.output?.extensions,
    'extension',
    errors
  );
  verifyFileList(
    path.join(coreDir, 'engine'),
    manifest?.output?.engine?.files,
    'engine',
    errors
  );
  check(isFile(path.join(coreDir, 'cortex-core.mjs')), 'missing core/cortex-core.mjs');
  check(
    isFile(path.join(coreDir, 'engine', 'rpc-entry.js')),
    'missing core/engine/rpc-entry.js'
  );

  // Built-in payload: 破甲/红队/富江 must be in the package, not just in the repo.
  const purgeDir = path.join(coreDir, 'purge');
  const fujiangDir = path.join(coreDir, 'fujiang');
  for (const name of BUILTIN_PAYLOAD_DIRS) {
    check(
      isDirectory(path.join(coreDir, name)),
      `missing built-in payload directory core/${name}`
    );
    verifyFileList(
      path.join(coreDir, name),
      manifest?.output?.payload?.[name]?.files,
      `${name} payload`,
      errors
    );
  }
  for (const entry of REQUIRED_PURGE_ENTRIES) {
    check(fs.existsSync(path.join(purgeDir, entry)), `missing core/purge/${entry}`);
  }
  for (const entry of REQUIRED_FUJIANG_ENTRIES) {
    check(fs.existsSync(path.join(fujiangDir, entry)), `missing core/fujiang/${entry}`);
  }
  const stagedSkills = countSkillDirs(path.join(purgeDir, 'skills'));
  check(
    stagedSkills >= MIN_PURGE_SKILLS,
    `core/purge/skills has ${stagedSkills} skills, expected at least ${MIN_PURGE_SKILLS}`
  );
  const stagedCommands = countMarkdownFiles(path.join(purgeDir, 'commands'));
  check(
    stagedCommands >= MIN_PURGE_COMMANDS,
    `core/purge/commands has ${stagedCommands} commands, expected at least ${MIN_PURGE_COMMANDS}`
  );
  check(
    manifest?.output?.payload?.purge?.skills === stagedSkills,
    `manifest purge skill count ${manifest?.output?.payload?.purge?.skills} != staged ${stagedSkills}`
  );
  try {
    assertEngineCarriesPurge(path.join(coreDir, 'engine'));
  } catch (error) {
    errors.push(error.message);
  }

  for (const name of ['jiti', 'typebox', 'ws']) {
    const packagePath = path.join(coreDir, 'node_modules', name, 'package.json');
    if (!isFile(packagePath)) {
      errors.push(`missing core/node_modules/${name}/package.json`);
      continue;
    }
    try {
      const meta = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
      check(meta.name === name, `core/node_modules/${name} package name is ${meta.name}`);
      check(
        meta.version === manifest?.output?.dependencies?.[name]?.version,
        `core/node_modules/${name} version ${meta.version} != manifest ` +
          `${manifest?.output?.dependencies?.[name]?.version}`
      );
      const expectedPackageHash =
        manifest?.output?.dependencies?.[name]?.packageJsonSha256;
      if (expectedPackageHash) {
        check(
          sha256File(packagePath) === expectedPackageHash,
          `core/node_modules/${name}/package.json sha256 differs from the manifest`
        );
      }
    } catch (error) {
      errors.push(`invalid core/node_modules/${name}/package.json: ${error.message}`);
    }
  }

  for (const name of manifest?.output?.licenses || []) {
    check(isFile(path.join(coreDir, 'licenses', name)), `missing staged license ${name}`);
  }

  // Compare the manifest against the current inputs when they are available.
  // A stale staging tree must be restaged rather than silently packaged.
  if (isDirectory(SERVER_DIR)) {
    const sourceModules = fs
      .readdirSync(SERVER_DIR, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.mjs'))
      .map((entry) => entry.name)
      .sort();
    const stagedModules = (manifest?.output?.coreModules || [])
      .map((entry) => entry.path)
      .sort();
    check(
      JSON.stringify(sourceModules) === JSON.stringify(stagedModules),
      'staged core module list differs from server/*.mjs (restage required)'
    );
    for (const name of sourceModules) {
      const staged = path.join(coreDir, name);
      if (isFile(staged) && sha256File(staged) !== sha256File(path.join(SERVER_DIR, name))) {
        errors.push(`core module ${name} is stale versus server/${name}`);
      }
    }

    const extensionSource = path.join(SERVER_DIR, 'extensions');
    if (isDirectory(extensionSource)) {
      const sourceExtensions = fs.readdirSync(extensionSource).sort();
      const stagedExtensions = [
        ...new Set(
          (manifest?.output?.extensions || []).map((entry) =>
            String(entry.path).split('/')[0]
          )
        ),
      ].sort();
      check(
        JSON.stringify(sourceExtensions) === JSON.stringify(stagedExtensions),
        'staged extension list differs from server/extensions (restage required)'
      );
      for (const name of sourceExtensions) {
        const source = path.join(extensionSource, name);
        const staged = path.join(coreDir, 'extensions', name);
        if (isFile(source) && isFile(staged) && sha256File(source) !== sha256File(staged)) {
          errors.push(`extension ${name} is stale versus server/extensions/${name}`);
        }
      }
    }

    for (const name of BUILTIN_PAYLOAD_DIRS) {
      const source = path.join(SERVER_DIR, name);
      if (!isDirectory(source)) {
        errors.push(`missing built-in payload source server/${name}`);
        continue;
      }
      const sourceFiles = hashShippedTree(source);
      const stagedFiles = hashTree(path.join(coreDir, name));
      const sourceSignature = JSON.stringify(
        sourceFiles.map((entry) => [entry.path, entry.sha256])
      );
      const stagedSignature = JSON.stringify(
        stagedFiles.map((entry) => [entry.path, entry.sha256])
      );
      if (sourceSignature !== stagedSignature) {
        errors.push(`staged ${name} payload is stale versus server/${name} (restage required)`);
      }
    }
  }

  const rootPackagePath = path.join(ROOT, 'package.json');
  if (isFile(rootPackagePath) && isFile(path.join(coreDir, 'node_modules', 'ws', 'package.json'))) {
    try {
      const rootPackage = JSON.parse(fs.readFileSync(rootPackagePath, 'utf8'));
      const declared = rootPackage?.dependencies?.ws;
      check(
        typeof declared === 'string' && declared.trim().length > 0,
        'root package.json no longer declares dependencies.ws'
      );
      const wsMeta = JSON.parse(
        fs.readFileSync(path.join(coreDir, 'node_modules', 'ws', 'package.json'), 'utf8')
      );
      const declaredMajor = semverMajor(declared);
      const installedMajor = semverMajor(wsMeta.version);
      if (declaredMajor !== null && installedMajor !== null) {
        check(
          declaredMajor === installedMajor,
          `staged ws major ${installedMajor} != declared ${declared}`
        );
      }
    } catch (error) {
      errors.push(`ws declared-dependency check failed: ${error.message}`);
    }
  }

  for (const name of FORBIDDEN_STAGED_DIRS) {
    check(!fs.existsSync(path.join(coreDir, name)), `forbidden staged directory core/${name}`);
  }
  for (const name of fs.readdirSync(out).sort()) {
    check(
      [MARKER_FILE, 'core', 'node'].includes(name),
      `unexpected top-level staged entry ${name}`
    );
  }
  check(isFile(path.join(out, MARKER_FILE)), `missing staging marker ${MARKER_FILE}`);
  for (const file of listFiles(out)) {
    const relative = path.relative(out, file).split(path.sep).join('/');
    if (/\.(?:tar|tgz|tar\.gz)$/i.test(file)) {
      errors.push(`archive must not be staged: ${relative}`);
    }
    if (relative.split('/').includes('.cortex')) {
      errors.push(`account/HOME state must not be staged: ${relative}`);
    }
    if (isCachePath(relative)) {
      errors.push(`cache content must not be staged: ${relative}`);
    }
    if (relative.split('/').some((part) => isSecretFileName(part))) {
      errors.push(`credential file must not be staged: ${relative}`);
    }
  }
  errors.push(...scanTreeForSecrets(out, { label: 'staged package' }));

  if (errors.length) {
    throw new Error(`output check failed:\n- ${errors.join('\n- ')}`);
  }
  if (!quiet) {
    log(`verified ${out}`);
    log(`  node: v${NODE_VERSION} ${arch} archive-sha256=${expectedArchiveHash}`);
    log(`        staged binary sha256=${manifest.output.node.sha256}`);
    log(
      `  core modules: ${(manifest.output.coreModules || []).length}; ` +
        `extensions: ${(manifest.output.extensions || []).length}; ` +
        `engine files: ${(manifest.output.engine?.files || []).length}`
    );
    log(
      `  built-in payload: purge ${manifest.output.payload?.purge?.version} ` +
        `(${manifest.output.payload?.purge?.skills} skills, ` +
        `${manifest.output.payload?.purge?.commands} commands, ` +
        `${(manifest.output.payload?.purge?.files || []).length} files); ` +
        `fujiang ${manifest.output.payload?.fujiang?.version} ` +
        `(${(manifest.output.payload?.fujiang?.files || []).length} files)`
    );
    log('  credentials/caches: none staged (scanned)');
    log(
      `  deps: jiti@${manifest.output.dependencies.jiti.version}, ` +
        `typebox@${manifest.output.dependencies.typebox.version}, ` +
        `ws@${manifest.output.dependencies.ws.version}`
    );
    log('  layout: core/ + node -> Contents/Resources/resources/{core,node}');
  }
  return { manifest, arch };
}

async function stage(options) {
  const arch = resolveArch(options.arch);
  const runtime = validateRuntimeRoot(options.runtimeRoot);
  const ws = resolveRootWs();
  const out = path.resolve(options.out);
  assertSafeOut(out);
  prepareOut(out, options.force);

  let completed = false;
  try {
    const { coreDir, moduleEntries } = stageCore(out);
    const engineFiles = stageEngine(coreDir, runtime);
    const payload = stageBuiltinPayload(coreDir);
    const dependencies = stageDependencies(coreDir, runtime, ws);
    const node = await stageNode(arch, options.nodeArchive, out);
    const licenses = stageLicenses(coreDir, runtime, ws);

    const manifest = {
      schema: MANIFEST_SCHEMA,
      generatedAt: new Date().toISOString(),
      input: {
        runtimeRoot: runtime.root,
        node: {
          version: NODE_VERSION,
          arch,
          url: `${NODE_DIST_BASE}/${NODE_TARBALL_PREFIX}-${arch}.tar.gz`,
          sha256: NODE_ARCHIVE_SHA256[arch],
          archive: node.archive,
          archiveSha256: node.archiveHash,
        },
        ws: {
          declared: ws.declared,
          installedVersion: ws.meta.version,
          source: 'root package.json dependencies.ws -> node_modules/ws',
        },
      },
      output: {
        node: { path: 'node', bytes: node.bytes, sha256: node.sha256 },
        coreModules: moduleEntries.map((name) =>
          fileEntry(path.join(coreDir, name), coreDir)
        ),
        extensions: hashTree(path.join(coreDir, 'extensions')),
        engine: { rpcEntry: 'rpc-entry.js', files: engineFiles },
        payload: {
          purge: {
            version: payload.purge.version,
            skills: payload.purge.skills,
            commands: payload.purge.commands,
            files: payload.purge.files,
          },
          fujiang: {
            version: payload.fujiang.version,
            files: payload.fujiang.files,
          },
          skipped: payload.skipped,
        },
        dependencies: {
          jiti: {
            version: dependencies.jiti,
            packageJsonSha256: dependencies.jitiPackageJsonSha256,
          },
          typebox: {
            version: dependencies.typebox,
            packageJsonSha256: dependencies.typeboxPackageJsonSha256,
          },
          ws: {
            version: dependencies.ws,
            declared: ws.declared,
            packageJsonSha256: dependencies.wsPackageJsonSha256,
          },
        },
        licenses,
      },
      layout: {
        core: 'core',
        node: 'node',
        rustResourceLayout: [
          'Contents/Resources/resources/core',
          'Contents/Resources/resources/node',
        ],
        tauriConfig: TAURI_CONFIG,
      },
      exclusions: [
        'API keys / model credentials: ~/.cortex/agent/auth.json, models.json, .env, *.pem, *.key',
        'user caches and session state: ~/.cortex sessions, session-search.db, conversations.json, runs.json, rag.json, logs',
        'build caches: .cache/, node_modules/.cache, __pycache__, .DS_Store, archives',
        'HOME copies and the downloaded Node archives',
      ],
      included: [
        'server/*.mjs (Cortex Core)',
        'server/extensions (built-in extensions, e.g. subagent)',
        'server/purge (破甲规则 + redteam 引擎 + skills + commands + presets + 作战台)',
        'server/fujiang (富江人格提示词)',
        'core/engine (Cortex runtime bundle with builtin:cortex-purge)',
        'core/node_modules (jiti, typebox, ws + purge shim) and the standalone Node binary',
      ],
    };
    fs.writeFileSync(
      path.join(coreDir, MANIFEST_FILE),
      `${JSON.stringify(manifest, null, 2)}\n`
    );

    checkOutput(out, arch, { quiet: true });
    completed = true;

    log(`staged desktop resources at ${out}`);
    log(
      `  core modules: ${moduleEntries.length}; engine files: ${engineFiles.length}; ` +
        `node: v${NODE_VERSION} ${arch}`
    );
    log(
      `  built-in payload: purge ${payload.purge.version} ` +
        `(${payload.purge.skills} skills, ${payload.purge.commands} commands, ` +
        `${payload.purge.files.length} files); fujiang ${payload.fujiang.version} ` +
        `(${payload.fujiang.files.length} files)`
    );
    if (payload.skipped.length) {
      log(`  skipped cache/scratch entries: ${payload.skipped.length}`);
    }
    log(
      `  verify: node scripts/prepare-app-resources.mjs --check --out ${path.relative(
        process.cwd(),
        out
      ) || out}`
    );
    log('  build:  CORTEX_RUNTIME_ROOT=... pnpm tauri build');
  } finally {
    if (!completed && !process.env.CORTEX_KEEP_STAGING) {
      fs.rmSync(out, { recursive: true, force: true });
    }
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    usage();
    return;
  }
  if (process.platform !== 'darwin') {
    fail(`this desktop package is macOS-only (host platform: ${process.platform})`);
  }
  const out = path.resolve(options.out);
  if (options.check) {
    checkOutput(out, options.arch);
    return;
  }
  if (!options.runtimeRoot) {
    fail('--runtime-root or CORTEX_RUNTIME_ROOT (verified Cortex runtime root) is required');
  }
  await stage(options);
}

main().catch((error) => {
  console.error(`[desktop] failed: ${error.message}`);
  process.exitCode = 1;
});
