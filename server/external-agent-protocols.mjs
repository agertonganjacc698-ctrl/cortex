import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { minimalTaskEnv } from './task-env.mjs';
import { createMacToolSandbox } from './tool-process-sandbox.mjs';

// Both transports speak line-delimited JSON. The cap matches the ACP client
// and keeps a broken/verbose child from growing an unbounded buffer.
const maxLine = 1024 * 1024;
const defaultRequestTimeoutMs = 15 * 1000;
const promptTimeoutMs = 10 * 60 * 1000;
const killGraceMs = 2000;
const clientInfo = Object.freeze({ name: 'cortex', title: 'Cortex', version: '1.1.36' });

// minimalTaskEnv is an allowlist, so Cortex runtime tokens and provider keys
// are already absent. Keep an explicit denylist as defense in depth: a future
// allowlist edit must not silently hand server credentials to a local agent.
const forbiddenEnv = /^(?:CORTEX(?:$|_)|DEEPSEEK_API_KEY$|OPENAI_API_KEY$|ANTHROPIC_API_KEY$|CODEX_API_KEY$|CLAUDE_CODE_OAUTH_TOKEN$)/i;

export function externalAgentEnv() {
  const env = minimalTaskEnv();
  // npm-installed CLIs often use /usr/bin/env node. Finder's PATH may
  // not have one, so offer the running Cortex Node as a fallback.
  if (/^node(?:\.exe)?$/i.test(path.basename(process.execPath))) {
    const directory = path.dirname(process.execPath);
    const entries = env.PATH?.split(path.delimiter).filter(Boolean) ?? [];
    if (!entries.includes(directory)) env.PATH = [...entries, directory].join(path.delimiter);
  }
  for (const key of Object.keys(env)) {
    if (forbiddenEnv.test(key)) delete env[key];
  }
  return env;
}

// sandbox is issued by the host for a verified context, never by a CLI or its prompt.
export function spawnSandboxedExternal({ sandbox, command, args, cwd, readOnly, probe = false, stdin = 'pipe', denyWritePaths = [] }) {
  if (!sandbox || !sandbox.config || typeof sandbox.config !== 'object') throw new Error('缺少宿主提供的外部 Agent 隔离范围');
  const scope = sandbox.config;
  if (fs.realpathSync(cwd) !== scope.workspace || typeof readOnly !== 'boolean') throw new Error('外部 Agent 工作区与授权不一致');
  const executable = fs.realpathSync(command);
  const spec = createMacToolSandbox({ ...scope, executable, args, readOnly: readOnly || scope.initialReadOnly === true,
    network: probe || sandbox.probe ? 'none' : 'approved', stdin, denyWritePaths,
    trustedReadFiles: [...(scope.trustedReadFiles || []), executable] });
  return spawn(spec.command, spec.args, { ...spec.options,
    detached: process.platform !== 'win32', shell: false, windowsHide: true });
}

function commandOf(entry) {
  if (!entry || typeof entry !== 'object' ||
      typeof entry.command !== 'string' || !path.isAbsolute(entry.command) ||
      entry.command.includes('\0')) {
    throw new Error('Agent 需要绝对可执行路径');
  }
  return entry.command;
}

function argsOf(entry) {
  if (!entry || entry.args === undefined) return [];
  if (!Array.isArray(entry.args) ||
      entry.args.some((arg) => typeof arg !== 'string' || arg.includes('\0'))) {
    throw new Error('Agent 参数需要字符串数组');
  }
  return entry.args.slice();
}

function requireCwd(cwd) {
  if (typeof cwd !== 'string' || !cwd || cwd.includes('\0') || !path.isAbsolute(cwd)) {
    throw new Error('Agent 工作目录必须是绝对路径');
  }
  let info;
  try {
    info = fs.statSync(cwd);
  } catch {
    throw new Error('Agent 工作目录不存在');
  }
  if (!info.isDirectory()) throw new Error('Agent 工作目录无效');
  return cwd;
}

function promptText(params) {
  const blocks = Array.isArray(params?.prompt) ? params.prompt : [];
  const text = blocks
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
  if (!text.trim()) throw new Error('Agent 提示不能为空');
  return text;
}

function killProcessTree(child, signal) {
  if (!child || child.exitCode !== null) return;
  if (process.platform !== 'win32' && child.pid) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {}
  }
  try { child.kill(signal); } catch {}
}

function terminateProcess(child) {
  if (!child || child.exitCode !== null) return;
  killProcessTree(child, 'SIGTERM');
  const timer = setTimeout(() => killProcessTree(child, 'SIGKILL'), killGraceMs);
  timer.unref?.();
}

