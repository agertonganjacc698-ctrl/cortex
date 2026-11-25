import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { execFile, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { desktopCoreBuild } from './desktop-core-build.mjs';

const exec = promisify(execFile);
const directory = path.dirname(fileURLToPath(import.meta.url));
const core = path.join(directory, 'cortex-core.mjs');
const runtimeDir = path.join(os.homedir(), '.cortex');
const port = Number(process.env.CORTEX_PORT || 8765);
const waiting = { state: 'waiting', message: '旧版 Core 正在完成当前任务，空闲后会自动切换。' };
const legacy = { state: 'legacy', message: '旧版 Core 仍有会话或任务。完成后可自动切换，也可手动切换。' };
const occupied = { state: 'blocked', message: `端口 ${port} 已被其他进程使用，无法启动 Cortex Core。` };

async function health() {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(650), redirect: 'error', headers: { Connection: 'close' },
    });
    return response.ok ? await response.json() : null;
  } catch { return null; }
}

function portOpen() {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.setTimeout(500);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
    socket.once('timeout', () => { socket.destroy(); resolve(true); });
  });
}

async function listenerOwner() {
  const { stdout } = await exec('/usr/sbin/lsof', ['-nP', '-a', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpu'], { timeout: 1800 });
  const lines = stdout.split('\n');
  const pids = lines.filter((line) => /^p\d+$/.test(line)).map((line) => Number(line.slice(1)));
  const uids = lines.filter((line) => /^u\d+$/.test(line)).map((line) => Number(line.slice(1)));
  if (pids.length !== 1) return null;
  return { pid: pids[0], uid: uids.length === 1 ? uids[0] : null };
}

/** Process titles that are unambiguously some Cortex Core build. */
function isCortexCoreCommand(command) {
  if (!command) return false;
  // Current bundle layout (also matches a moved/translocated .app).
  if (/\/Cortex\.app\/Contents\/Resources\/resources\/node \/.+\/Cortex\.app\/Contents\/Resources\/resources\/core\/cortex-core\.mjs$/.test(command)) return true;
  // Legacy layout kept in sync by update-app.sh.
  if (/\/Cortex\.app\/Contents\/Resources\/resources\/node \/.+\/Cortex\.app\/Contents\/Resources\/core\/cortex-core\.mjs$/.test(command)) return true;
  // System node running a bundled core.
  if (/^(?:\/(?:opt\/homebrew|usr\/local|usr\/bin)\/\S*\/)?(?:node|nodejs) \/.+\/Cortex\.app\/Contents\/Resources\/(?:resources\/)?core\/cortex-core\.mjs$/.test(command)) return true;
  // Dev checkout (manager spawned by the repo).
  if (/^\S*(?:node|nodejs) \S*\/server\/cortex-core\.mjs$/.test(command)) return true;
  return false;
}

/**
 * Identify the process that currently owns the port.
 *
 * The lock file is only a hint: a losing double-launch (or a crash) can leave it
 * missing or stale, which used to make every update fail with "无法验证占用端口
 * 的旧 Core". The listener itself is authoritative — lsof owner + same uid +
 * a Cortex Core process title, with the listener's own /health as the fallback
 * when ps details are restricted.
 */
async function identifyListener() {
  if (process.platform !== 'darwin' || typeof process.getuid !== 'function') return null;
  try {
    const owner = await listenerOwner();
    if (!owner) return null;
    const pid = owner.pid;
    let uid = owner.uid;
    let command = '';
    try {
      const { stdout } = await exec('/bin/ps', ['-ww', '-p', String(pid), '-o', 'uid=,command='], { timeout: 1800 });
      const parsed = stdout.trim().match(/^(\d+)\s+(.+)$/);
      if (parsed) {
        uid = Number(parsed[1]);
        command = parsed[2];
      }
    } catch {}
    if (uid !== null && uid !== process.getuid()) return null;
    let verified = isCortexCoreCommand(command);
    if (!verified) {
      // ps can be restricted under some MDM/privacy settings. Accept the
      // listener only when it answers as the expected Cortex Core on our port.
      const running = await health();
      verified = Boolean(
        running &&
        running.server === 'cortex-core' &&
        running.port === port &&
        (running.pid === undefined || running.pid === pid)
      );
    }
    if (!verified) return null;
    // Repair a missing/stale lock so the next probe (and future updates) sees
    // this PID without relying on ps again.
    try {
      const lock = path.join(runtimeDir, 'core.lock');
      const current = await fs.readFile(lock, 'utf8').catch(() => '');
      if (current.trim() !== String(pid)) await fs.writeFile(lock, String(pid));
    } catch {}
    return pid;
  } catch { return null; }
}

async function legacyIdle(pid) {
  try {
    await exec('/usr/bin/pgrep', ['-P', String(pid)], { timeout: 1800 });
    return false;
  } catch (error) {
    if (error.code !== 1) return false;
  }
  try {
    await exec('/usr/sbin/lsof', ['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:ESTABLISHED', '-Fp'], { timeout: 1800 });
    return false;
  } catch (error) {
    return error.code === 1 && !error.stderr?.trim();
  }
}

async function spawnCore(build) {
  await fs.mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  const log = await fs.open(path.join(runtimeDir, 'core.log'), 'a', 0o600);
  let child;
  try {
    child = spawn(process.execPath, [core], { stdio: ['ignore', log.fd, log.fd], detached: true });
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    child.unref();
  } finally {
    await log.close();
  }
  for (let i = 0; i < 36; i += 1) {
    if ((await health())?.buildId === build) return { state: 'ready' };
    await delay(125);
  }
  return { state: 'blocked', message: '新版 Core 未能启动，请重试连接。' };
}

async function waitForCoreExit(pid, build, attempts = 40) {
  for (let i = 0; i < attempts; i += 1) {
    if (!await portOpen()) {
      // Wait for Core's exit hook to release ownership as well as its listener.
      const owner = await fs.readFile(path.join(runtimeDir, 'core.lock'), 'utf8').catch(() => '');
      if (owner.trim() !== String(pid)) return spawnCore(build);
    }
    await delay(100);
  }
  return null;
}

async function signalCore(pid, signal) {
  try { process.kill(pid, signal); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}

// A legacy Core that refuses SIGUSR2 while it looks busy may simply be an old
// build whose idle probe is broken (1.1.36/1.1.40 threw before the UI ever
// closed its idle sockets). After a grace period, surface the manual switch
// instead of leaving the banner on "旧版 Core 正在完成当前任务" forever.
const handoffMarker = path.join(runtimeDir, 'core-handoff.json');
const handoffGraceMs = Number(process.env.CORTEX_HANDOFF_GRACE_MS || 15_000);
async function readHandoffMarker() {
  try { return JSON.parse(await fs.readFile(handoffMarker, 'utf8')); } catch { return null; }
}
async function writeHandoffMarker(data) {
  try { await fs.writeFile(handoffMarker, JSON.stringify(data)); } catch {}
}
async function clearHandoffMarker() {
  try { await fs.rm(handoffMarker, { force: true }); } catch {}
}

async function ensureCore(forceLegacy) {
  const build = desktopCoreBuild(directory, process.env.CORTEX_ENGINE_ENTRY);
  const running = await health();
  if (running?.server === 'cortex-core' && running.buildId === build && !running.retiring) {
    await clearHandoffMarker();
    return { state: 'ready' };
  }
  if (!running && !await portOpen()) return spawnCore(build);
  if (running?.server !== 'cortex-core' || running.status !== 'ok' || running.port !== port) return occupied;
  const pid = await identifyListener();
  // macOS may omit process details under restrictions. Never signal a
  // listener we could not verify, even after explicit confirmation.
  if (!pid) return { state: 'blocked', message: '无法验证占用端口的旧 Core。请退出旧版 Cortex 后重试。' };
  if (await identifyListener() !== pid) return waiting;
  const supportsHandoff = running.desktopHandoff === 1;
  const idle = await legacyIdle(pid);

  // Explicit confirmation: stop the old Core outright. Handoff is only an
  // optimisation; a broken handoff (e.g. 1.1.36's "state is not defined" in the
  // SIGUSR2 idle check) must never trap the user on "旧版 Core 正在完成当前任务".
  if (forceLegacy) {
    await signalCore(pid, 'SIGTERM');
    let restarted = await waitForCoreExit(pid, build, 60);
    if (restarted) return restarted;
    if (idle) {
      await signalCore(pid, 'SIGKILL');
      restarted = await waitForCoreExit(pid, build, 30);
      if (restarted) return restarted;
    }
    return { state: 'blocked', message: '旧版 Core 未响应切换请求。请手动退出旧版 Cortex 后重试。' };
  }

  if (!supportsHandoff) {
    if (!idle) return legacy;
    await signalCore(pid, 'SIGTERM');
    return (await waitForCoreExit(pid, build)) || waiting;
  }

  await signalCore(pid, 'SIGUSR2');
  const handedOff = await waitForCoreExit(pid, build, 25);
  if (handedOff) {
    await clearHandoffMarker();
    return handedOff;
  }
  // Busy Core keeps accepting work; the launcher retries after the current
  // task finishes. If the refusal persists past the grace window, offer the
  // manual switch — an old build with a broken idle probe would otherwise sit
  // on "旧版 Core 正在完成当前任务" forever.
  if (!idle) {
    const now = Date.now();
    const marker = await readHandoffMarker();
    if (!marker || marker.pid !== pid) {
      await writeHandoffMarker({ pid, since: now, attempts: 1 });
      return waiting;
    }
    const attempts = Number(marker.attempts || 1) + 1;
    await writeHandoffMarker({ pid, since: marker.since || now, attempts });
    if (now - Number(marker.since || now) >= handoffGraceMs) return legacy;
    return waiting;
  }
  // Idle but the handoff was ignored: force the switch instead of waiting
  // forever on a Core that will never retire.
  await signalCore(pid, 'SIGTERM');
  const forced = await waitForCoreExit(pid, build, 60);
  await clearHandoffMarker();
  if (forced) return forced;
  return {
    state: 'blocked',
    message: '旧版 Core 未响应升级请求。请手动退出旧版 Cortex 后重试。',
  };
}

try {
  console.log(JSON.stringify(await ensureCore(process.argv.includes('--confirm-legacy-restart'))));
} catch (error) {
  console.log(JSON.stringify({ state: 'blocked', message: `无法启动 Cortex Core：${error.message}` }));
}
