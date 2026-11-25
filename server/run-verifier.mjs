import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { classifyCommand, MODE_UNATTENDED } from './security-policy.mjs';
import { verificationEnv } from './task-env.mjs';

const MAX_EVIDENCE = 2000;
export const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
export const MIN_COMMAND_TIMEOUT_MS = 1;
export const MAX_COMMAND_TIMEOUT_MS = 600_000;
export const DEFAULT_COMMAND_RETRIES = 0;
export const MAX_COMMAND_RETRIES = 3;
export const DEFAULT_RETRY_DELAY_MS = 500;
export const MAX_RETRY_DELAY_MS = 5_000;
export const MAX_SUBGOALS = 20;
export const SUBGOAL_TEXT_MAX = 500;
export const PERMISSION_MODES = Object.freeze(['ask', 'smart', 'full']);
const SUPPORTED_TYPES = new Set([
  'file_exists',
  'file_not_exists',
  'file_contains',
  'command',
  'json_field',
  'deliverable_ready',
  'manual',
  // Subgoals are explicit human-acceptance items. They are never auto-passed
  // even when they appear in a persisted successCriteria array.
  'subgoal',
]);

function truncate(value, max = MAX_EVIDENCE) {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function clampInt(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

function normalizeTimeoutMs(value, fallback = DEFAULT_COMMAND_TIMEOUT_MS) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(MAX_COMMAND_TIMEOUT_MS, Math.max(MIN_COMMAND_TIMEOUT_MS, Math.trunc(parsed)));
}

function iso() {
  return new Date().toISOString();
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a && b && typeof a === 'object') {
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a)) {
      return a.length === b.length && a.every((value, index) => deepEqual(value, b[index]));
    }
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    return (
      keysA.length === keysB.length &&
      keysA.every((key) => deepEqual(a[key], b[key]))
    );
  }
  return false;
}