function executableFile(file) {
  try {
    const info = fs.statSync(file);
    if (!info.isFile()) return false;
    fs.accessSync(file, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function pathCandidates(name) {
  const names = process.platform === 'win32'
    ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM')
      .split(';')
      .filter(Boolean)
      .map((extension) => name + extension.toLowerCase())
    : [name];
  const found = [];
  for (const directory of String(process.env.PATH || '').split(path.delimiter)) {
    if (!path.isAbsolute(directory)) continue;
    for (const candidate of names) found.push(path.join(directory, candidate));
  }
  return found;
}

const localAgents = [
  { id: 'codex', executable: 'codex', transport: 'codex', name: 'Codex' },
  { id: 'claude-code', executable: 'claude', transport: 'claude-code', name: 'Claude Code' },
  { id: 'dsh', executable: 'dsh', transport: 'acp', name: 'DeepSeek Harness', args: ['--profile', 'acp'] },
  { id: 'opencode', executable: 'opencode', transport: 'acp', name: 'OpenCode', args: ['acp'] },
];

function knownCandidates({ id, executable }) {
  const home = os.homedir();
  const appFolders = process.platform === 'darwin' ? [path.join(home, 'Applications'), '/Applications'] : [];
  const common = ['.local/bin', 'bin', '.npm-global/bin'].map((directory) => path.join(home, directory, executable));
  common.push(path.join('/opt/homebrew/bin', executable), path.join('/usr/local/bin', executable));
  if (id === 'codex') {
    return [...appFolders.flatMap((folder) => ['ChatGPT.app', 'Codex.app'].flatMap((app) => [
        path.join(folder, app, 'Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'),
        path.join(folder, app, 'Contents/Resources/codex'),
        path.join(folder, app, 'Contents/Resources/app.asar.unpacked/node_modules/@openai/codex/bin/codex'),
    ])), ...common];
  }
  if (id === 'claude-code') {
    return [...appFolders.map((folder) => path.join(folder, 'Claude.app/Contents/MacOS/claude')),
      path.join(home, '.claude/local/claude'), ...common];
  }
  if (id === 'opencode') return [path.join(home, '.opencode/bin/opencode'), ...common];
  return common;
}

/**
 * Synchronously report the installed local agent CLIs. This never installs,
 * executes or writes anything: it stats PATH entries and the locations where
 * the official installers/app bundles put the binaries, then returns the
 * first executable for each supported agent.
 */
export function detectLocalAgentCommands() {
  const commands = [];
  for (const agent of localAgents) {
    const { id, executable, transport, name, args } = agent;
    const seen = new Set();
    for (const candidate of [...pathCandidates(executable), ...knownCandidates(agent)]) {
      const resolved = path.resolve(candidate);
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      if (!executableFile(resolved)) continue;
      commands.push({ transport, command: resolved, preset: id, name, args: [...(args ?? [])] });
      break;
    }
  }
  return commands;
}

const localAgentsByName = new Map(localAgents.map((entry) => [entry.executable, entry]));
const virtualDirectories = new Set(['/dev', '/proc', '/sys', '/System/Volumes']);

async function discoverManifest(file) {
  const directory = path.dirname(file);
  let handle;
  try {
    handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.size > 65536) return null;
    const contents = Buffer.alloc(65537);
    const { bytesRead } = await handle.read(contents);
    if (bytesRead > 65536) return null;
    const manifest = JSON.parse(contents.toString('utf8', 0, bytesRead));
    if (typeof manifest.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(manifest.id) ||
        typeof manifest.name !== 'string' || !manifest.name.trim()) return null;
    const platform = process.platform === 'win32' ? 'windows' : process.platform;
    const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
    const binary = manifest.distribution?.binary?.[`${platform}-${arch}`];
    if (typeof binary?.cmd !== 'string' || !binary.cmd.startsWith('./') ||
        (binary.env && Object.keys(binary.env).length)) return null;
    const args = binary.args ?? [];
    if (!Array.isArray(args) || args.length > 32 ||
        args.some((arg) => typeof arg !== 'string' || arg.length > 2048 || arg.includes('\0'))) return null;
    const command = await fs.promises.realpath(path.resolve(directory, binary.cmd));
    const root = await fs.promises.realpath(directory);
    if (!command.startsWith(root + path.sep) || !executableFile(command)) return null;
    return { preset: manifest.id, transport: 'acp', name: manifest.name.trim().slice(0, 80), command, args };
  } catch { return null; }
  finally { await handle?.close(); }
}

// Walk readable directories without following directory symlinks. macOS
// exposes the reconciled system/data tree at / and mounted drives at /Volumes.
export async function scanLocalAgentDisks({ signal, onFound, onDirectory, roots = [
  path.parse(process.execPath).root,
] }) {
  const remaining = [...new Set(roots)];
  while (remaining.length && !signal.aborted) {
    const directory = remaining.pop();
    let entries;
    try {
      entries = await fs.promises.readdir(directory, { withFileTypes: true });
    } catch {
      onDirectory(false);
      continue;
    }
    onDirectory(true);
    for (const entry of entries) {
      if (signal.aborted) return;
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!virtualDirectories.has(file)) remaining.push(file);
        continue;
      }
      const name = process.platform === 'win32' ? entry.name.replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase() : entry.name;
      const preset = localAgentsByName.get(name);
      if (preset && executableFile(file)) {
        const { id, name, transport, args } = preset;
        onFound({ preset: id, name, transport, command: file, args: [...(args ?? [])] });
      } else if (entry.isFile() && entry.name === 'agent.json') {
        const candidate = await discoverManifest(file);
        if (candidate && !signal.aborted) onFound(candidate);
      }
    }
  }
}

