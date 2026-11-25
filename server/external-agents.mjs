import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  codexConnection, claudeCodeConnection, detectLocalAgentCommands, spawnSandboxedExternal, localExecutableIdentity, scanLocalAgentDisks,
} from './external-agent-protocols.mjs';

export { detectLocalAgentCommands } from './external-agent-protocols.mjs';

const maxLine = 1024 * 1024;
const idleMs = 15 * 60 * 1000;
const resultPollMs = 250;
const resultTimeoutMs = 15 * 60 * 1000;
const configMaxBytes = 65536;
const maxConfiguredAgents = 32;
const maxProjectRoots = 32;
const maxArgs = 64;
const maxArgLength = 2048;
const validAgentId = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const validTransportName = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const defaultConfigFile = path.join(os.homedir(), '.cortex', 'external-agents.json');
const initializeParams = {
  protocolVersion: 1,
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  clientInfo: { name: 'cortex', version: '1.1.36' },
};

function configError(message) {
  return new Error(message);
}

function assertConfigFileSafe(info, file) {
  if (info.isSymbolicLink()) throw configError(`Agent 配置不能是符号链接：${file}`);
  if (!info.isFile()) throw configError('Agent 配置必须是可由当前用户管理的普通文件');
  if (info.size > configMaxBytes) throw configError('Agent 配置文件过大');
  if (process.platform !== 'win32' && (info.mode & 0o022)) {
    throw configError('Agent 配置必须仅由当前用户可写');
  }
}

function normalizedArgs(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maxArgs) {
    throw configError('Agent 参数需要字符串数组');
  }
  return value.map((arg) => {
    if (typeof arg !== 'string' || arg.length > maxArgLength || arg.includes('\0')) {
      throw configError('Agent 参数需要字符串数组');
    }
    return arg;
  });
}

// Optional project roots are a selection guard, not an OS sandbox: a saved
// connection may only be started in one of these trees. Missing means the
// legacy, unrestricted behavior; an explicitly empty list allows nothing.
function normalizedProjects(value) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > maxProjectRoots) {
    throw configError('Agent 项目根目录需要绝对路径数组');
  }
  const projects = [];
  for (const item of value) {
    if (typeof item !== 'string' || !item || item.includes('\0') || !path.isAbsolute(item)) {
      throw configError('Agent 项目根目录需要绝对路径');
    }
    const normalized = path.resolve(item);
    if (!projects.includes(normalized)) projects.push(normalized);
  }
  return projects;
}

function normalizeAgent(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
      !validAgentId.test(typeof entry.id === 'string' ? entry.id : '') ||
      typeof entry.command !== 'string' || !path.isAbsolute(entry.command) ||
      entry.command.includes('\0')) {
    throw configError('Agent 配置需要有效 ID、绝对可执行路径和参数数组');
  }
  const transport = entry.transport || 'acp';
  if (typeof transport !== 'string' || !validTransportName.test(transport)) {
    throw configError('Agent 配置需要受支持的传输');
  }
  const projects = normalizedProjects(entry.projects);
  const record = {
    id: entry.id,
    name: String(entry.name || entry.id).slice(0, 80),
    transport,
    command: entry.command,
    args: normalizedArgs(entry.args),
  };
  if (projects !== undefined) record.projects = projects;
  return record;
}

// A configured executable must be a real file reachable through an absolute
// path. Symlinked executables are common (node/npm shims), so the link itself
// is allowed; the path never goes through a shell and argv stays an array.
function assertExecutable(command) {
  if (typeof command !== 'string' || !path.isAbsolute(command) || command.includes('\0')) {
    throw configError('可执行文件必须是绝对路径');
  }
  let info;
  try {
    info = fs.statSync(command);
  } catch {
    throw configError(`可执行文件不存在：${command}`);
  }
  if (!info.isFile()) throw configError(`可执行文件无效：${command}`);
  if (process.platform !== 'win32') {
    try {
      fs.accessSync(command, fs.constants.X_OK);
    } catch {
      throw configError(`可执行文件不可执行：${command}`);
    }
  }
  let real;
  try {
    real = fs.realpathSync(command);
  } catch {
    throw configError(`可执行文件无法解析：${command}`);
  }
  if (!path.isAbsolute(real)) throw configError('可执行文件必须是绝对路径');
  return command;
}

