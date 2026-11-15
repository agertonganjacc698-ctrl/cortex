#!/usr/bin/env node
/**
 * Collect everything Cortex needs at runtime into src-tauri/resources so the
 * packaged .app is self-contained:
 *   - the Cortex Core server
 *   - the local engine bundle (RPC entry + chunks)
 *   - the `ws` dependency (resolved next to the server)
 *   - a standalone Node binary
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RESOURCES = path.join(ROOT, 'src-tauri', 'resources');
const CORE_DIR = path.join(RESOURCES, 'core');
const CACHE_DIR = path.join(ROOT, '.cache');

const version = process.version; // e.g. v26.0.0
const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
const platform = 'darwin';
const nodeName = `node-${version}-${platform}-${arch}`;
const tarball = `${nodeName}.tar.gz`;
const nodeUrl = `https://nodejs.org/dist/${version}/${tarball}`;

function log(message) {
  console.log(`[prepare] ${message}`);
}

function copyDir(source, target) {
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.cpSync(source, target, { recursive: true, dereference: true });
}

async function downloadFile(url, destination) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  fs.writeFileSync(destination, buffer);
}

async function ensureStandaloneNode() {
  const nodeTarget = path.join(RESOURCES, 'node');
  if (fs.existsSync(nodeTarget)) {
    log('standalone node already present');
    return;
  }

  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const archive = path.join(CACHE_DIR, tarball);
  if (!fs.existsSync(archive)) {
    log(`downloading ${nodeUrl}`);
    try {
      await downloadFile(nodeUrl, archive);
    } catch (error) {
      console.warn(
        `[prepare] 无法下载独立 Node（${error.message}），回退到当前 node 可执行文件。` +
          ' 分发包在未安装 Node 的机器上可能无法运行。'
      );
      fs.copyFileSync(process.execPath, nodeTarget);
      fs.chmodSync(nodeTarget, 0o755);
      return;
    }
  }

  const extractDir = path.join(CACHE_DIR, nodeName);
  if (!fs.existsSync(extractDir)) {
    log(`extracting ${tarball}`);
    execFileSync('tar', ['-xzf', archive, '-C', CACHE_DIR], { stdio: 'inherit' });
  }
  fs.copyFileSync(path.join(extractDir, 'bin', 'node'), nodeTarget);
  fs.chmodSync(nodeTarget, 0o755);
  log('standalone node bundled');
}

async function main() {
  fs.mkdirSync(CORE_DIR, { recursive: true });

  // Core server
  fs.copyFileSync(
    path.join(ROOT, 'server', 'cortex-core.mjs'),
    path.join(CORE_DIR, 'cortex-core.mjs')
  );
  log('cortex-core.mjs copied');

  // Extensions shipped with Cortex Core (subagent tool).
  copyDir(
    path.join(ROOT, 'server', 'extensions'),
    path.join(CORE_DIR, 'extensions')
  );
  log('core extensions copied');

  // Engine bundle
  copyDir(
    path.join(ROOT, 'runtime', 'packages', 'coding-agent', 'dist', 'bundle'),
    path.join(CORE_DIR, 'engine')
  );
  log('engine bundle copied');

  // ws (resolve pnpm symlink)
  const wsSource = fs.realpathSync(path.join(ROOT, 'node_modules', 'ws'));
  copyDir(wsSource, path.join(CORE_DIR, 'node_modules', 'ws'));
  log('ws package copied');

  // jiti is loaded at runtime by the engine's extension loader (extensions).
  const jitiSource = path.join(ROOT, 'runtime', 'node_modules', 'jiti');
  if (fs.existsSync(jitiSource)) {
    copyDir(jitiSource, path.join(CORE_DIR, 'node_modules', 'jiti'));
    log('jiti package copied');
  }

  // typebox is used by the subagent extension's tool schema.
  const typeboxSource = path.join(ROOT, 'runtime', 'node_modules', 'typebox');
  if (fs.existsSync(typeboxSource)) {
    copyDir(typeboxSource, path.join(CORE_DIR, 'node_modules', 'typebox'));
    log('typebox package copied');
  }

  await ensureStandaloneNode();

  const nodeStat = fs.statSync(path.join(RESOURCES, 'node'));
  log(`done (node binary ${(nodeStat.size / 1048576).toFixed(1)} MB)`);
  log(`resources: ${RESOURCES}`);
  log(`workspace default: ${os.homedir()}/Desktop/cortex (if present) else ${os.homedir()}`);
}

main().catch((error) => {
  console.error('[prepare] failed:', error);
  process.exit(1);
});