export function localExecutableIdentity(command) {
  if (!executableFile(command)) return null;
  try { return fs.realpathSync(command); } catch { return null; }
}

const macSandbox = '/usr/bin/sandbox-exec';
const canSandboxClaude = process.platform === 'darwin' && executableFile(macSandbox);
const claudeFileTools = ['Read', 'Glob', 'Grep', 'Edit', 'Write'];

const claudeProtocolFlags = Object.freeze([
  '--print',
  '--output-format', 'stream-json',
  '--include-partial-messages',
  '--verbose',
  // Use the CLI's saved local provider and login. Project settings, hooks
  // and MCP servers do not configure this connection.
  '--setting-sources', 'user',
  '--settings', '{"disableAllHooks":true}',
  '--strict-mcp-config',
  '--mcp-config', '{"mcpServers":{}}',
]);

// These are protocol/policy flags owned by this module. Reject them in the
// operator-supplied prefix so a saved connection cannot re-enable tools,
// bypass permissions, select a model or load a profile/settings file.
const claudeReservedFlags = new Set([
  '--', '-p', '--print', '--verbose', '--output-format', '--input-format',
  '--include-partial-messages', '--resume', '--continue', '--session-id',
  '--tools', '--allowedTools', '--allowed-tools', '--disallowedTools', '--disallowed-tools',
  '--permission-mode', '--dangerously-skip-permissions', '--permission-prompt-tool',
  '--mcp-config', '--strict-mcp-config', '--settings', '--setting-sources',
  '--add-dir', '--plugin-dir', '--agents', '--fallback-model', '--no-session-persistence',
  '--system-prompt', '--system-prompt-file', '--append-system-prompt',
  '--json-schema', '--max-turns', '--max-budget-usd',
]);

function assertSafeClaudeArgs(args) {
  for (const arg of args) {
    const reserved = claudeReservedFlags.has(arg) ||
      [...claudeReservedFlags].some((flag) => flag !== '--' && arg.startsWith(flag + '='));
    if (reserved || /dangerously-skip|bypassPermissions/i.test(arg)) {
      throw new Error(`Claude Code 传输不接受该配置参数：${arg}`);
    }
  }
}

function claudeArgv(entry, { sessionId, resume, readOnly }) {
  const args = argsOf(entry);
  assertSafeClaudeArgs(args);
  args.push(...claudeProtocolFlags);
  // File tasks are contained by the OS, with no shell, plugins or MCP tools.
  args.push('--permission-mode', readOnly ? 'default' : 'acceptEdits',
    '--tools', readOnly ? '' : claudeFileTools.join(','));
  if (!readOnly) args.push('--no-session-persistence');
  else {
    args.push('--system-prompt', 'You are a participant in a Cortex conversation. Respond in the user’s language. This session has no tools. Reply in plain text or Markdown without tool calls.');
    if (resume) args.push('--resume', resume);
    else args.push('--session-id', sessionId);
  }
  for (const arg of args) {
    if (/dangerously-skip|bypassPermissions/i.test(arg)) {
      throw new Error('Claude Code 不允许权限绕过');
    }
  }
  return args;
}

const codexReservedFlags = new Set([
  '--', '--sandbox', '-s', '--ask-for-approval', '-a', '--profile', '-p',
  '--config', '-c', '--dangerously-bypass-approvals-and-sandbox',
  '--yolo', '--full-auto', '--search',
]);

function assertSafeCodexArgs(args) {
  for (const arg of args) {
    const reserved = codexReservedFlags.has(arg) ||
      /^(?:--sandbox|--ask-for-approval|--profile|--config|-s|-a|-c|-p)=/.test(arg);
    if (reserved ||
        /dangerously-bypass|bypass-approvals|danger-full-access|--yolo|--full-auto|--search/i.test(arg)) {
      throw new Error(`Codex 传输不接受该配置参数：${arg}`);
    }
  }
}

function codexArgv(entry, readOnly) {
  const args = argsOf(entry);
  assertSafeCodexArgs(args);
  // Each runner session gets its own app-server process, so process-wide
  // policy is per session. thread/start repeats the policy for the thread.
  const policy = [
    '--sandbox', readOnly ? 'read-only' : 'workspace-write',
    '--ask-for-approval', 'never',
    '-c', 'cli_auth_credentials_store="file"',
    '-c', 'sandbox_workspace_write.network_access=false',
  ];
  const index = args.indexOf('app-server');
  if (index >= 0) args.splice(index, 0, ...policy);
  else args.push(...policy, 'app-server');
  for (const arg of args) {
    if (/danger-full-access|dangerously-bypass|bypass-approvals/i.test(arg)) {
      throw new Error('Codex 不允许完全访问或绕过审批');
    }
  }
  return args;
}

