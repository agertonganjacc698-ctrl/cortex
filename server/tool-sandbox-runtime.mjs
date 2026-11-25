import fs from 'node:fs';
import { createTurnTickets } from './tool-turn-tickets.mjs';
import { createSandboxFileOperations } from './tool-file-ops.mjs';
import { runSandboxedShell } from './tool-shell-ops.mjs';

// Only a host-created configuration and the private RPC may establish scope.
export function createToolSandbox(config) {
  if (!config || config.version !== 1 || typeof config.interactive !== 'boolean' ||
      !['generation', 'profileId', 'sessionId', 'workspace', 'hostHome', 'scratch', 'nodePath', 'workerPath'].every(k => typeof config[k] === 'string' && config[k]) ||
      !Number.isInteger(config.corePort) || typeof config.initialReadOnly !== 'boolean') throw new Error('invalid host sandbox configuration');
  const workspace = fs.realpathSync.native(config.workspace);
  const fixed = Object.freeze({ ...config, workspace, trustedReadFiles: Object.freeze([...(config.trustedReadFiles || []), config.nodePath, config.workerPath]), trustedReadRoots: Object.freeze([...(config.trustedReadRoots || [])]), sensitiveFiles: Object.freeze([...(config.sensitiveFiles || [])]) });
  const tickets = createTurnTickets();
  let active = null;
  let cancellation = new AbortController();
  function activate(turnId, readOnly) {
    if (typeof turnId !== 'string' || !turnId || typeof readOnly !== 'boolean') throw new Error('invalid sandbox turn');
    cancellation.abort();
    cancellation = new AbortController();
    active = Object.freeze({ ...fixed, turnId, readOnly });
    tickets.activate({ turnId, profileId: fixed.profileId, sessionId: fixed.sessionId, cwd: workspace });
  }
  function clear(turnId) {
    if (!active || active.turnId !== turnId) throw new Error('sandbox turn mismatch');
    cancellation.abort(); active = null; tickets.clear();
  }
  function scope() { if (!active) throw new Error('缺少有效任务隔离范围'); return active; }
  function issue(toolCallId, command, network) {
    const s = scope(); tickets.issue({ turnId: s.turnId, toolCallId, cwd: workspace, command, network });
  }
  async function shell({ toolCallId, originalCommand, command, cwd, signal, ...options }) {
    const s = scope();
    const network = tickets.consume({ turnId: s.turnId, toolCallId, cwd, command: originalCommand });
    if (command !== originalCommand) throw new Error('shell 前缀或执行 hook 改变了已授权命令，受限任务无法执行');
    const combined = signal ? AbortSignal.any([signal, cancellation.signal]) : cancellation.signal;
    return runSandboxedShell({ scope: s, command, network, signal: combined, ...options });
  }
  const files = createSandboxFileOperations(() => ({ ...scope(), sandboxSignal: cancellation.signal }));
  if (!config.interactive) activate(config.generation, config.initialReadOnly);
  return { activate, clear, scope, issue, shell, files };
}