function normalizeCwd(cwd) {
  if (typeof cwd !== 'string' || !cwd || cwd.includes('\0') || !path.isAbsolute(cwd)) {
    throw configError('Agent 工作目录必须是绝对路径');
  }
  let info;
  try {
    info = fs.statSync(cwd);
  } catch {
    throw configError('Agent 工作目录不存在');
  }
  if (!info.isDirectory()) throw configError('Agent 工作目录无效');
  return cwd;
}

function projectCwd(cwd, projects) {
  const directory = normalizeCwd(cwd);
  if (!Array.isArray(projects)) throw configError('Agent 项目根目录配置无效');
  if (projects.length === 0) throw configError('此 Agent 未配置允许的项目根目录');
  let real;
  try {
    real = fs.realpathSync(directory);
  } catch {
    throw configError('Agent 工作目录无法解析');
  }
  for (const root of projects) {
    let realRoot;
    try {
      realRoot = fs.realpathSync(root);
    } catch {
      continue;
    }
    let info;
    try {
      info = fs.statSync(realRoot);
    } catch {
      continue;
    }
    if (!info.isDirectory()) continue;
    const relative = path.relative(realRoot, real);
    if (relative === '' ||
        (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))) {
      return real;
    }
  }
  throw configError('Agent 工作目录不在允许的项目根目录内');
}

function readConfigDocument(file) {
  let info;
  try {
    info = fs.lstatSync(file);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return { document: {}, entries: [], records: [] };
    }
    throw error;
  }
  assertConfigFileSafe(info, file);

  // O_NOFOLLOW closes the lstat/open race: the final component can never be
  // swapped for a symlink between the check above and the read below.
  const noFollow = fs.constants.O_NOFOLLOW || 0;
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | noFollow);
  } catch (error) {
    if (error.code === 'ELOOP') throw configError(`Agent 配置不能是符号链接：${file}`);
    throw error;
  }
  let text;
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.size > configMaxBytes) {
      throw configError('Agent 配置必须是可由当前用户管理的普通文件');
    }
    if (process.platform !== 'win32') {
      if (opened.mode & 0o022) throw configError('Agent 配置必须仅由当前用户可写');
      if (opened.ino !== info.ino || opened.dev !== info.dev) {
        throw configError('Agent 配置在读取时发生变化');
      }
    }
    text = fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }

  let document;
  try {
    document = JSON.parse(text);
  } catch {
    throw configError('Agent 配置文件不是有效 JSON');
  }
  if (!document || typeof document !== 'object' || Array.isArray(document) ||
      !Array.isArray(document.agents)) {
    throw configError('Agent 配置需要 agents 列表');
  }

  const entries = document.agents.slice(0, maxConfiguredAgents);
  const records = entries.map((entry) => normalizeAgent(entry));
  const seen = new Set();
  for (const record of records) {
    if (seen.has(record.id)) throw configError(`Agent 配置包含重复 ID：${record.id}`);
    seen.add(record.id);
  }
  return { document, entries: document.agents, records };
}

function ensureConfigDirectory(dir) {
  let info;
  try {
    info = fs.lstatSync(dir);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    info = fs.lstatSync(dir);
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw configError(`Agent 配置目录不安全：${dir}`);
  }
  if (process.platform !== 'win32' && (info.mode & 0o022)) {
    throw configError('Agent 配置目录必须仅由当前用户可写');
  }
}

/**
 * Atomically publish the config document: a private temp file in the target
 * directory, fsync, then rename over the destination. The target is checked
 * (and re-checked immediately before rename) so a symlink or special file is
 * never written through or replaced silently.
 */