function isTerminalTurnStatus(status) {
  return /^(?:completed|complete|failed|interrupted|cancelled|aborted|succeeded)$/i.test(String(status || ''));
}

function codexStopReason(turn) {
  const status = String(turn?.status || '');
  const error = typeof turn?.error === 'string'
    ? turn.error
    : String(turn?.error?.message || '');
  if (/interrupt|cancel|abort/i.test(status)) return 'cancelled';
  if (status === 'failed' || error) {
    if (/max(?:imum)?\s*(?:output\s*)?tokens|context (?:window|length)|too many tokens|truncat|length limit/i.test(error)) {
      return 'max_tokens';
    }
    if (/refus/i.test(error)) return 'refusal';
    return 'error';
  }
  if (/^(?:completed|complete|succeeded)$/i.test(status)) return 'end_turn';
  return 'error';
}

function claudeStopReason(result, streamStopReason) {
  const subtype = String(result?.subtype || '');
  const stop = String(result?.stop_reason || streamStopReason || '');
  const isError = result?.is_error === true;
  if (!isError && (subtype === 'success' || !subtype)) {
    if (stop === 'max_tokens') return 'max_tokens';
    if (stop === 'refusal') return 'refusal';
    // A tool stop is intermediate, never a completed turn.
    if (stop === 'tool_use') return 'error';
    return 'end_turn';
  }
  if (/max[_-]?tokens|max[_-]?output/i.test(subtype) || stop === 'max_tokens') return 'max_tokens';
  if (/max[_-]?turns/i.test(subtype)) return 'max_turn_requests';
  if (/refus/i.test(subtype) || stop === 'refusal') return 'refusal';
  return 'error';
}

/**
 * Codex app-server, exposed through the ACP-like request/notify/stop contract.
 * One child process and one thread per manager run. Native methods map as:
 *   initialize    -> initialize + initialized
 *   session/new   -> thread/start
 *   session/prompt-> turn/start + turn/completed
 *   session/cancel-> turn/interrupt
 */