function hasMeaningfulValue(value) {
  if (value === undefined || value === null || value === false) return false;
  if (value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

/**
 * Normalize user- or planner-provided acceptance criteria into a stable shape.
 * Plain strings are treated as manual review items, never as auto-passed.
 */
export function normalizeCriteria(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const used = new Set();
  const out = [];
  list.slice(0, 20).forEach((item, index) => {
    if (out.length >= 20) return;
    if (typeof item === 'string') {
      const description = item.trim();
      if (!description) return;
      let id = `crit-${index + 1}`;
      while (used.has(id)) id = `${id}x`;
      used.add(id);
      out.push({ id, description: description.slice(0, 500), type: 'manual' });
      return;
    }
    if (!item || typeof item !== 'object') return;
    const description = String(item.description || item.title || '').trim();
    if (!description) return;
    const type = SUPPORTED_TYPES.has(String(item.type)) ? String(item.type) : 'manual';
    let id = String(item.id || `crit-${index + 1}`);
    while (used.has(id)) id = `${id}x`;
    used.add(id);
    const criterion = { id, description: description.slice(0, 500), type };
    if (item.path != null) criterion.path = String(item.path).slice(0, 1000);
    if (item.contains != null) criterion.contains = String(item.contains).slice(0, 2000);
    if (item.command != null) criterion.command = String(item.command).slice(0, 2000);
    if (item.expectedExitCode != null) {
      const code = Number(item.expectedExitCode);
      criterion.expectedExitCode = Number.isFinite(code) ? code : 0;
    }
    if (item.field != null) criterion.field = String(item.field).slice(0, 200);
    if (Object.prototype.hasOwnProperty.call(item, 'equals')) criterion.equals = item.equals;
    if (type === 'command') {
      // Command quality gates: every command criterion carries explicit
      // deterministic limits so a verification command cannot run forever,
      // and retries only happen for a failed/timed-out attempt.
      criterion.timeoutMs = normalizeTimeoutMs(item.timeoutMs);
      criterion.retries = clampInt(
        item.retries,
        DEFAULT_COMMAND_RETRIES,
        0,
        MAX_COMMAND_RETRIES
      );
      criterion.retryDelayMs = clampInt(
        item.retryDelayMs,
        DEFAULT_RETRY_DELAY_MS,
        0,
        MAX_RETRY_DELAY_MS
      );
    }
    out.push(criterion);
  });
  return out;
}

/**
 * Normalize subgoal text: one line, trimmed, capped. Subgoals are manual
 * acceptance criteria, not auto-passed checks.
 */
export function normalizeSubgoalText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim().slice(0, SUBGOAL_TEXT_MAX);
}

/**
 * Normalize `subgoals` input into a stable, deduped list. Ids are
 * `subgoal-1`, `subgoal-2`, ...; existing valid ids are preserved so an
 * appended subgoal never renumbers earlier ones. Maximum 20 entries.
 */
export function normalizeSubgoals(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const usedIds = new Set();
  const seenTexts = new Set();
  const out = [];
  for (const item of list) {
    if (out.length >= MAX_SUBGOALS) break;
    let text = '';
    let rawId = '';
    let addedAt = '';
    if (typeof item === 'string') {
      text = normalizeSubgoalText(item);
    } else if (item && typeof item === 'object') {
      const rawText =
        typeof item.text === 'string'
          ? item.text
          : typeof item.description === 'string'
            ? item.description
            : typeof item.title === 'string'
              ? item.title
              : '';
      text = normalizeSubgoalText(rawText);
      rawId = String(item.id || '');
      if (typeof item.addedAt === 'string') addedAt = item.addedAt;
    }
    if (!text || seenTexts.has(text)) continue;
    seenTexts.add(text);
    let id =
      /^subgoal-\d+$/.test(rawId) && !usedIds.has(rawId) ? rawId : '';
    if (!id) {
      let next = 1;
      while (usedIds.has(`subgoal-${next}`)) next += 1;
      id = `subgoal-${next}`;
    }
    usedIds.add(id);
    const entry = { id, text };
    if (addedAt) entry.addedAt = addedAt;
    out.push(entry);
  }
  return out;
}

/** Map the run's persisted subgoals to manual verification criteria. */
export function subgoalCriteria(run) {
  const source =
    Array.isArray(run?.subgoals) && run.subgoals.length > 0
      ? run.subgoals
      : run?.goal?.subgoals;
  return normalizeSubgoals(source).map((subgoal) => ({
    id: subgoal.id,
    description: subgoal.text,
    type: 'subgoal',
  }));
}

/**
 * Validate a permission mode. Anything that is not exactly ask/smart/full
 * (after trim/case normalization) is invalid; this never guesses `full`.
 */
export function normalizePermissionMode(raw) {
  if (typeof raw !== 'string') return null;
  const mode = raw.trim().toLowerCase();
  return PERMISSION_MODES.includes(mode) ? mode : null;
}

/**
 * The acceptance criteria a run is actually judged against: explicit goal
 * success criteria when present, otherwise the approved plan's acceptance
 * list. Always normalized so approval fingerprints and verification compare
 * the same shape.
 */
export function effectiveCriteria(run) {
  const goalCriteria =
    Array.isArray(run?.goal?.successCriteria) && run.goal.successCriteria.length > 0
      ? run.goal.successCriteria
      : null;
  return normalizeCriteria(goalCriteria ?? run?.plan?.acceptance);
}

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const fields = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${fields.join(',')}}`;
  }
  const serialized = JSON.stringify(value);
  return serialized === undefined ? 'null' : serialized;
}

function fingerprintSubgoals(run) {
  const source =
    Array.isArray(run?.subgoals) && run.subgoals.length > 0
      ? run.subgoals
      : run?.goal?.subgoals;
  return normalizeSubgoals(source);
}

/**
 * Stable content fingerprint of the acceptance contract the user approved:
 * plan version + normalized effective criteria + subgoals. Executed task state
 * (status/attempts/output) is intentionally excluded so normal progress does
 * not invalidate an approval.
 */
export function criteriaFingerprint(run) {
  const version = Number(run?.plan?.version);
  const payload = {
    planVersion: Number.isFinite(version) ? version : null,
    criteria: effectiveCriteria(run),
    subgoals: fingerprintSubgoals(run),
  };
  return crypto
    .createHash('sha256')
    .update(canonicalJson(payload), 'utf8')
    .digest('hex');
}

/**
 * Canonical absolute workspace path. Only an existing directory is accepted;
 * relative, missing or unresolvable paths return null (fail closed).
 */
export function canonicalWorkspacePath(input) {
  if (typeof input !== 'string') return null;
  const candidate = input.trim();
  if (!candidate || !path.isAbsolute(candidate)) return null;
  try {
    const real = fs.realpathSync(candidate);
    return fs.statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

function authorizationFailure(code, reason) {
  return { ok: false, code, reason, permissionMode: null };
}

/**
 * Execution scope check for conversational Goal runs (`mode === 'goal'` with
 * `goalExecutionScope`). Unlike Plan mode, Goals do not require an internal
 * plan-version approval transaction — they execute directly under the user's
 * real workspace and permission mode captured when the user launched/resumed
 * the Goal. Still fails closed on missing/mismatched workspace or invalid
 * permission mode, and never silently upgrades permission to `full`.
 *
 * @returns {{ok: boolean, code: string, reason: string, permissionMode: string|null}}
 */
export function checkGoalExecutionScope(run, { workspacePath } = {}) {
  if (typeof workspacePath !== 'string' || !workspacePath.trim()) {
    return authorizationFailure(
      'WORKSPACE_REQUIRED',
      '缺少当前工作区，拒绝执行与验收。'
    );
  }
  const scope = run?.goalExecutionScope;
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) {
    return authorizationFailure(
      'GOAL_SCOPE_MISSING',
      '缺少目标执行范围绑定，无法继续执行。'
    );
  }
  const permissionMode = normalizePermissionMode(scope.permissionMode);
  if (!permissionMode) {
    return authorizationFailure(
      'PERMISSION_MODE_MISSING',
      '缺少有效的权限模式（ask/smart/full），无法继续执行。'
    );
  }
  const storedBinding = scope.workspacePath;
  const boundWorkspace = canonicalWorkspacePath(storedBinding);
  if (!boundWorkspace || storedBinding !== boundWorkspace) {
    return authorizationFailure(
      'WORKSPACE_BINDING_MISSING',
      '目标未绑定有效的工作区规范路径，已停止执行。'
    );
  }
  const currentWorkspace = canonicalWorkspacePath(workspacePath);
  if (!currentWorkspace || currentWorkspace !== boundWorkspace) {
    return authorizationFailure(
      'WORKSPACE_MISMATCH',
      '当前工作区与目标启动时的工作区不一致，已停止执行。'
    );
  }
  return {
    ok: true,
    code: 'GOAL_SCOPE_VALID',
    reason: '目标权限与工作区范围校验通过。',
    permissionMode,
  };
}

/**
 * Shared execution-auth resolver: conversational Goal runs with an explicit
 * `goalExecutionScope` use `checkGoalExecutionScope` (no plan-version approval
 * gate); Plan mode and legacy explicitly-approved runs keep strict
 * `checkRunAuthorization`.
 */
export function resolveRunExecutionAuth(run, options = {}) {
  if (run?.mode === 'goal' && run?.goalExecutionScope) {
    return checkGoalExecutionScope(run, options);
  }
  return checkRunAuthorization(run, options);
}

/**
 * Fail-closed authorization check shared by the executor and verifier. A plan
 * version alone is not an authorization: the approval transaction must name
 * the same plan version, a valid permission mode, the acceptance fingerprint
 * the user saw, and an absolute canonical workspace directory. The stored
 * workspace string must already be canonical (not merely realpath-able), and
 * the live effective workspace is mandatory: it is canonicalized and must
 * equal the stored canonical binding.
 *
 * @returns {{ok: boolean, code: string, reason: string, permissionMode: string|null}}
 */
export function checkRunAuthorization(run, { workspacePath } = {}) {
  // The effective workspace is mandatory. Callers must pass the directory the
  // run is actually executing in; an absent value never degrades into a cwd
  // fallback or a skipped comparison.
  if (typeof workspacePath !== 'string' || !workspacePath.trim()) {
    return authorizationFailure(
      'WORKSPACE_REQUIRED',
      '缺少当前工作区，无法核对授权绑定，拒绝执行与验收。'
    );
  }
  const plan = run?.plan;
  if (
    !plan ||
    plan.version === undefined ||
    plan.version === null ||
    plan.version === ''
  ) {
    return authorizationFailure(
      'PLAN_NOT_APPROVED',
      '计划不存在或缺少版本，未获批准，拒绝执行与验收。'
    );
  }
  const planVersion = Number(plan.version);
  const approvedVersion = Number(run?.approvedPlanVersion);
  if (
    !Number.isFinite(planVersion) ||
    planVersion <= 0 ||
    planVersion !== approvedVersion
  ) {
    return authorizationFailure(
      'PLAN_NOT_APPROVED',
      '当前计划版本与已批准版本不一致，需要重新批准计划。'
    );
  }
  const authorization = run?.authorization;
  if (
    !authorization ||
    typeof authorization !== 'object' ||
    Array.isArray(authorization)
  ) {
    return authorizationFailure(
      'AUTHORIZATION_MISSING',
      '缺少计划授权记录，需要重新批准后执行。'
    );
  }
  if (Number(authorization.planVersion) !== planVersion) {
    return authorizationFailure(
      'AUTHORIZATION_VERSION_MISMATCH',
      '授权记录绑定的计划版本与当前计划不一致，需要重新批准。'
    );
  }
  const permissionMode = normalizePermissionMode(authorization.permissionMode);
  if (!permissionMode) {
    return authorizationFailure(
      'PERMISSION_MODE_MISSING',
      '授权记录缺少有效的权限模式（ask/smart/full），需要重新批准。'
    );
  }
  if (
    typeof authorization.criteriaHash !== 'string' ||
    !authorization.criteriaHash.trim()
  ) {
    return authorizationFailure(
      'CRITERIA_FINGERPRINT_MISSING',
      '授权记录缺少验收标准指纹，需要重新批准。'
    );
  }
  if (authorization.criteriaHash !== criteriaFingerprint(run)) {
    return authorizationFailure(
      'CRITERIA_CHANGED',
      '验收标准在批准后发生变化，需要重新批准。'
    );
  }
  const storedBinding = authorization.workspacePath;
  const boundWorkspace = canonicalWorkspacePath(storedBinding);
  if (!boundWorkspace) {
    return authorizationFailure(
      'WORKSPACE_BINDING_MISSING',
      '授权记录未绑定有效的工作区绝对路径，需要重新批准。'
    );
  }
  // The persisted binding must already be the canonical absolute path that
  // was captured at approval. Re-canonicalizing a stale stored value would
  // let a replaced symlink move both the approval and the live workspace to a
  // different directory without invalidating the fingerprint.
  if (storedBinding !== boundWorkspace) {
    return authorizationFailure(
      'WORKSPACE_BINDING_NOT_CANONICAL',
      '授权绑定的工作区不是批准时的规范绝对路径（可能已被替换或重定位），需要重新批准。'
    );
  }
  // Every caller supplied a non-empty effective workspace (checked above);
  // it must canonicalize to the stored canonical binding.
  const currentWorkspace = canonicalWorkspacePath(workspacePath);
  if (!currentWorkspace || currentWorkspace !== boundWorkspace) {
    return authorizationFailure(
      'WORKSPACE_MISMATCH',
      '当前工作区与授权绑定的工作区不一致，已停止执行。'
    );
  }
  return {
    ok: true,
    code: 'AUTHORIZED',
    reason: '计划版本、权限模式、验收标准与工作区绑定均有效。',
    permissionMode,
  };
}

function realWorkspace(workspace) {
  try {
    return fs.realpathSync(workspace);
  } catch {
    return path.resolve(workspace);
  }
}

function nearestExistingRealPath(target) {
  let current = target;
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(target);
    current = parent;
  }
  try {
    const real = fs.realpathSync(current);
    return path.join(real, path.relative(current, target));
  } catch {
    return path.resolve(target);
  }
}

function resolveWithinWorkspace(workspace, rawPath) {
  if (!rawPath) return { ok: false, reason: '未提供路径' };
  const root = realWorkspace(workspace);
  const absolute = path.isAbsolute(rawPath)
    ? path.normalize(rawPath)
    : path.resolve(root, rawPath);
  const target = nearestExistingRealPath(absolute);
  const relative = path.relative(root, target);
  const outside = relative.startsWith('..') || path.isAbsolute(relative);
  if (outside) return { ok: false, reason: '路径不在工作区内', absolute: target };
  return { ok: true, absolute: target };
}

function readFileSafe(file, limit = 2 * 1024 * 1024) {
  const stat = fs.statSync(file);
  if (!stat.isFile()) throw new Error('不是文件');
  const fd = fs.openSync(file, 'r');
  try {
    const length = Math.min(stat.size, limit);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, 0);
    return buffer.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function getField(value, field) {
  if (!field) return value;
  return String(field)
    .split('.')
    .filter(Boolean)
    .reduce((current, key) => {
      if (current == null) return undefined;
      if (Array.isArray(current) && /^\d+$/.test(key)) return current[Number(key)];
      return current[key];
    }, value);
}

/**
 * Run a verification command once asynchronously so pause/cancel can still be
 * serviced while it runs. shouldStop() lets the executor abort promptly.
 * Kept as a single-attempt primitive; retry policy lives in
 * runCommandWithRetries so a passing gate is never retried.
 *
 * The command runs in a non-login `/bin/sh -c` with an allowlisted environment
 * (never the server's full process env). `-c` is used deliberately: a login
 * shell would source profile files and could re-introduce arbitrary state.
 */
function runCommandOnce(
  command,
  cwd,
  timeoutMs,
  shouldStop,
  env = verificationEnv()
) {
  if (!command) {
    return Promise.resolve({
      status: 'manual',
      actual: '未提供验收命令',
      evidence: '需要人工确认',
      exitCode: null,
      durationMs: 0,
    });
  }
  const startedAt = Date.now();
  const childEnv = env && typeof env === 'object' ? env : verificationEnv();
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-c', command], {
      cwd,
      env: { ...childEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
      // Own process group: a timed-out test command often spawns servers.
      // Killing only the shell leaves them running.
      detached: process.platform !== 'win32',
    });
    let stdout = '';
    let stderr = '';
    let done = false;
    let timer = null;
    let stopTimer = null;
    const finish = (result) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (stopTimer) clearInterval(stopTimer);
      resolve({ ...result, durationMs: Date.now() - startedAt });
    };
    const kill = () => {
      const signal = (name) => {
        if (process.platform !== 'win32' && child.pid) {
          try {
            process.kill(-child.pid, name);
            return;
          } catch {}
        }
        try { child.kill(name); } catch {}
      };
      signal('SIGTERM');
      const killTimer = setTimeout(() => signal('SIGKILL'), 1500);
      killTimer.unref?.();
    };
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      if (stdout.length > 4 * 1024 * 1024) {
        stdout = stdout.slice(-2 * 1024 * 1024);
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 4 * 1024 * 1024) {
        stderr = stderr.slice(-2 * 1024 * 1024);
      }
    });
    child.on('error', (error) => {
      finish({
        status: 'failed',
        actual: `命令无法执行：${error.message}`,
        evidence: truncate(`${stdout}${stderr}`),
        exitCode: null,
        spawnError: true,
      });
    });
    child.on('close', (code) => {
      finish({
        status: 'failed',
        actual: `exit=${code}`,
        exitCode: code,
        evidence: truncate(`${stdout}${stderr}`),
      });
    });
    timer = setTimeout(() => {
      kill();
      finish({
        status: 'failed',
        actual: '验收命令超时',
        evidence: truncate(`${stdout}${stderr}`),
        exitCode: null,
        timedOut: true,
      });
    }, normalizeTimeoutMs(timeoutMs));
    if (typeof shouldStop === 'function') {
      stopTimer = setInterval(() => {
        if (done) return;
        if (shouldStop()) {
          kill();
          finish({
            status: 'failed',
            actual: '验收因暂停或取消而中止',
            evidence: truncate(`${stdout}${stderr}`),
            exitCode: null,
            aborted: true,
          });
        }
      }, 200);
      stopTimer.unref?.();
    }
  });
}

/**
 * Sleep between retries, but wake up quickly when the run is paused/cancelled.
 * Returns true when a stop was requested.
 */
async function delayWithStop(ms, shouldStop) {
  const end = Date.now() + Math.max(0, ms);
  while (Date.now() < end) {
    if (typeof shouldStop === 'function' && shouldStop()) return true;
    await new Promise((resolve) => {
      setTimeout(resolve, Math.min(100, Math.max(1, end - Date.now())));
    });
  }
  return typeof shouldStop === 'function' ? shouldStop() : false;
}

/**
 * Command quality gate: run with a hard per-attempt timeout; retry only when
 * the host has independently certified the command read-only. Criteria supplied
 * by a model or user do not constitute that certification.
 */
async function runCommandWithRetries(command, cwd, options = {}) {
  const retries = clampInt(options.retries, DEFAULT_COMMAND_RETRIES, 0, MAX_COMMAND_RETRIES);
  const retryDelayMs = clampInt(
    options.retryDelayMs,
    DEFAULT_RETRY_DELAY_MS,
    0,
    MAX_RETRY_DELAY_MS
  );
  const expectedExitCode = Number.isFinite(options.expectedExitCode)
    ? options.expectedExitCode
    : 0;
  const shouldStop =
    typeof options.shouldStop === 'function' ? options.shouldStop : null;
  const startedAt = Date.now();
  const attempts = [];
  let last = null;

  for (let attempt = 1; attempt <= retries + 1; attempt += 1) {
    if (shouldStop && shouldStop()) {
      last = {
        status: 'failed',
        actual: '验收因暂停或取消而中止',
        evidence: '',
        exitCode: null,
        aborted: true,
        durationMs: 0,
      };
      break;
    }
    last = await runCommandOnce(
      command,
      cwd,
      options.timeoutMs,
      shouldStop,
      options.env || verificationEnv()
    );
    attempts.push({
      attempt,
      exitCode: last.exitCode ?? null,
      timedOut: Boolean(last.timedOut),
      aborted: Boolean(last.aborted),
      durationMs: last.durationMs,
    });
    const passed =
      !last.timedOut &&
      !last.aborted &&
      !last.spawnError &&
      last.exitCode === expectedExitCode;
    if (passed) break;
    if (last.aborted || last.spawnError || options.hostVerifiedReadOnly !== true) break;
    if (attempt <= retries) {
      const stopped = await delayWithStop(retryDelayMs, shouldStop);
      if (stopped) {
        last = {
          ...last,
          aborted: true,
          actual: '验收因暂停或取消而中止',
        };
        break;
      }
    }
  }

  const passed =
    Boolean(last) &&
    !last.timedOut &&
    !last.aborted &&
    !last.spawnError &&
    last.exitCode === expectedExitCode;
  return {
    ...last,
    attempts: attempts.length,
    attemptResults: attempts,
    durationMs: Date.now() - startedAt,
    passed,
  };
}

/**
 * A command criterion that the authorization/security policy refuses to run.
 * It is reported as `blocked` (never `failed`/`manual`) so the run cannot be
 * completed, retried, or turned into a manual pass implicitly.
 */
function blockedCommandResult(base, criterion, code, reason) {
  const text = truncate(reason || '命令被阻止，未执行。', 1000);
  return {
    ...base,
    expected: `命令按授权与安全策略执行：${criterion.command || ''}`,
    actual: text,
    evidence: '',
    status: 'blocked',
    code,
    reason: text,
    permissionDenied: true,
    attempts: 0,
    exitCode: null,
    durationMs: 0,
  };
}

async function verifyOne(criterion, workspace, options) {
  const base = {
    id: criterion.id,
    description: criterion.description,
    type: criterion.type,
    expected: '',
    actual: '',
  };

  if (criterion.type === 'deliverable_ready') {
    const tasks = Array.isArray(options?.run?.plan?.tasks)
      ? options.run.plan.tasks
      : [];
    const incomplete = tasks.filter((t) => t.status !== 'completed');
    const combinedOutput = tasks
      .map((t) => String(t.output || '').trim())
      .filter(Boolean)
      .join('\n\n');
    const keyword =
      typeof criterion.contains === 'string' ? criterion.contains.trim() : '';
    const hasKeyword =
      !keyword ||
      combinedOutput.toLowerCase().includes(keyword.toLowerCase());
    const substantive = combinedOutput.replace(/\s+/g, '').length >= 40;
    const passed = tasks.length > 0 && incomplete.length === 0 && substantive && hasKeyword;
    return {
      ...base,
      expected: keyword
        ? `步骤全部完成并产出包含「${keyword}」的完整交付说明`
        : '步骤全部完成并产出完整的交付说明',
      actual:
        incomplete.length > 0
          ? `仍有 ${incomplete.length} 个步骤未完成`
          : !substantive
            ? '未产出足够完整的交付内容'
            : !hasKeyword
              ? `交付内容缺少关键项「${keyword}」`
              : `已完成全部 ${tasks.length} 步，产出内容 ${combinedOutput.length} 字符`,
      evidence: truncate(combinedOutput, 800),
      // A self-reported deliverable can be ready for review, but cannot prove
      // the requested outcome exists or is correct. Preserve readiness failures.
      status: passed ? 'manual' : 'failed',
    };
  }

  if (criterion.type === 'manual' || criterion.type === 'subgoal') {
    return {
      ...base,
      expected:
        criterion.type === 'subgoal'
          ? '人工确认子目标已满足（不自动通过）'
          : '人工确认满足验收条件',
      actual: '需要人工确认',
      status: 'manual',
    };
  }

  if (criterion.type === 'command') {
    const cwd = options.workspacePath || workspace;
    const expectedCode = Number.isFinite(criterion.expectedExitCode)
      ? criterion.expectedExitCode
      : 0;
    // Pause/cancel has priority over policy evaluation and spawn.
    if (typeof options.shouldStop === 'function' && options.shouldStop()) {
      return {
        ...base,
        expected: `命令退出码 ${expectedCode}：${criterion.command || ''}`,
        actual: '验收因暂停或取消而中止',
        evidence: '',
        status: 'failed',
        attempts: 0,
        exitCode: null,
        durationMs: 0,
        aborted: true,
      };
    }
    if (!criterion.command || !String(criterion.command).trim()) {
      return {
        ...base,
        expected: '提供可执行的验收命令',
        actual: '未提供验收命令',
        status: 'manual',
        evidence: '需要人工确认',
        attempts: 0,
        exitCode: null,
        durationMs: 0,
      };
    }
    let decision;
    try {
      decision = classifyCommand({
        command: criterion.command,
        cwd,
        mode: MODE_UNATTENDED,
        env: options.commandEnv || verificationEnv(),
        activeProfileHome: options.activeProfileHome,
        cortexRoot: options.cortexRoot,
      });
    } catch (error) {
      return blockedCommandResult(
        base,
        criterion,
        'POLICY_ERROR',
        `安全策略检查失败：${error?.message || error}`
      );
    }
    if (!decision || decision.action !== 'allow') {
      const code =
        decision && typeof decision.code === 'string' && decision.code.trim()
          ? decision.code
          : 'POLICY_BLOCKED';
      const reason =
        decision && decision.reason
          ? String(decision.reason)
          : '命令被安全策略阻止，未执行。';
      return blockedCommandResult(base, criterion, code, reason);
    }
    const permissionMode = options.permissionMode;
    if (permissionMode === 'ask') {
      return blockedCommandResult(
        base,
        criterion,
        'PERMISSION_REQUIRED',
        'ask 权限模式要求逐条工具授权；无人值守验收没有交互确认通道，命令未执行。'
      );
    }
    if (permissionMode !== 'smart' && permissionMode !== 'full') {
      return blockedCommandResult(
        base,
        criterion,
        'PERMISSION_MODE_MISSING',
        '授权缺少有效的权限模式（ask/smart/full），命令未执行。'
      );
    }
    const commandGate = typeof options.beforeCommand === 'function'
      ? await options.beforeCommand(criterion) : null;
    if (commandGate?.check) return commandGate.check;
    if (commandGate === false) {
      return { ...base, status: 'blocked', expected: '核对命令执行效果',
        actual: '验收命令结果未知，请先核对。' };
    }
    const result = await runCommandWithRetries(criterion.command, cwd, {
      // Existing callers may pass a global command timeout; it keeps
      // precedence. Otherwise the normalized per-criterion value is used.
      timeoutMs:
        options.commandTimeoutMs != null
          ? options.commandTimeoutMs
          : criterion.timeoutMs,
      retries: criterion.retries,
      hostVerifiedReadOnly: typeof options.isReadOnlyCommand === 'function' &&
        options.isReadOnlyCommand(criterion.command, cwd) === true,
      retryDelayMs: criterion.retryDelayMs,
      expectedExitCode: expectedCode,
      shouldStop: options.shouldStop,
      env: options.commandEnv || verificationEnv(),
    });
    const status = result.passed ? 'passed' : 'failed';
    const attemptNote = result.attempts > 1 ? `（共 ${result.attempts} 次尝试）` : '';
    const summary = `attempts=${result.attempts} exit=${
      result.exitCode ??
      (result.timedOut ? 'timeout' : result.aborted ? 'aborted' : 'error')
    } durationMs=${result.durationMs}`;
    const check = {
      ...base,
      expected: `命令退出码 ${expectedCode}：${criterion.command}`,
      actual: `${result.actual || ''}${attemptNote}`,
      evidence: [result.evidence, summary].filter(Boolean).join('\n'),
      status,
      attempts: result.attempts,
      exitCode: result.exitCode ?? null,
      durationMs: result.durationMs,
      ...(result.timedOut ? { timedOut: true } : {}),
      ...(result.aborted ? { aborted: true } : {}),
    };
    if (typeof options.onCommandResult === 'function') await options.onCommandResult(criterion, check, commandGate);
    return check;
  }

  const resolved = resolveWithinWorkspace(workspace, criterion.path);
  if (!resolved.ok) {
    return {
      ...base,
      expected: `${criterion.path || '（未提供路径）'} 可检查`,
      actual: resolved.reason,
      status: 'failed',
    };
  }
  const file = resolved.absolute;

  try {
    if (criterion.type === 'file_exists') {
      let exists = false;
      try {
        exists = fs.statSync(file).isFile();
      } catch {}
      return {
        ...base,
        expected: `${criterion.path} 是存在的文件`,
        actual: exists ? '存在且是文件' : '不存在或不是文件',
        status: exists ? 'passed' : 'failed',
      };
    }

    if (criterion.type === 'file_not_exists') {
      const exists = fs.existsSync(file);
      return {
        ...base,
        expected: `${criterion.path} 不存在`,
        actual: exists ? '存在' : '不存在',
        status: exists ? 'failed' : 'passed',
      };
    }

    if (criterion.type === 'file_contains') {
      const needle = String(criterion.contains ?? '');
      if (!needle.trim()) {
        return {
          ...base,
          expected: `${criterion.path} 包含指定内容`,
          actual: '未配置要包含的内容，无法自动判定',
          status: 'manual',
        };
      }
      if (!fs.existsSync(file)) {
        return {
          ...base,
          expected: `${criterion.path} 包含指定内容`,
          actual: '文件不存在',
          status: 'failed',
        };
      }
      const content = readFileSafe(file);
      const found = content.includes(needle);
      return {
        ...base,
        expected: `${criterion.path} 包含“${truncate(needle, 200)}”`,
        actual: found ? '已找到' : '未找到',
        evidence: found ? '' : truncate(content, 1000),
        status: found ? 'passed' : 'failed',
      };
    }

    if (criterion.type === 'json_field') {
      if (!fs.existsSync(file)) {
        return {
          ...base,
          expected: `${criterion.path} 的 ${criterion.field || '(root)'} 满足条件`,
          actual: '文件不存在',
          status: 'failed',
        };
      }
      let parsed;
      try {
        parsed = JSON.parse(readFileSafe(file));
      } catch (error) {
        return {
          ...base,
          expected: `${criterion.path} 是合法 JSON`,
          actual: `JSON 解析失败：${error.message}`,
          status: 'failed',
        };
      }
      const value = getField(parsed, criterion.field);
      const hasExpected = Object.prototype.hasOwnProperty.call(criterion, 'equals');
      const passed = hasExpected
        ? deepEqual(value, criterion.equals)
        : hasMeaningfulValue(value);
      return {
        ...base,
        expected: hasExpected
          ? `${criterion.field || '(root)'} = ${JSON.stringify(criterion.equals)}`
          : `${criterion.field || '(root)'} 存在且不为空`,
        actual: `实际值：${truncate(JSON.stringify(value), 500)}`,
        status: passed ? 'passed' : 'failed',
      };
    }

    return {
      ...base,
      expected: '可自动验证的验收条件',
      actual: `未知验收类型：${criterion.type}`,
      status: 'manual',
    };
  } catch (error) {
    return {
      ...base,
      expected: '验收检查可执行',
      actual: `检查失败：${error.message}`,
      status: 'failed',
    };
  }
}

function abortedVerificationResult() {
  return {
    at: iso(),
    status: 'failed',
    aborted: true,
    checks: [
      {
        id: 'verification-aborted',
        description: '验收因暂停或取消而中止',
        type: 'command',
        expected: '验收可以执行',
        actual: '验收因暂停或取消而中止',
        evidence: '',
        status: 'failed',
        attempts: 0,
        exitCode: null,
        durationMs: 0,
        aborted: true,
      },
    ],
    passed: 0,
    failed: 1,
    manual: 0,
    blocked: 0,
  };
}

function blockedVerificationResult(code, reason) {
  return {
    at: iso(),
    status: 'blocked',
    checks: [
      {
        id: 'authorization',
        description: '运行授权校验',
        type: 'authorization',
        expected: '计划版本、权限模式、验收标准和工作区绑定与批准时一致',
        status: 'blocked',
        code,
        actual: reason,
        reason,
        attempts: 0,
        exitCode: null,
        durationMs: 0,
      },
    ],
    passed: 0,
    failed: 0,
    manual: 0,
    blocked: 1,
  };
}

/**
 * Rule-first acceptance verification. Commands, file checks and JSON structure
 * checks are deterministic; anything not objectively checkable becomes manual.
 *
 * Pause/cancel is checked before anything else. The caller must then supply an
 * explicit effective workspace (there is no cwd fallback), and the run must
 * carry a valid plan authorization bound to the same version, permission mode,
 * acceptance fingerprint and canonical workspace. Unauthorized runs evaluate
 * no criteria at all and return a single `blocked` check.
 */
export async function verifyRun(run, options = {}) {
  if (typeof options.shouldStop === 'function' && options.shouldStop()) {
    return abortedVerificationResult();
  }

  const requestedWorkspace =
    typeof options.workspacePath === 'string' ? options.workspacePath : '';
  if (!requestedWorkspace.trim()) {
    return blockedVerificationResult(
      'WORKSPACE_REQUIRED',
      '未提供显式工作区，无法核对授权绑定，拒绝验收。'
    );
  }
  const workspace = path.resolve(requestedWorkspace);

  const authorization = resolveRunExecutionAuth(run, { workspacePath: workspace });
  if (!authorization.ok) {
    return blockedVerificationResult(authorization.code, authorization.reason);
  }

  // Build the narrow command environment once per verification pass. It is
  // shared by every command criterion and never contains provider secrets or
  // the run-approval flag.
  const commandEnv = verificationEnv(options.envSource || process.env);
  const verifyOptions = {
    ...options,
    run,
    workspacePath: workspace,
    permissionMode: authorization.permissionMode,
    commandEnv,
    activeProfileHome: options.activeProfileHome,
    cortexRoot: options.cortexRoot,
  };

  const baseCriteria = effectiveCriteria(run);
  // Subgoals are always appended, even when the user/planner supplied other
  // criteria. They are manual checks, so they can never auto-complete a run.
  const criteria = [...baseCriteria];
  const usedIds = new Set(criteria.map((criterion) => String(criterion.id)));
  for (const subgoal of subgoalCriteria(run)) {
    let id = String(subgoal.id);
    while (usedIds.has(id)) id = `${id}s`;
    usedIds.add(id);
    criteria.push({ ...subgoal, id });
  }
  const checks = [];
  for (const criterion of criteria) {
    checks.push(await verifyOne(criterion, workspace, verifyOptions));
  }
  if (checks.length === 0) {
    checks.push({
      id: 'manual-review',
      description: '人工验收：未定义可自动验证的验收条件',
      type: 'manual',
      status: 'manual',
      expected: '人工确认目标结果',
      actual: '需要人工确认',
    });
  }
  const passed = checks.filter((check) => check.status === 'passed').length;
  const failed = checks.filter((check) => check.status === 'failed').length;
  const manual = checks.filter((check) => check.status === 'manual').length;
  const blocked = checks.filter((check) => check.status === 'blocked').length;
  const status =
    failed > 0
      ? 'failed'
      : blocked > 0
        ? 'blocked'
        : manual > 0
          ? 'manual'
          : 'passed';
  return { at: iso(), status, checks, passed, failed, manual, blocked };
}

/**
 * Apply a human review to manual acceptance checks (including subgoal items).
 * Used by the API review endpoint so manual criteria can only be closed by an
 * explicit user action. Approval requires a non-empty note; a request without
 * one returns null so the caller rejects it without mutating the run. A
 * rejection marks the targeted checks failed, leaving the run blocked (or
 * awaiting review when other manual checks remain).
 */
export function applyManualReview(run, input = {}) {
  const verification = run?.verification;
  if (!verification || !Array.isArray(verification.checks)) return null;
  const approved = input.approved === true || input.approved === 'true';
  const note =
    typeof input.note === 'string' ? input.note.trim().slice(0, 1000) : '';
  if (approved && !note) return null;
  const requested = Array.isArray(input.criterionIds)
    ? new Set(input.criterionIds.map(String))
    : null;
  const targetIds = new Set(
    verification.checks
      .filter((check) => check.status === 'manual')
      .filter((check) => !requested || requested.has(String(check.id)))
      .map((check) => String(check.id))
  );
  if (targetIds.size === 0) return null;
  const now = iso();
  const checks = verification.checks.map((check) => {
    if (!targetIds.has(String(check.id))) return check;
    if (approved) {
      return {
        ...check,
        status: 'passed',
        actual: `人工确认通过${note ? `：${note}` : ''}`,
        reviewedAt: now,
      };
    }
    return {
      ...check,
      status: 'failed',
      actual: `人工驳回${note ? `：${note}` : ''}`,
      reviewedAt: now,
    };
  });
  const passed = checks.filter((check) => check.status === 'passed').length;
  const failed = checks.filter((check) => check.status === 'failed').length;
  const manual = checks.filter((check) => check.status === 'manual').length;
  const blocked = checks.filter((check) => check.status === 'blocked').length;
  const status =
    failed > 0
      ? 'failed'
      : blocked > 0
        ? 'blocked'
        : manual > 0
          ? 'manual'
          : 'passed';
  return {
    verification: {
      ...verification,
      at: now,
      status,
      checks,
      passed,
      failed,
      manual,
      blocked,
    },
    status,
    review: { approved, note, at: now, by: String(input.by || 'user') },
  };
}