function writeConfigDocument(file, document) {
  const dir = path.dirname(file);
  ensureConfigDirectory(dir);

  let existing = null;
  try {
    existing = fs.lstatSync(file);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  }
  if (existing) assertConfigFileSafe(existing, file);

  const tmp = path.join(
    dir,
    `.${path.basename(file)}.tmp-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}`,
  );
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify(document, null, 2) + '\n', 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    if (process.platform !== 'win32') fs.chmodSync(tmp, 0o600);

    let latest = null;
    try {
      latest = fs.lstatSync(file);
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    }
    if (latest) assertConfigFileSafe(latest, file);
    fs.renameSync(tmp, file);
    try {
      const dirFd = fs.openSync(dir, 'r');
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch {}
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw error;
  }
}

function acpConnection({ entry, cwd, readOnly, sandbox, onUpdate, onDiagnostic, onClose }) {
  const child = spawnSandboxedExternal({ sandbox, command: entry.command, args: entry.args, cwd, readOnly });
  const pending = new Map();
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let serial = 0;
  let closed = false;

  function receiveEnd(error) {
    if (closed) return;
    closed = true;
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    pending.clear();
    onClose(error);
  }

  function send(message) {
    if (closed || !child.stdin.writable) throw new Error('ACP 会话已断开');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  function receive(message) {
    if (message.jsonrpc !== '2.0') return;
    if (typeof message.method === 'string') {
      if (Object.hasOwn(message, 'id')) {
        if (message.method === 'session/request_permission') {
          // First-party policy: external agents never receive an interactive
          // approval prompt; the request is denied as cancelled.
          send({ id: message.id, result: { outcome: { outcome: 'cancelled' } } });
          onDiagnostic('外部 Agent 的权限请求未获授权。\n');
        } else {
          send({ id: message.id, error: { code: -32601, message: 'Method not supported' } });
        }
      } else if (message.method === 'session/update') onUpdate(message.params);
      return;
    }
    const item = pending.get(message.id);
    if (!item) return;
    pending.delete(message.id);
    clearTimeout(item.timer);
    if (message.error) item.reject(new Error(String(message.error.message || 'ACP 请求失败')));
    else item.resolve(message.result);
  }

  function stop() {
    if (child.exitCode !== null) return;
    if (process.platform !== 'win32' && child.pid) {
      try { process.kill(-child.pid, 'SIGTERM'); return; } catch {}
    }
    child.kill();
  }

  child.stdout.on('data', (bytes) => {
    buffer += decoder.write(bytes);
    if (buffer.length > maxLine) {
      receiveEnd(new Error('ACP 消息超过限制'));
      stop();
      return;
    }
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      try { receive(JSON.parse(line)); }
      catch {
        receiveEnd(new Error('Agent 返回了无效的 ACP 消息'));
        stop();
        return;
      }
    }
  });
  child.stderr.on('data', (bytes) => onDiagnostic(bytes.toString('utf8')));
  child.once('error', receiveEnd);
  child.stdin.on('error', receiveEnd);
  child.once('close', (code) => receiveEnd(new Error(`ACP 进程已退出（${code ?? '信号'}）`)));

  function request(method, params, timeout = 15000) {
    return new Promise((resolve, reject) => {
      const id = ++serial;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method} 等待超时`));
      }, timeout);
      pending.set(id, { resolve, reject, timer });
      try { send({ id, method, params }); }
      catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      }
    });
  }

  return { request, notify: (method, params) => send({ method, params }), stop };
}

// ACP does not restrict what the external process may do with its cwd, so it
// cannot be used for read-only group discussion. Codex and Claude expose
// read-only behavior through enforced sandbox/tool flags.
acpConnection.supportsReadOnly = false;
acpConnection.supportsWritable = true;

const defaultTransports = Object.freeze({
  acp: acpConnection,
  codex: codexConnection,
  'claude-code': claudeCodeConnection,
});

function abortError() {
  const error = new Error('外部 Agent 等待已取消');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function managerClosedError() {
  const error = new Error('外部 Agent 管理器已关闭');
  error.code = 'MANAGER_CLOSED';
  return error;
}

function resultTimeoutError() {
  const error = new Error('等待外部 Agent 结果超时');
  error.code = 'RESULT_TIMEOUT';
  return error;
}

function stopFailureMessage(stopReason, toolError) {
  if (toolError) return `外部 Agent 工具执行失败：${toolError}`;
  switch (stopReason) {
    case 'max_tokens': return '外部 Agent 输出达到长度上限，结果未完成';
    case 'max_turn_requests': return '外部 Agent 达到最大轮次，结果未完成';
    case 'refusal': return '外部 Agent 拒绝继续处理';
    case '': return '外部 Agent 未返回结束原因';
    default: return `外部 Agent 未正常结束（${stopReason}）`;
  }
}

// Implemented transports can provide the same request/notify/stop connection
// interface. Registration is local operator configuration, never task input.
export function createExternalAgentManager({ configFile = defaultConfigFile, transports = defaultTransports, diskScanRoots, authorizeStart = null, createSandbox = null } = {}) {
  if (typeof configFile !== 'string' || !configFile) {
    throw new TypeError('createExternalAgentManager requires a configFile');
  }
  const resolvedConfigFile = path.resolve(configFile);
  const supportedTransports = transports && typeof transports === 'object' ? transports : {};
  const runs = new Map();
  const waiters = new Set();
  let closed = false;

  const scopeOf = ({ profileId, sessionId, cwd, readOnly = false }) => JSON.stringify([profileId, sessionId, cwd, readOnly]);
  const active = (run) => ['connecting', 'running', 'stopping'].includes(run.status);
  const transportFor = (transport) => (
    Object.hasOwn(supportedTransports, transport) && typeof supportedTransports[transport] === 'function'
      ? supportedTransports[transport]
      : null
  );

  function ensureOpen() {
    if (closed) throw managerClosedError();
  }

  function listConfigured() {
    return readConfigDocument(resolvedConfigFile).records;
  }

  function listAgents() {
    return listConfigured().filter((item) => transportFor(item.transport));
  }

  function summary(run) {
    const {
      id, agentId, agentName, transport, status, output, turnOutput, error,
      cwd, remoteSessionId, stopReason,
    } = run;
    return {
      id, agentId, agentName, transport, status, output, turnOutput, error, cwd,
      remoteSessionId, stopReason,
      canContinue: Boolean(run.connection && remoteSessionId && !active(run)),
    };
  }

  function append(run, value) {
    if (typeof value === 'string') run.output = (run.output + value).slice(-48000);
  }

  function get(context, id) {
    const run = runs.get(id);
    if (!run || run.scope !== scopeOf(context)) {
      throw Object.assign(new Error('当前对话找不到此 Agent 任务'), { status: 404 });
    }
    return run;
  }

  function promptText(value) {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text || text.length > 12000) throw new Error('请输入不超过 12000 字的任务描述');
    return text;
  }

  function fail(run, error) {
    run.status = run.status === 'stopping' ? 'cancelled' : 'failed';
    if (run.status === 'failed') {
      const loginNote = run.transport === 'claude-code'
        ? '；隔离会话无法使用宿主钥匙串或原 Claude 登录，请检查该 CLI 支持的隔离登录方式'
        : '';
      run.error = (String(error.message || error) + loginNote).slice(0, 800);
    }
    run.updated = Date.now();
  }

  // Only a completed ACP turn with end_turn is an accepted result. Truncation,
  // refusals, turn limits, tool failures and cancellation are never reported
  // as completed.
  function applyPromptResult(run, result) {
    const stopReason = typeof result?.stopReason === 'string' ? result.stopReason : '';
    run.stopReason = stopReason || null;
    if (run.status === 'stopping' || stopReason === 'cancelled') {
      run.status = 'cancelled';
      run.error = null;
    } else if (stopReason === 'end_turn' && !run.toolError) {
      run.status = 'completed';
      run.error = null;
    } else {
      run.status = 'failed';
      run.error = stopFailureMessage(stopReason, run.toolError).slice(0, 800);
    }
    run.updated = Date.now();
  }

  async function prompt(run, text) {
    const connection = run.connection;
    const turn = ++run.turn;
    try {
      run.status = 'running';
      run.error = null;
      run.stopReason = null;
      run.toolError = null;
      run.turnOutput = '';
      if (run.output) append(run, '\n\n');
      const result = await connection.request('session/prompt', {
        sessionId: run.remoteSessionId, prompt: [{ type: 'text', text }],
      }, 10 * 60 * 1000);
      if (run.turn !== turn) return;
      applyPromptResult(run, result);
    } catch (error) {
      if (run.turn !== turn) return;
      if (active(run)) fail(run, error);
      connection.stop();
    }
  }

  function start(context, body) {
    ensureOpen();
    if (typeof authorizeStart === 'function') authorizeStart(context, body);
    const text = promptText(body.prompt);
    const agent = listAgents().find((item) => item.id === body.agentId);
    if (!agent) throw new Error('请选择已登记的 Agent');
    const factory = transportFor(agent.transport);
    if (!factory) throw new Error(`不支持的 Agent 传输：${agent.transport}`);
    const readOnly = context.readOnly === true;
    if (readOnly && factory.supportsReadOnly !== true) {
      throw new Error('该 Agent 传输无法保证只读隔离');
    }
    if (!readOnly && factory.supportsWritable === false) {
      throw new Error('Claude Code 传输仅支持只读模式；可写模式需要可验证的文件系统沙箱');
    }
    let runCwd = normalizeCwd(context.cwd);
    if (!readOnly && (agent.projects !== undefined || ['codex', 'claude-code'].includes(agent.transport))) {
      runCwd = projectCwd(context.cwd, agent.projects ?? []);
    }
    if (typeof createSandbox !== 'function') throw new Error('外部 Agent 隔离不可用，未启动');
    if ([...runs.values()].filter(active).length >= 8) throw new Error('外部 Agent 运行数量已达上限');
    if (runs.size >= 80) {
      for (const [id, old] of runs) {
        if (!active(old)) {
          old.connection?.stop();
          runs.delete(id);
          break;
        }
      }
    }
    const run = {
      id: randomUUID(), scope: scopeOf(context), agentId: agent.id, agentName: agent.name,
      transport: agent.transport, status: 'connecting', cwd: runCwd, output: '', turnOutput: '', error: null,
      agentConfig: JSON.stringify(agent), readOnly,
      connection: null, remoteSessionId: '', turn: 0, updated: Date.now(),
      stopReason: null, toolError: null,
    };
    const sandbox = createSandbox({ ...context, cwd: runCwd, readOnly }, agent, { probe: false });
    if (!sandbox?.config || typeof sandbox.cleanup !== 'function') throw new Error('外部 Agent 隔离不可用，未启动');
    run.cleanupSandbox = sandbox.cleanup;
    runs.set(run.id, run);
    void (async () => {
      try {
        run.connection = factory({
          entry: agent, cwd: run.cwd, readOnly, projects: agent.projects, sandbox,
          onUpdate(value) {
            if (value?.sessionId !== run.remoteSessionId) return;
            const update = value?.update;
            if (!update) return;
            if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
              append(run, update.content.text);
              run.turnOutput = (run.turnOutput + update.content.text).slice(-48000);
            }
            if (update.sessionUpdate === 'tool_call') {
              if (update.status === 'failed' || update.status === 'error') {
                run.toolError = String(update.title || update.toolName || '工具执行失败').slice(0, 240);
              }
              if (update.title) append(run, `\n[工具] ${update.title}\n`);
            } else if (update.sessionUpdate === 'tool_call_update' &&
                       (update.status === 'failed' || update.status === 'error')) {
              run.toolError = String(update.title || update.toolName || '工具执行失败').slice(0, 240);
              if (update.title) append(run, `\n[工具失败] ${update.title}\n`);
            }
          },
          onDiagnostic: (text) => append(run, text),
          onClose(error) {
            sandbox.cleanup();
            run.connection = null;
            if (active(run)) fail(run, error);
          },
        });
        const stop = run.connection.stop.bind(run.connection);
        run.connection.stop = () => { stop(); const timer = setTimeout(sandbox.cleanup, 2500); timer.unref?.(); };
        const agentInfo = await run.connection.request('initialize', initializeParams);
        if (run.status !== 'connecting') return;
        if (agentInfo?.protocolVersion !== 1) throw new Error('此连接需要支持 ACP v1');
        const session = await run.connection.request('session/new', { cwd: run.cwd, mcpServers: [] });
        if (run.status !== 'connecting') return;
        if (typeof session?.sessionId !== 'string' || !session.sessionId) throw new Error('Agent 未返回会话标识');
        run.remoteSessionId = session.sessionId;
        await prompt(run, text);
      } catch (error) {
        if (active(run)) fail(run, error);
        if (run.connection) run.connection.stop(); else sandbox.cleanup();
      }
    })();
    return summary(run);
  }

  function cancel(context, id) {
    const run = get(context, id);
    if (!active(run) || run.status === 'stopping') return summary(run);
    run.status = 'stopping';
    if (!run.remoteSessionId) run.connection?.stop();
    else {
      try { run.connection?.notify('session/cancel', { sessionId: run.remoteSessionId }); }
      catch { run.connection?.stop(); }
      const turn = run.turn;
      setTimeout(() => {
        if (run.status === 'stopping' && run.turn === turn) run.connection?.stop();
      }, 3000).unref();
    }
    return summary(run);
  }

  function followup(context, id, body) {
    ensureOpen();
    const run = get(context, id);
    if (typeof authorizeStart === 'function') authorizeStart(context, { id, agentId: run.agentId, ...body });
    if (active(run) || !run.connection || !run.remoteSessionId) throw new Error('当前 Agent 会话无法继续');
    if (normalizeCwd(context.cwd) !== run.cwd) throw new Error('请回到任务原工作目录继续');
    const current = listAgents().find((agent) => agent.id === run.agentId);
    if (!current || JSON.stringify(current) !== run.agentConfig) {
      run.connection.stop();
      throw new Error('Agent 连接已变更，请启动新会话');
    }
    if (!run.readOnly && current.projects !== undefined) projectCwd(context.cwd, current.projects);
    void prompt(run, promptText(body.prompt));
    return summary(run);
  }

  function connections() {
    return listConfigured().map(({ id, name, transport, command, args, projects }) => {
      const connection = { id, name, transport, command, args: [...args] };
      if (projects !== undefined) connection.projects = [...projects];
      return connection;
    });
  }

  let scanController;
  let diskScan = { state: 'idle', directories: 0, skipped: 0 };
  const diskAgents = new Map();
  const localKey = (entry, target) => JSON.stringify([entry.preset, entry.transport, target]);

  function startDiskScan() {
    ensureOpen();
    if (scanController) return;
    scanController = new AbortController();
    const { signal } = scanController;
    diskAgents.clear();
    diskScan = { state: 'running', directories: 0, skipped: 0 };
    void scanLocalAgentDisks({
      signal,
      roots: diskScanRoots,
      onDirectory(readable) {
        diskScan.directories += 1;
        if (!readable) diskScan.skipped += 1;
      },
      onFound(entry) {
        const identity = localExecutableIdentity(entry.command);
        if (identity && !diskAgents.has(localKey(entry, identity))) diskAgents.set(localKey(entry, identity), entry);
      },
    }).then(() => {
      diskScan.state = signal.aborted ? 'cancelled' : 'done';
    }, () => {
      diskScan.state = 'failed';
    }).finally(() => { scanController = undefined; });
  }

  function stopDiskScan() {
    scanController?.abort();
  }

  function scanConnections(includeDisk = false) {
    const registered = connections();
    const registeredPaths = registered.map((record) => ({ record, target: localExecutableIdentity(record.command) }));
    const quick = detectLocalAgentCommands();
    const entries = includeDisk ? [...quick, ...diskAgents.values()] : quick;
    const seen = new Set();
    const detected = entries.flatMap((entry) => {
      const target = localExecutableIdentity(entry.command);
      const key = localKey(entry, target);
      if (!target || seen.has(key)) return [];
      seen.add(key);
      const match = registeredPaths.find(({ record, target: registeredTarget }) => {
        if (registeredTarget !== target || record.transport !== entry.transport) return false;
        if (entry.transport === 'acp') {
          const preferred = entry.args.every((arg, index) => record.args[index] === arg);
          if (!preferred && !(entry.preset === 'dsh' && record.args[0] === 'acp')) return false;
        }
        return true;
      });
      return [{ ...entry, connectionId: match?.record.id ?? null }];
    });
    return { connections: registered, detected, ...(includeDisk ? { diskScan: { ...diskScan } } : {}) };
  }

  function registerDetected(transport, command, preset) {
    const scan = scanConnections(true);
    const entry = scan.detected.find((candidate) => candidate.transport === transport &&
      candidate.command === command && candidate.preset === (preset ?? transport));
    if (!entry) throw configError('本机扫描结果已变化，请重新扫描后添加。');
    if (entry.connectionId) return scan.connections.find(({ id }) => id === entry.connectionId);
    const taken = new Set(scan.connections.map(({ id }) => id));
    let id = entry.preset;
    for (let suffix = 2; taken.has(id); suffix += 1) id = `${entry.preset}-${suffix}`;
    return saveConnection({ id, name: entry.name, transport, command: entry.command, args: entry.args, projects: [] });
  }

  // Creation and editing share one id: an existing id is replaced in place so
  // concurrent settings UI saves cannot create duplicate records, while every
  // other record (including legacy entries without transport/args) is written
  // back untouched. Duplicate ids already present on disk are rejected above.
  function saveConnection(input) {
    const record = normalizeAgent(input);
    assertExecutable(record.command);
    if (!transportFor(record.transport)) {
      throw configError(`不支持的 Agent 传输：${record.transport}`);
    }
    const { document, entries } = readConfigDocument(resolvedConfigFile);
    const agents = entries.slice();
    const index = agents.findIndex((entry) => (
      entry && typeof entry === 'object' && !Array.isArray(entry) && entry.id === record.id
    ));
    if (index >= 0) {
      agents[index] = record;
    } else {
      if (agents.length >= maxConfiguredAgents) {
        throw configError(`Agent 配置最多 ${maxConfiguredAgents} 项`);
      }
      agents.push(record);
    }
    writeConfigDocument(resolvedConfigFile, { ...document, agents });
    const saved = { ...record, args: [...record.args] };
    if (record.projects !== undefined) saved.projects = [...record.projects];
    return saved;
  }

  function removeConnection(id) {
    if (typeof id !== 'string' || !validAgentId.test(id)) return false;
    const { document, entries } = readConfigDocument(resolvedConfigFile);
    const index = entries.findIndex((entry) => (
      entry && typeof entry === 'object' && !Array.isArray(entry) && entry.id === id
    ));
    if (index < 0) return false;
    const agents = entries.slice();
    agents.splice(index, 1);
    writeConfigDocument(resolvedConfigFile, { ...document, agents });
    return true;
  }

  async function testConnection(id, cwd) {
    ensureOpen();
    if (typeof id !== 'string' || !validAgentId.test(id)) throw new Error('请选择已登记的 Agent');
    const agent = listConfigured().find((item) => item.id === id);
    if (!agent) throw new Error('请选择已登记的 Agent');
    const directory = normalizeCwd(cwd);
    const factory = transportFor(agent.transport);
    if (!factory) throw new Error(`不支持的 Agent 传输：${agent.transport}`);
    // Probe in the safest mode the transport advertises. Generic ACP keeps
    // its legacy writable behavior because it has no read-only guarantee.
    const readOnly = factory.supportsReadOnly === true;
    let connection;
    if (typeof createSandbox !== 'function') throw new Error('外部 Agent 隔离不可用，未启动');
    const sandbox = createSandbox(null, agent, { probe: true, cwd: directory });
    if (!sandbox?.config || typeof sandbox.cleanup !== 'function') throw new Error('外部 Agent 隔离不可用，未启动');
    try {
      connection = factory({
        entry: agent, cwd: directory, readOnly, projects: agent.projects, sandbox,
        onUpdate() {}, onDiagnostic() {}, onClose() { sandbox.cleanup(); },
      });
      const info = await connection.request('initialize', initializeParams);
      if (info?.protocolVersion !== 1) throw new Error('此连接需要支持 ACP v1');
      return { ok: true, protocolVersion: 1 };
    } finally {
      try { connection?.stop(); } catch {}
      if (!connection) sandbox.cleanup();
      else { const timer = setTimeout(sandbox.cleanup, 2500); timer.unref?.(); }
    }
  }

  async function result(context, id, options = {}) {
    ensureOpen();
    const { signal, onUpdate, timeoutMs } = options || {};
    const run = get(context, id);
    if (onUpdate !== undefined && typeof onUpdate !== 'function') {
      throw new TypeError('onUpdate 必须是函数');
    }
    if (signal !== undefined && signal !== null && typeof signal.addEventListener !== 'function') {
      throw new TypeError('signal 必须是 AbortSignal');
    }
    const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : resultTimeoutMs;
    if (signal?.aborted) {
      cancel(context, id);
      throw abortError();
    }
    if (!active(run)) {
      const current = summary(run);
      if (onUpdate) {
        try { onUpdate(current); } catch {}
      }
      return current;
    }

    return new Promise((resolve, reject) => {
      const waiter = {
        run, done: false, timer: null, timeoutTimer: null,
        last: '', signal, onUpdate, resolve, reject, finish: null,
      };
      const emit = () => {
        if (!waiter.onUpdate) return;
        const current = summary(run);
        const serialized = JSON.stringify(current);
        if (serialized === waiter.last) return;
        waiter.last = serialized;
        try { waiter.onUpdate(current); } catch {}
      };
      const onAbort = () => {
        if (waiter.done) return;
        try { cancel(context, run.id); } catch {}
        waiter.finish(abortError());
      };
      waiter.finish = (error) => {
        if (waiter.done) return;
        waiter.done = true;
        clearInterval(waiter.timer);
        clearTimeout(waiter.timeoutTimer);
        signal?.removeEventListener?.('abort', onAbort);
        waiters.delete(waiter);
        if (error) reject(error);
        else resolve(summary(run));
      };
      if (signal?.addEventListener) signal.addEventListener('abort', onAbort, { once: true });
      waiter.timer = setInterval(() => {
        if (waiter.done) return;
        if (closed) {
          waiter.finish(managerClosedError());
          return;
        }
        emit();
        if (!active(run)) waiter.finish();
      }, resultPollMs);
      waiter.timeoutTimer = setTimeout(() => {
        if (waiter.done) return;
        try { cancel(context, run.id); } catch {}
        waiter.finish(resultTimeoutError());
      }, timeout);
      waiters.add(waiter);
      emit();
    });
  }

  const cleanup = setInterval(() => {
    for (const run of runs.values()) {
      if (!active(run) && run.connection && Date.now() - run.updated > idleMs) run.connection.stop();
    }
  }, 30000);
  cleanup.unref();

  return {
    hasActive: () => [...runs.values()].some(active),
    status(context) {
      return {
        agents: listAgents().map(({ id, name, transport }) => ({ id, name, transport })),
        runs: [...runs.values()].filter((run) => run.scope === scopeOf(context)).reverse().map(summary),
      };
    },
    connections,
    scanConnections,
    startDiskScan,
    stopDiskScan,
    registerDetected,
    saveConnection,
    removeConnection,
    testConnection,
    start,
    cancel,
    followup,
    result,
    get: (context, id) => summary(get(context, id)),
    detectLocalCommands: detectLocalAgentCommands,
    close() {
      if (closed) return;
      closed = true;
      stopDiskScan();
      clearInterval(cleanup);
      // A result() caller must not be left waiting once the manager is closed,
      // even if a child takes time to exit.
      for (const waiter of [...waiters]) waiter.finish(managerClosedError());
      for (const run of runs.values()) {
        try { run.connection?.stop(); } catch {}
        try { run.cleanupSandbox?.(); } catch {}
      }
    },
  };
}