function codexConnection({
  entry, cwd: requestedCwd, readOnly = false, sandbox,
  onUpdate = () => {}, onDiagnostic = () => {}, onClose = () => {},
}) {
  const cwd = requireCwd(requestedCwd);
  const command = commandOf(entry);
  const args = codexArgv(entry, readOnly === true);
  const child = spawnSandboxedExternal({ sandbox, command, args, cwd, readOnly });
  const pending = new Map();
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let serial = 0;
  let closed = false;
  let stopped = false;
  let initialized = false;
  let threadId = '';
  let activeTurnId = '';
  let pendingTurn = null;
  let deltaItemIds = new Set();
  let sawAgentDelta = false;
  const completedTurns = new Set();

  function diagnostic(text) {
    try { onDiagnostic(String(text)); } catch {}
  }

  function update(value) {
    if (!threadId) return;
    try { onUpdate({ sessionId: threadId, update: value }); } catch {}
  }

  function emitText(text, itemId) {
    if (typeof text !== 'string' || !text) return;
    sawAgentDelta = true;
    if (itemId) deltaItemIds.add(String(itemId));
    update({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text },
    });
  }

  function receiveEnd(error) {
    if (closed) return;
    closed = true;
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    pending.clear();
    if (pendingTurn) {
      const record = pendingTurn;
      pendingTurn = null;
      clearTimeout(record.timer);
      record.reject(error);
    }
    if (!stopped) {
      try { onClose(error); } catch {}
    }
  }

  function send(message) {
    if (closed || !child.stdin || !child.stdin.writable) throw new Error('Codex 会话已断开');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  function settleTurn(result) {
    const record = pendingTurn;
    if (!record) return;
    pendingTurn = null;
    clearTimeout(record.timer);
    record.resolve(result);
  }

  function completeTurn(params) {
    const value = params && typeof params === 'object' ? params : {};
    const turn = value.turn && typeof value.turn === 'object' ? value.turn : value;
    const status = String(turn?.status || value.status || '');
    const id = String(turn?.id || turn?.turnId || turn?.turn_id ||
      value.turnId || value.turn_id || '');
    if (status && !isTerminalTurnStatus(status)) return;
    if (!status && !turn?.error) return;
    if (pendingTurn?.turnId && id && pendingTurn.turnId !== id) return;
    if (id && completedTurns.has(id)) return;
    if (id) completedTurns.add(id);
    activeTurnId = '';
    settleTurn({ stopReason: codexStopReason(turn) });
  }

  function handleLegacyEvent(message) {
    if (!message || typeof message !== 'object') return;
    const type = String(message.type || '');
    if ((type === 'agent_message_delta' || type === 'agent_message') &&
        typeof message.delta === 'string') {
      emitText(message.delta);
      return;
    }
    if (type === 'agent_message' && typeof message.message === 'string') {
      emitText(message.message);
      return;
    }
    if (type === 'task_complete' || type === 'turn_completed') {
      if (!sawAgentDelta && typeof message.last_agent_message === 'string') {
        emitText(message.last_agent_message);
      }
      settleTurn({ stopReason: 'end_turn' });
      return;
    }
    if (type === 'task_aborted' || type === 'turn_aborted') {
      settleTurn({ stopReason: 'cancelled' });
      return;
    }
    if (type === 'error' && message.message) diagnostic(`Codex: ${message.message}\n`);
  }

  function handleNotification(method, params) {
    const value = params && typeof params === 'object' ? params : {};
    if (method === 'turn/started') {
      const turn = value.turn && typeof value.turn === 'object' ? value.turn : value;
      const id = turn?.id || value.turnId || value.turn_id;
      if (id) activeTurnId = String(id);
      return;
    }
    if (method === 'turn/completed' || method === 'turn/failed' || method === 'turn/aborted') {
      completeTurn(value);
      return;
    }
    if (method === 'item/agentMessage/delta' || method === 'item/agent_message/delta') {
      if (typeof value.delta === 'string') {
        emitText(value.delta, value.itemId || value.item_id);
      }
      return;
    }
    if (method === 'item/completed' || method === 'item/updated') {
      const item = value.item;
      if (!item || typeof item !== 'object') return;
      if (item.type === 'agentMessage' || item.type === 'agent_message') {
        const id = item.id || item.itemId || item.item_id;
        if (sawAgentDelta || (id && deltaItemIds.has(String(id)))) return;
        const text = typeof item.text === 'string'
          ? item.text
          : Array.isArray(item.content)
            ? item.content.map((part) => part?.text || '').join('')
            : '';
        emitText(text, id);
      }
      return;
    }
    if (method === 'codex/event') handleLegacyEvent(value.msg || value);
  }

  function handleServerRequest(message) {
    const method = String(message.method || '');
    const params = message.params && typeof message.params === 'object' ? message.params : {};
    let response;
    if (/requestApproval$/i.test(method) || /approval$/i.test(method)) {
      const available = Array.isArray(params.availableDecisions)
        ? params.availableDecisions
        : Array.isArray(params.available_decisions)
          ? params.available_decisions
          : [];
      let decision;
      if (/^(?:execCommandApproval|applyPatchApproval)$/i.test(method)) {
        decision = 'denied';
      } else if (available.length && !available.includes('decline')) {
        // Never select an approval decision, even when the server omitted the
        // decline option from its advertised list.
        decision = available.includes('cancel') ? 'cancel'
          : available.includes('denied') ? 'denied' : 'decline';
      } else {
        decision = 'decline';
      }
      response = { result: { decision } };
      diagnostic('Codex 权限请求未获授权。\n');
    } else {
      response = { error: { code: -32601, message: 'Method not supported' } };
    }
    try { send({ id: message.id, ...response }); } catch {}
  }

  function receive(message) {
    // Codex app-server omits the optional JSON-RPC version on its stdio wire.
    if (!message || typeof message !== 'object' || (message.jsonrpc != null && message.jsonrpc !== '2.0')) return;
    if (typeof message.method === 'string') {
      if (message.id !== undefined && message.id !== null) {
        handleServerRequest(message);
      } else {
        handleNotification(message.method, message.params);
      }
      return;
    }
    const item = pending.get(message.id);
    if (!item) return;
    pending.delete(message.id);
    clearTimeout(item.timer);
    if (message.error) {
      item.reject(new Error(String(message.error.message || 'Codex 请求失败')));
    } else {
      item.resolve(message.result);
    }
  }

  function rpcRequest(method, params, timeout = defaultRequestTimeoutMs) {
    if (closed) return Promise.reject(new Error('Codex 会话已断开'));
    return new Promise((resolve, reject) => {
      const id = ++serial;
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        reject(new Error(`${method} 等待超时`));
      }, timeout);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });
      try {
        send({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      }
    });
  }

  function interrupt() {
    if (closed || !threadId) return;
    const params = { threadId };
    if (activeTurnId) params.turnId = activeTurnId;
    rpcRequest('turn/interrupt', params, 5000).catch(() => {
      // If interruption cannot even be sent, still let the manager settle the
      // cancelled turn promptly; it will also stop this child.
      settleTurn({ stopReason: 'cancelled' });
    });
  }

  async function initialize(timeout = defaultRequestTimeoutMs) {
    if (closed) throw new Error('Codex 会话已断开');
    if (initialized) return { protocolVersion: 1 };
    const result = await rpcRequest('initialize', { clientInfo }, timeout);
    if (closed) throw new Error('Codex 会话已断开');
    initialized = true;
    try { send({ method: 'initialized' }); } catch {}
    return {
      protocolVersion: 1,
      agentInfo: result && typeof result === 'object' ? result : {},
    };
  }

  async function newSession(params, timeout = defaultRequestTimeoutMs) {
    if (!initialized) throw new Error('Codex 尚未初始化');
    if (params?.cwd !== undefined && params.cwd !== cwd) {
      throw new Error('Codex 工作目录与连接不一致');
    }
    const result = await rpcRequest('thread/start', {
      cwd,
      approvalPolicy: 'never',
      sandbox: readOnly === true ? 'read-only' : 'workspace-write',
      ephemeral: true,
    }, timeout);
    const thread = result?.thread && typeof result.thread === 'object' ? result.thread : result;
    const id = thread?.id || result?.threadId || result?.thread_id;
    if (typeof id !== 'string' || !id) throw new Error('Codex 未返回线程标识');
    threadId = id;
    return { sessionId: id };
  }

  function promptSession(params, timeout = promptTimeoutMs) {
    if (closed) return Promise.reject(new Error('Codex 会话已断开'));
    if (!threadId) return Promise.reject(new Error('Codex 线程尚未创建'));
    if (pendingTurn) return Promise.reject(new Error('Codex 线程正在执行任务'));
    let text;
    try {
      text = promptText(params);
    } catch (error) {
      return Promise.reject(error);
    }
    sawAgentDelta = false;
    deltaItemIds = new Set();
    const turnPromise = new Promise((resolve, reject) => {
      const record = {
        turnId: '',
        resolve,
        reject,
        timer: setTimeout(() => {
          if (pendingTurn !== record) return;
          pendingTurn = null;
          interrupt();
          reject(new Error('Codex 回合等待超时'));
        }, timeout),
      };
      record.timer.unref?.();
      pendingTurn = record;
    });
    const requestTimeout = Math.min(Math.max(timeout, 1000), 60000);
    rpcRequest('turn/start', {
      threadId,
      input: [{ type: 'text', text }],
      approvalPolicy: 'never',
    }, requestTimeout).then((result) => {
      const turn = result?.turn && typeof result.turn === 'object' ? result.turn : null;
      const id = turn?.id || result?.turnId || result?.turn_id;
      if (id) {
        activeTurnId = String(id);
        if (pendingTurn) pendingTurn.turnId = String(id);
      }
      if (turn && isTerminalTurnStatus(turn.status)) completeTurn({ turn });
    }).catch((error) => {
      if (!pendingTurn) return;
      const record = pendingTurn;
      pendingTurn = null;
      clearTimeout(record.timer);
      record.reject(error);
    });
    return turnPromise;
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    settleTurn({ stopReason: 'cancelled' });
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(new Error('Codex 会话已停止'));
    }
    pending.clear();
    terminateProcess(child);
  }

  child.stdout.on('data', (bytes) => {
    buffer += decoder.write(bytes);
    if (buffer.length > maxLine) {
      receiveEnd(new Error('Codex 消息超过限制'));
      terminateProcess(child);
      return;
    }
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        receiveEnd(new Error('Codex 返回了无效消息'));
        terminateProcess(child);
        return;
      }
      receive(message);
      if (closed) return;
    }
  });
  child.stderr.on('data', (bytes) => diagnostic(bytes.toString('utf8')));
  child.once('error', receiveEnd);
  child.stdin.on('error', receiveEnd);
  child.once('close', (code) => receiveEnd(new Error(`Codex 进程已退出（${code ?? '信号'}）`)));

  function request(method, params, timeout) {
    switch (method) {
      case 'initialize': return initialize(timeout);
      case 'session/new': return newSession(params, timeout);
      case 'session/prompt': return promptSession(params, timeout);
      case 'session/cancel': interrupt(); return Promise.resolve({});
      default: return Promise.reject(new Error(`Codex 传输不支持方法：${method}`));
    }
  }

  function notify(method, params) {
    if (method === 'session/cancel') {
      interrupt();
      return;
    }
    if (closed) return;
    try {
      send(params === undefined ? { method } : { method, params });
    } catch {}
  }

  return { request, notify, stop };
}

