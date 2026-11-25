import { spawn } from 'node:child_process';
import { createMacToolSandbox } from './tool-process-sandbox.mjs';

/**
 * Fixed file operations executed by a separate Seatbelt child. scope() must
 * return the current host-authorized immutable turn and trusted worker paths.
 * No fallback to in-process fs occurs if launch or validation fails.
 */
export function createSandboxFileOperations(scope) {
  function start(action, file, content, signal) {
    if (signal?.aborted) throw new Error('Operation aborted');
    const current = scope();
    if (!current || !current.turnId || !current.profileId || !current.sessionId) throw new Error('缺少有效任务隔离范围');
    const spec = createMacToolSandbox({
      ...current, executable: current.nodePath, args: [current.workerPath],
      trustedReadFiles: [...(current.trustedReadFiles || []), current.workerPath],
      network: 'none', stdin: 'pipe',
    });
    const effectiveSignal = signal && current.sandboxSignal ? AbortSignal.any([signal, current.sandboxSignal]) : signal || current.sandboxSignal;
    if (effectiveSignal?.aborted) throw new Error('Operation aborted');
    const child = spawn(spec.command, spec.args, { ...spec.options, signal: effectiveSignal });
    let stderr = '';
    child.stderr.on('data', (chunk) => { if (stderr.length < 1024) stderr += String(chunk).slice(0, 1024 - stderr.length); });
    const done = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => code === 0 ? resolve() : reject(new Error(stderr.trim() || '受限文件操作失败')));
    });
    // Install a handler immediately; callers may be consuming stdout while the
    // child exits, and late attachment would produce an unhandled rejection.
    done.catch(() => {});
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ action, path: file, ...(content === undefined ? {} : { content }) }));
    return { child, done };
  }
  async function* stream(file, { signal } = {}) {
    const { child, done } = start('read', file, undefined, signal);
    try { for await (const chunk of child.stdout) yield chunk; await done; }
    finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); }
  }
  async function collect(action, file, content, signal) {
    const { child, done } = start(action, file, content, signal);
    const chunks = [];
    for await (const chunk of child.stdout) chunks.push(chunk);
    await done;
    return Buffer.concat(chunks);
  }
  return {
    readFile: (file) => collect('read', file),
    createReadStream: stream,
    sniff: (file) => collect('sniff', file),
    accessRead: (file) => collect('access-read', file).then(() => {}),
    accessWrite: (file) => collect('access-write', file).then(() => {}),
    writeFile: (file, content) => collect('write', file, content).then(() => {}),
    mkdir: (dir) => collect('mkdir', dir).then(() => {}),
  };
}
