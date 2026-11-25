#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { loadLock, verifyIntegrity, sha256File } from '../build-cortex-runtime.mjs';

const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const loaderHash = '4a42a4b546aede9d1bc42b4595818e2dcfe06bbfde9c0ffd598c031df4d4b34b';
const patchedLoaderHash = '53e5dd03ff2ffc152387e218ea9cde629770f99ffa02efe7f6f994f0d430e1b0';
const catalogPrefix = 'package/dist/providers/data/';

// Parse the verified npm tarball without allowing links or paths outside the catalog.
export function catalogFiles(archive) {
  const tar = gunzipSync(archive, { maxOutputLength: 128 * 1024 * 1024 });
  const files = new Map();
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (start, length) => header.subarray(start, start + length).toString('utf8').split('\0')[0];
    const name = field(0, 100);
    const prefix = field(345, 155);
    const full = prefix ? `${prefix}/${name}` : name;
    const sizeText = field(124, 12).trim();
    if (!/^[0-7]+$/.test(sizeText)) throw new Error('invalid tar size');
    const size = Number.parseInt(sizeText, 8);
    const dataStart = offset + 512;
    if (!Number.isSafeInteger(size) || dataStart + size > tar.length) throw new Error('truncated tar entry');
    if (full.startsWith(catalogPrefix)) {
      const relative = full.slice(catalogPrefix.length);
      const parts = relative.split('/');
      if (!relative || parts.some((part) => !part || part === '.' || part === '..' || part.includes('\\')) || !['0', '\0'].includes(String.fromCharCode(header[156]))) {
        throw new Error(`unsafe catalog entry: ${full}`);
      }
      if (files.has(relative)) throw new Error(`duplicate catalog entry: ${full}`);
      files.set(relative, tar.subarray(dataStart, dataStart + size));
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  if (!files.size) throw new Error('catalog data missing from archive');
  return files;
}

export function applyDesktopPatch(runtime, loader, patch, run = execFileSync) {
  run('git', ['apply', '--whitespace=nowarn', patch], { cwd: runtime, stdio: 'inherit' });
  if (sha256File(loader) !== patchedLoaderHash) throw new Error('desktop compatibility patch did not produce the expected loader');
}

export async function prepare(root, { ci = process.env.CI, explicit = false } = {}) {
  const resolved = fs.realpathSync(root);
  if (ci !== 'true' && !explicit) throw new Error('requires CI=true or --root pointing to an isolated checkout');
  if (explicit && resolved === fs.realpathSync(sourceRoot)) throw new Error('--root must be an isolated checkout');
  const runtime = path.join(resolved, 'runtime');
  if (explicit && fs.realpathSync(runtime) === fs.realpathSync(path.join(sourceRoot, 'runtime'))) throw new Error('runtime must not point to the active checkout');
  const runtimeReal = fs.realpathSync(runtime);
  const loader = path.join(runtimeReal, 'packages/coding-agent/src/core/extensions/loader.ts');
  const providers = path.join(runtimeReal, 'packages/ai/src/providers');
  if (fs.realpathSync(providers) !== providers || fs.realpathSync(loader) !== loader) throw new Error('runtime source paths must not contain symlinks');
  const data = path.join(providers, 'data');
  for (const required of ['package.json', 'package-lock.json']) {
    if (!fs.statSync(path.join(runtime, required)).isFile()) throw new Error(`missing runtime ${required}`);
  }
  if (fs.existsSync(data) || fs.existsSync(path.join(runtime, 'node_modules'))) throw new Error('runtime data or node_modules already exists; use a clean isolated checkout');
  if (sha256File(loader) !== loaderHash) throw new Error('runtime loader differs from the exact input for desktop compatibility patch');
  const patch = path.join(resolved, 'scripts/cortex-runtime/desktop-flag-compat.patch');
  if (sha256File(patch) !== '9639f760405110305015dafabf8cdfb49336a5c613ddef6588ba231c6ed050fd') throw new Error('desktop compatibility patch hash mismatch');
  const lock = loadLock(path.join(resolved, 'scripts/cortex-runtime/lock.json'));
  const response = await fetch(lock.catalog.url, { signal: AbortSignal.timeout(300_000) });
  if (!response.ok) throw new Error(`catalog download failed: HTTP ${response.status}`);
  const archive = Buffer.from(await response.arrayBuffer());
  // Existing verifier operates on a file; create exclusively inside this checkout.
  const archivePath = path.join(runtime, '.ci-catalog.tgz');
  fs.writeFileSync(archivePath, archive, { flag: 'wx' });
  verifyIntegrity(archivePath, lock.catalog.integrity);
  const files = catalogFiles(archive);
  for (const [name, content] of files) {
    const target = path.join(data, ...name.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, { flag: 'wx' });
  }
  fs.unlinkSync(archivePath);
  applyDesktopPatch(runtime, loader, patch);
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  execFileSync(npm, ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: runtime, stdio: 'inherit' });
  execFileSync(npm, ['run', 'build:offline'], { cwd: runtime, stdio: 'inherit' });
  console.log(`[prepare-runtime] built runtime in ${runtime}; catalog files: ${files.size}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length !== 0 && (args.length !== 2 || args[0] !== '--root' || !args[1])) {
    console.error('Usage: node scripts/ci/prepare-runtime.mjs [--root ISOLATED_CHECKOUT]');
    process.exitCode = 1;
  } else {
    prepare(args[1] || sourceRoot, { explicit: args.length === 2 }).catch((error) => {
      console.error(`[prepare-runtime] ${error.message}`);
      process.exitCode = 1;
    });
  }
}