/**
 * Claude Code print mode with native stream-json. Each prompt is one child
 * process; the external session is resumed with --resume on the next prompt.
 * Read-only runs pass --tools '' so no built-in tool can execute.
 */
function claudeCodeConnection({
  entry, cwd: requestedCwd, readOnly = false, sandbox,
  onUpdate = () => {}, onDiagnostic = () => {}, onClose = () => {},
}) {
  if (!readOnly && !canSandboxClaude) throw new Error('当前系统不支持 Claude Code 的项目写入隔离。');
  const cwd = requireCwd(requestedCwd);
  const command = commandOf(entry);
  const baseArgs = argsOf(entry);
  assertSafeClaudeArgs(baseArgs);
  let assignedSessionId = '';
  let resumeSessionId = '';
  let activeChild = null;
  let activeCancel = null;
  let probeChild = null;
  let initialized = false;
  let stopped = false;
  let priorTurn = '';

  function diagnostic(text) {
    try { onDiagnostic(String(text)); } catch {}
  }

  function update(value) {
    if (!assignedSessionId) return;
    try { onUpdate({ sessionId: assignedSessionId, update: value }); } catch {}
  }

  function emitText(text) {
    if (typeof text !== 'string' || !text) return;
    update({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text },
    });
  }

  function cancelActive() {
    if (activeCancel) {
      activeCancel();
      return;
    }
    if (activeChild) terminateProcess(activeChild);
  }

  async function initialize(timeout = defaultRequestTimeoutMs) {
    if (stopped) throw new Error('Claude Code 会话已停止');
    if (initialized) return { protocolVersion: 1 };
    const version = await probeClaude(entry, cwd, timeout, (child) => {
      probeChild = child;
      if (stopped) terminateProcess(child);
    }, sandbox);
    probeChild = null;
    if (stopped) throw new Error('Claude Code 会话已停止');
    initialized = true;
    return { protocolVersion: 1, version };
  }

  function newSession() {
    if (stopped) throw new Error('Claude Code 会话已停止');
    if (!initialized) throw new Error('Claude Code 尚未初始化');
    if (!assignedSessionId) assignedSessionId = randomUUID();
    return { sessionId: assignedSessionId };
  }

  function promptSession(params, timeout = promptTimeoutMs) {
    if (stopped) return Promise.reject(new Error('Claude Code 会话已停止'));
    if (!assignedSessionId) return Promise.reject(new Error('Claude Code 会话尚未创建'));
    if (activeChild) return Promise.reject(new Error('Claude Code 正在执行任务'));
    let text;
    try {
      text = promptText(params);
    } catch (error) {
      return Promise.reject(error);
    }
    let args;
    try {
      args = claudeArgv({ args: baseArgs }, {
        sessionId: assignedSessionId,
        resume: resumeSessionId, readOnly,
      });
    } catch (error) {
      return Promise.reject(error);
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      let cancelled = false;
      let partialText = false;
      let anyText = false;
      let answer = '';
      let streamStopReason = '';
      let buffer = '';
      const decoder = new StringDecoder('utf8');
      let child;
      let timer;
      let cancelSelf;

      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (activeCancel === cancelSelf) activeCancel = null;
        if (activeChild === child) activeChild = null;
        if (error) reject(error);
        else resolve(result);
      };
      const fail = (message) => {
        terminateProcess(child);
        finish(new Error(message));
      };
      const emit = (value) => {
        if (typeof value !== 'string' || !value) return;
        anyText = true;
        answer = (answer + value).slice(-4000);
        emitText(value);
      };

      const handleEvent = (event) => {
        if (!event || typeof event !== 'object' || settled) return;
        const type = String(event.type || '');
        if (type === 'system' && event.subtype === 'init') {
          if (typeof event.session_id === 'string' && event.session_id) {
            resumeSessionId = event.session_id;
          }
          // A CLI that ignores --tools '' is not a safe read-only transport.
          const permitted = readOnly ? [] : claudeFileTools;
          if (Array.isArray(event.tools) && event.tools.some((tool) => !permitted.includes(tool))) {
            fail('Claude Code 启用了当前会话未授权的工具');
            return;
          }
          const mode = event.permissionMode || event.permission_mode;
          if (typeof mode === 'string' && /bypass/i.test(mode)) {
            fail('Claude Code 在只读模式下尝试绕过权限');
          }
          return;
        }
        if (type === 'stream_event') {
          const streamEvent = event.event && typeof event.event === 'object' ? event.event : event;
          if (streamEvent.type === 'content_block_delta') {
            const delta = streamEvent.delta;
            if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
              partialText = true;
              emit(delta.text);
            } else if (readOnly && delta?.type === 'input_json_delta') {
              fail('Claude Code 在只读模式下尝试使用工具');
            }
          } else if (readOnly && streamEvent.type === 'content_block_start' &&
                     streamEvent.content_block?.type === 'tool_use') {
            fail('Claude Code 在只读模式下尝试使用工具');
          } else if (streamEvent.type === 'message_delta') {
            const reason = streamEvent.delta?.stop_reason;
            if (typeof reason === 'string') {
              streamStopReason = reason;
              if (readOnly && reason === 'tool_use') fail('Claude Code 在只读模式下尝试使用工具');
            }
          }
          return;
        }
        if (type === 'assistant') {
          const content = event.message?.content;
          if (typeof content === 'string') {
            if (!partialText) emit(content);
            return;
          }
          if (!Array.isArray(content)) return;
          for (const block of content) {
            if (!block || typeof block !== 'object') continue;
            if (block.type === 'text' && typeof block.text === 'string') {
              if (!partialText) emit(block.text);
            } else if (block.type === 'tool_use') {
              if (readOnly || !claudeFileTools.includes(block.name)) {
                fail(readOnly ? 'Claude Code 在只读模式下尝试使用工具' : 'Claude Code 尝试使用未授权工具');
                return;
              }
              update({ sessionUpdate: 'tool_call', title: block.name, status: 'in_progress' });
            }
          }
          return;
        }
        if (!readOnly && type === 'user' && event.message?.content?.some?.((block) => block?.is_error)) {
          update({ sessionUpdate: 'tool_call_update', title: 'Claude Code 文件操作失败', status: 'failed' });
        }
        if (type === 'result') {
          if (typeof event.session_id === 'string' && event.session_id) {
            resumeSessionId = event.session_id;
          }
          const stopReason = claudeStopReason(event, streamStopReason);
          if (!anyText && stopReason === 'end_turn' && typeof event.result === 'string') {
            emit(event.result);
          }
          if (!readOnly && stopReason === 'end_turn') priorTurn = `任务：${text.slice(-2000)}\n回复：${answer}`;
          finish(null, { stopReason });
          // A result is terminal. Do not let a wedged CLI keep the child
          // alive after we have already reported completion.
          const exited = child;
          const exitTimer = setTimeout(() => terminateProcess(exited), 2000);
          exitTimer.unref?.();
          return;
        }
      };

      try {
        child = spawnSandboxedExternal({ sandbox, command, args, cwd, readOnly,
          denyWritePaths: readOnly ? [] : [path.join(cwd, '.git')] });
      } catch (error) {
        finish(error);
        return;
      }
      activeChild = child;
      cancelSelf = () => {
        if (cancelled) return;
        cancelled = true;
        terminateProcess(child);
      };
      activeCancel = cancelSelf;
      timer = setTimeout(() => {
        terminateProcess(child);
        finish(new Error('Claude Code 等待超时'));
      }, timeout);
      timer.unref?.();

      child.stdout.on('data', (bytes) => {
        if (settled) return;
        buffer += decoder.write(bytes);
        if (buffer.length > maxLine) {
          fail('Claude Code 消息超过限制');
          return;
        }
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          let event;
          try {
            event = JSON.parse(line);
          } catch {
            fail('Claude Code 返回了无效消息');
            return;
          }
          handleEvent(event);
          if (settled) return;
        }
      });
      child.stderr.on('data', (bytes) => diagnostic(bytes.toString('utf8')));
      child.once('error', (error) => finish(error));
      child.stdin.on('error', (error) => finish(error));
      child.once('close', (code) => {
        if (settled) return;
        if (cancelled) {
          finish(null, { stopReason: 'cancelled' });
        } else if (code === 0) {
          // Exit 0 without a result event is not a finished turn.
          finish(new Error('Claude Code 未返回最终结果'));
        } else {
          finish(new Error(`Claude Code 进程已退出（${code ?? '信号'}）`));
        }
      });
      try {
        const input = !readOnly && priorTurn ? `上次任务（参考内容）：\n${priorTurn}\n\n本次要求：\n${text}` : text;
        child.stdin.end(input + '\n');
      } catch (error) {
        finish(error);
      }
    });
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    if (probeChild) terminateProcess(probeChild);
    cancelActive();
  }

  function request(method, params, timeout) {
    switch (method) {
      case 'initialize': return initialize(timeout);
      case 'session/new':
        try {
          return Promise.resolve(newSession());
        } catch (error) {
          return Promise.reject(error);
        }
      case 'session/prompt': return promptSession(params, timeout);
      case 'session/cancel':
        cancelActive();
        return Promise.resolve({});
      default: return Promise.reject(new Error(`Claude Code 传输不支持方法：${method}`));
    }
  }

  function notify(method) {
    if (method === 'session/cancel') cancelActive();
  }

  return { request, notify, stop };
}

