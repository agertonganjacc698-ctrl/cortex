import { spawn } from 'node:child_process';
import path from 'node:path';
import { createMacToolSandbox } from './tool-process-sandbox.mjs';

/**
 * Restricted shell executor. The caller must obtain a one-shot network mode
 * from the trusted post-hook turn ticket before calling this function.
 */
export async function runSandboxedShell({ scope, command, network, onData, signal, timeout, shell = '/bin/sh', shellArgs = ['-c'], commandTransport = 'argv' }) {
  if (!scope || !scope.turnId || !scope.profileId || !scope.sessionId) throw new Error('缺少有效任务隔离范围');
  if (typeof command !== 'string' || typeof onData !== 'function') throw new TypeError('invalid shell request');
  if (signal?.aborted) throw new Error('aborted');
  if (!['argv', 'stdin'].includes(commandTransport)) throw new Error('不支持的 shell 命令传输');
  const fromStdin = commandTransport === 'stdin';
  const spec = createMacToolSandbox({ ...scope, executable: shell, args: fromStdin ? shellArgs : [...shellArgs, command], network, stdin: fromStdin ? 'pipe' : 'ignore' });
  if (!scope.nodePath || !scope.workerPath) throw new Error('缺少受管 shell 监督器');
  const watchdog = path.join(path.dirname(scope.workerPath), 'tool-shell-watchdog.mjs');
  const child = spawn(scope.nodePath, [watchdog], { cwd: spec.options.cwd, env: spec.options.env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.on('error', () => {});
  child.stdin.write(JSON.stringify({ command: spec.command, args: spec.args, cwd: spec.options.cwd, env: spec.options.env, input: fromStdin ? command : null }) + '\n');
  let timeoutHandle, killHandle, timedOut = false, aborted = false;
  const terminate = () => {
    if (!child.pid) return;
    try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch {} }
    // A detached grandchild may retain inherited pipes after the supervised
    // group has exited. Do not let those descriptors keep cancellation open.
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.stdin?.destroy();
    killHandle = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 1000);
    killHandle.unref?.();
  };
  const abort = () => { aborted = true; terminate(); };
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  if (Number.isFinite(timeout) && timeout > 0) timeoutHandle = setTimeout(() => { timedOut = true; terminate(); }, timeout * 1000);
  child.stdout?.on('data', onData);
  child.stderr?.on('data', onData);
  try {
    const result = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signalCode) => resolve({ code, signalCode }));
    });
    if (aborted) throw new Error('aborted');
    if (timedOut) throw new Error(`timeout:${timeout}`);
    return { exitCode: result.code ?? 1 };
  } finally {
    if ((timedOut || aborted) && child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
    if (timeoutHandle) clearTimeout(timeoutHandle);
    if (killHandle) clearTimeout(killHandle);
    signal?.removeEventListener('abort', abort);
  }
}