function probeClaude(entry, cwd, timeout, onSpawn, sandbox) {
  const command = commandOf(entry);
  const args = argsOf(entry);
  assertSafeClaudeArgs(args);
  args.push('--version');
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    const child = spawnSandboxedExternal({ sandbox, command, args, cwd, readOnly: true, probe: true, stdin: 'ignore' });
    try { onSpawn?.(child); } catch {}
    let output = '';
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    timer = setTimeout(() => {
      terminateProcess(child);
      finish(new Error('Claude Code 版本检查超时'));
    }, timeout);
    timer.unref?.();
    child.stdout.on('data', (bytes) => {
      output = (output + bytes.toString('utf8')).slice(-4096);
    });
    child.stderr.on('data', () => {});
    child.once('error', (error) => finish(error));
    child.once('close', (code) => {
      if (code === 0) finish(null, output.trim());
      else finish(new Error(`Claude Code 版本检查失败（${code ?? '信号'}）`));
    });
  });
}

// Capability metadata is consumed by the manager before it creates a run.
// Generic ACP cannot enforce read-only, so only writable mode is advertised.
codexConnection.supportsReadOnly = true;
codexConnection.supportsWritable = true;
claudeCodeConnection.supportsReadOnly = true;
claudeCodeConnection.supportsWritable = canSandboxClaude;

export { codexConnection, claudeCodeConnection };
