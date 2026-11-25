import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { assertWritableTarget, writeScopedFile } from './profile-scope.mjs';
import { DEFAULT_PROFILE_ID, PROFILE_ID_RE, TOMBSTONE_FILE } from './profiles.mjs';

export const WORKFLOW_ACCESS_FILE = 'workflow-access.json';
export const WORKFLOW_ACCESS_LIMIT = 32;
const MAX_WORKFLOW_ACCESS_BYTES = 64 * 1024;
const WORKFLOW_ACCESS_SCHEMA_VERSION = 1;
const WORKFLOW_IDENTITY_RE = /^v1:[0-9a-f]{64}$/;

// The built-in profile has no persisted directory identity of its own; it is
// immutable, so a static identity is both sufficient and stable across roots.
const DEFAULT_PROFILE_IDENTITY = `v1:${createHash('sha256')
  .update('cortex-default-profile-identity-v1')
  .digest('hex')}`;

function problem(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

// Unforgeable in-process tag stamped ONLY by trusted server Bot handlers after
// verifying `bot.source.kind === 'external'` from `botStore`. Never accepted
// from JSON bodies, tool arguments, prompts, or environment variables.
export const TRUSTED_EXTERNAL_BOT_SCOPE = Symbol('cortex.trustedExternalBotScope');

export function isTrustedMainAgentProfile(profile) {
  return Boolean(
    profile &&
      typeof profile === 'object' &&
      profile.isDefault === true &&
      profile.id === DEFAULT_PROFILE_ID
  );
}

export function isTrustedExternalBotScope(scope) {
  return Boolean(
    scope &&
      typeof scope === 'object' &&
      scope[TRUSTED_EXTERNAL_BOT_SCOPE] === true
  );
}

export function canScheduleExternalAgents({ profile = null, scope = null } = {}) {
  if (isTrustedExternalBotScope(scope)) return true;
  if (isTrustedMainAgentProfile(profile)) {
    if (scope?.isHandoffChild === true || scope?.isSubagent === true) return false;
    return true;
  }
  return false;
}

export function assertCanScheduleExternalAgents({
  profile = null,
  scope = null,
  action = '调度外部 Agent',
} = {}) {
  if (canScheduleExternalAgents({ profile, scope })) return;
  const id = typeof profile?.id === 'string' && profile.id ? profile.id : 'unknown';
  throw Object.assign(
    new Error(
      `专业 Profile（${id}）不具备${action}的能力（该角色边界独立于职责约束与普通工具权限配置，不自动转发主 Agent 代为外包）。如需跨专业协作，请使用受控内部 Profile 交接（delegate_profile）。`
    ),
    { status: 403, code: 'PROFILE_EXTERNAL_AGENT_FORBIDDEN' }
  );
}

function accessFile(profile) {
  return assertWritableTarget(path.join(profile.stateDir, 'external-agent-access.json'), profile, 'external Agent access');
}

export function externalAgentAccess(profile) {
  // T003-4: Named Profiles never have external Agent delegation access,
  // regardless of any legacy `external-agent-access.json` on disk.
  if (!isTrustedMainAgentProfile(profile)) return [];
  try {
    const target = accessFile(profile);
    if (fs.lstatSync(target).isSymbolicLink()) throw new Error('外部 Agent 授权文件不可读取');
    const value = JSON.parse(fs.readFileSync(target, 'utf8'));
    if (!Array.isArray(value)) throw new Error('外部 Agent 授权格式无效');
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export function setExternalAgentAccess(profile, ids, connections) {
  assertCanScheduleExternalAgents({ profile, action: '配置外部 Agent 授权' });
  if (!Array.isArray(ids) || ids.length > 32 || ids.some((id) => !connections.some((entry) => entry.id === id))) {
    throw Object.assign(new Error('请从已登记的外部 Agent 中选择'), { status: 400 });
  }
  const access = [...new Set(ids)];
  writeScopedFile(accessFile(profile), JSON.stringify(access), profile, { label: 'external Agent access' });
  return access;
}

export function assertExternalAgentAccess(profile, agentId, options = {}) {
  const scope = options && typeof options === 'object' ? options.scope || null : null;
  assertCanScheduleExternalAgents({ profile, scope, action: '调度外部 Agent' });
  if (isTrustedExternalBotScope(scope)) {
    // Independent external Bot keeps its existing owner authorization without
    // granting named Profiles external-agent delegation rights.
    if (isTrustedMainAgentProfile(profile)) {
      if (!externalAgentAccess(profile).includes(agentId)) {
        throw Object.assign(new Error('请在主 Agent 设置中授权使用此外部 Agent'), { status: 403 });
      }
    }
    return;
  }
  if (!externalAgentAccess(profile).includes(agentId)) {
    throw Object.assign(new Error('请在主 Agent 设置中授权使用此外部 Agent'), { status: 403 });
  }
}

// ---------------------------------------------------------------------------
// Inbound staged-workflow Profile grants
//
// `workflow-access.json` lives in the receiver's own Profile state directory
// and contains the ids of local Profiles that may route staged-workflow tasks
// into the receiver. It is a strict record of identifiers plus a durable
// identity digest: never paths, model objects, commands or credentials.
//
// Direction matters: a receiver opts in to a source. A caller can never mint
// access for itself by writing a grant into its own file. Every authorization
// re-resolves both profiles and compares the source's *current* durable
// identity with the identity that was bound when the receiver opted in, so a
// deleted-then-recreated id does not inherit the old grant.
//
// A receiver is always allowed to run work for itself while its own id still
// resolves. Cross-Profile use is denied unless the target granted the caller.
// ---------------------------------------------------------------------------

function workflowAccessFile(profile) {
  if (!profile || typeof profile !== 'object' || typeof profile.stateDir !== 'string' || !profile.stateDir) {
    throw problem('缺少有效的 Profile', 403);
  }
  return assertWritableTarget(
    path.join(profile.stateDir, WORKFLOW_ACCESS_FILE),
    profile,
    'workflow Profile access'
  );
}

function isDefaultProfile(profile) {
  return Boolean(
    profile &&
      typeof profile === 'object' &&
      (profile.isDefault === true || profile.id === DEFAULT_PROFILE_ID)
  );
}

/**
 * Durable identity for a resolved ProfileContext.
 *
 * Named profiles hash the validated home directory's (dev, ino, birthtimeNs)
 * from a bigint lstat. `birthtimeNs` is not available on every filesystem, so
 * dev+ino is the documented fallback. The default profile is built in and gets
 * a static identity. No profile files (and certainly no secrets) are read.
 */
function profileIdentity(profile) {
  if (!profile || typeof profile !== 'object' || typeof profile.id !== 'string' || !profile.id) {
    throw problem('Profile 身份无效', 403);
  }
  if (isDefaultProfile(profile)) return DEFAULT_PROFILE_IDENTITY;
  if (typeof profile.home !== 'string' || !path.isAbsolute(profile.home)) {
    throw problem('Profile 身份无效', 403);
  }
  let stat;
  try {
    stat = fs.lstatSync(profile.home, { bigint: true });
  } catch {
    throw problem('Profile 不存在或已删除', 403);
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw problem('Profile 身份无效', 403);
  }
  const birthtimeNs = stat.birthtimeNs;
  const material =
    typeof birthtimeNs === 'bigint' && birthtimeNs > 0n
      ? `${stat.dev}:${stat.ino}:${birthtimeNs}`
      : `${stat.dev}:${stat.ino}`;
  return `v1:${createHash('sha256').update(material).digest('hex')}`;
}

/**
 * Re-check that a resolver result is still a live, non-tombstoned profile home.
 * The registry resolver already performs these checks; repeating them keeps a
 * caller-supplied resolver from blessing a tombstoned or symlinked home.
 */
function assertLiveProfile(profile, label = 'Profile ') {
  if (!profile || typeof profile !== 'object' || typeof profile.id !== 'string' || !profile.id) {
    throw problem(`${label}身份无效`, 403);
  }
  if (isDefaultProfile(profile)) return profile;
  if (typeof profile.home !== 'string' || !path.isAbsolute(profile.home)) {
    throw problem(`${label}身份无效`, 403);
  }
  let stat;
  try {
    stat = fs.lstatSync(profile.home, { bigint: true });
  } catch {
    throw problem(`${label}不存在或已删除`, 403);
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw problem(`${label}不存在或已删除`, 403);
  }
  try {
    fs.lstatSync(path.join(profile.home, TOMBSTONE_FILE));
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return profile;
    throw problem(`${label}不存在或已删除`, 403);
  }
  throw problem(`${label}已删除`, 403);
}

function malformedWorkflowAccess() {
  return problem('阶段协作授权文件格式无效', 409);
}

/**
 * Strict `{ schemaVersion: 1, grants: [{ id, identity }] }` parser. Legacy
 * plain arrays, id-only strings, unknown versions and malformed/duplicate
 * records are rejected fail-closed: they never grant authority.
 */
function parseWorkflowGrantRecords(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw malformedWorkflowAccess();
  }
  if (value.schemaVersion !== WORKFLOW_ACCESS_SCHEMA_VERSION || !Array.isArray(value.grants)) {
    throw malformedWorkflowAccess();
  }
  if (value.grants.length > WORKFLOW_ACCESS_LIMIT) {
    throw malformedWorkflowAccess();
  }
  const records = [];
  const seen = new Set();
  for (const entry of value.grants) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw malformedWorkflowAccess();
    }
    const keys = Object.keys(entry);
    if (keys.length !== 2 || !keys.includes('id') || !keys.includes('identity')) {
      throw malformedWorkflowAccess();
    }
    const { id, identity } = entry;
    if (
      typeof id !== 'string' ||
      !PROFILE_ID_RE.test(id) ||
      typeof identity !== 'string' ||
      !WORKFLOW_IDENTITY_RE.test(identity)
    ) {
      throw malformedWorkflowAccess();
    }
    // A duplicated id is ambiguous (and a conflicting identity could smuggle
    // authority); the whole document is refused rather than guessing.
    if (seen.has(id)) throw malformedWorkflowAccess();
    seen.add(id);
    records.push({ id, identity });
  }
  return records;
}

/** Strictly read the persisted grants for a receiver. Missing file => []. */
function readWorkflowGrants(profile) {
  let target;
  try {
    target = workflowAccessFile(profile);
  } catch (error) {
    if (error && error.status) throw error;
    throw problem('阶段协作授权文件不可读取', 403);
  }
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw problem('阶段协作授权文件不可读取', 403);
  }
  if (stat.isSymbolicLink()) throw problem('阶段协作授权文件不可读取', 409);
  if (!stat.isFile() || stat.size > MAX_WORKFLOW_ACCESS_BYTES) {
    throw malformedWorkflowAccess();
  }
  let text;
  try {
    text = fs.readFileSync(target, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw problem('阶段协作授权文件不可读取', 403);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw malformedWorkflowAccess();
  }
  return parseWorkflowGrantRecords(parsed);
}

/** True only when the receiver's persisted grant binds exactly this identity. */
function grantMatches(records, sourceId, sourceIdentity) {
  let match = null;
  for (const record of records) {
    if (record.id !== sourceId) continue;
    // Duplicates are rejected while parsing; stay fail-closed if that changes.
    if (match) return false;
    match = record;
  }
  return Boolean(match) && match.identity === sourceIdentity;
}

/**
 * Stored grants for a receiver (id-only view). Missing files mean "no inbound
 * grants"; malformed files are rejected with a 409-style problem error.
 */
export function workflowInboundAccess(profile) {
  return readWorkflowGrants(profile).map((record) => record.id);
}

/**
 * Replace a receiver's inbound grants. The caller supplies a strict resolver
 * (profileRegistry.resolve) so invalid, unknown, deleted and tombstoned ids are
 * refused instead of being persisted. Every id is re-bound to the source's
 * current durable identity, which makes an explicit re-grant after a same-id
 * recreation take effect (and keeps the old grant dead).
 */
export function setWorkflowInboundAccess(profile, ids, resolveProfile) {
  if (!Array.isArray(ids)) throw problem('请选择要授权的 Profile');
  if (ids.length > WORKFLOW_ACCESS_LIMIT) {
    throw problem(`最多授权 ${WORKFLOW_ACCESS_LIMIT} 个 Profile`);
  }
  if (typeof resolveProfile !== 'function') throw problem('无法校验 Profile', 500);

  // Never write grants for a receiver that no longer resolves: doing so could
  // resurrect a deleted profile's state directory.
  let receiver = profile;
  if (profile && typeof profile === 'object' && typeof profile.id === 'string' && profile.id) {
    let current;
    try {
      current = resolveProfile(profile.id);
    } catch {
      throw problem('当前 Profile 不存在或已删除，无法授权', 403);
    }
    if (!current || typeof current !== 'object' || current.id !== profile.id) {
      throw problem('当前 Profile 解析结果无效', 403);
    }
    assertLiveProfile(current, '当前 Profile ');
    receiver = current;
  }

  const unique = [];
  const grants = [];
  for (const id of ids) {
    if (typeof id !== 'string' || !PROFILE_ID_RE.test(id)) {
      throw problem('请选择有效的本地 Profile 标识');
    }
    if (unique.includes(id)) continue;
    let resolved;
    try {
      resolved = resolveProfile(id);
    } catch {
      throw problem(`Profile ${JSON.stringify(id)} 不存在或已删除，无法授权`);
    }
    if (!resolved || typeof resolved !== 'object' || resolved.id !== id) {
      throw problem(`Profile ${JSON.stringify(id)} 不存在或已删除，无法授权`);
    }
    assertLiveProfile(resolved, `Profile ${JSON.stringify(id)} `);
    let identity;
    try {
      identity = profileIdentity(resolved);
    } catch {
      throw problem(`Profile ${JSON.stringify(id)} 身份无法校验，无法授权`);
    }
    unique.push(id);
    grants.push({ id, identity });
  }
  const text = `${JSON.stringify({ schemaVersion: WORKFLOW_ACCESS_SCHEMA_VERSION, grants }, null, 2)}\n`;
  writeScopedFile(
    workflowAccessFile(receiver),
    text,
    receiver,
    { label: 'workflow Profile access' }
  );
  return unique;
}

/**
 * Workbench/Core view of the grant. All reads and writes are scoped to the
 * receiver Profile; `choices` only advertises receivers that opted in to the
 * caller's current identity, and `authorize` re-resolves both identities on
 * every call.
 */
export function createWorkflowProfileAccess({ resolveProfile, listProfiles } = {}) {
  if (typeof resolveProfile !== 'function') {
    throw new TypeError('createWorkflowProfileAccess requires a resolveProfile function.');
  }

  function resolve(id) {
    const profile = resolveProfile(id);
    if (!profile || typeof profile.id !== 'string' || profile.id !== id) {
      throw problem('Profile 解析结果无效', 403);
    }
    return profile;
  }

  function ownerOf(profile) {
    if (!profile || typeof profile !== 'object' ||
        typeof profile.id !== 'string' || !profile.id) {
      throw problem('阶段协作缺少有效的 Profile', 403);
    }
    return profile;
  }

  /**
   * Resolve the receiver live and return its current context. A deleted or
   * tombstoned receiver is refused instead of being read through a stale path.
   */
  function currentReceiver(profile) {
    const requested = ownerOf(profile);
    try {
      return resolve(requested.id);
    } catch {
      throw problem('当前 Profile 不存在或已删除，无法读取阶段协作授权', 403);
    }
  }

  /** Settings view: live ids whose persisted grant still matches current identity. */
  function inboundProfileIds(profile) {
    const receiver = currentReceiver(profile);
    const live = [];
    for (const grant of readWorkflowGrants(receiver)) {
      let source;
      try {
        source = resolve(grant.id);
      } catch {
        continue; // unknown, deleted or tombstoned source: hidden
      }
      let identity;
      try {
        identity = profileIdentity(source);
      } catch {
        continue; // identity no longer verifiable: treat as stale
      }
      if (identity !== grant.identity) continue;
      live.push(grant.id);
    }
    return live;
  }

  /** Explicit opt-in save/revoke; invalid, stale and tombstoned ids are refused. */
  function setInboundProfileIds(profile, ids) {
    const receiver = currentReceiver(profile);
    return setWorkflowInboundAccess(receiver, ids, resolve);
  }

  /**
   * "Did `receiver` opt in to `sourceId`?" The source is resolved fresh by id
   * and its current durable identity must match the stored grant. Self access
   * is allowed only while the id still resolves. Any read/parse failure denies.
   */
  function allows(receiver, sourceId) {
    try {
      if (!receiver || typeof receiver !== 'object') return false;
      const receiverId = receiver.id;
      if (typeof receiverId !== 'string' || !PROFILE_ID_RE.test(receiverId)) return false;
      if (typeof sourceId !== 'string' || !PROFILE_ID_RE.test(sourceId)) return false;
      const source = resolve(sourceId);
      if (!source || source.id !== sourceId) return false;
      if (sourceId === receiverId) return true;
      const current = resolve(receiverId);
      const sourceIdentity = profileIdentity(source);
      return grantMatches(readWorkflowGrants(current), sourceId, sourceIdentity);
    } catch {
      return false; // unreadable/malformed grant or missing profile fails closed
    }
  }

  /**
   * Resolve the trusted target Profile for a task. The source is always
   * re-resolved from owner.id (never trusted from the object). Same-Profile work
   * is allowed while that id resolves. Cross-Profile calls require the TARGET's
   * persisted inbound grant to bind the SOURCE's current identity.
   */
  function authorize(owner, targetId) {
    let requested;
    try {
      requested = ownerOf(owner);
    } catch {
      throw problem('阶段协作缺少有效的 Profile，未授权访问', 403);
    }
    let source;
    try {
      source = resolve(requested.id);
    } catch {
      throw problem('当前 Profile 不存在或已删除，未授权参与阶段协作', 403);
    }
    const id = targetId === undefined || targetId === null || targetId === ''
      ? source.id
      : targetId;
    if (typeof id !== 'string' || !PROFILE_ID_RE.test(id)) {
      throw problem('阶段协作目标 Profile 无效，未授权访问', 403);
    }
    if (id === source.id) return source;
    let target;
    try {
      target = resolve(id);
    } catch {
      // Invalid, deleted and tombstoned identities are denied; never fall back.
      throw problem('阶段协作目标 Profile 不存在或已删除，未授权访问', 403);
    }
    let granted = false;
    try {
      const sourceIdentity = profileIdentity(source);
      granted = grantMatches(readWorkflowGrants(target), source.id, sourceIdentity);
    } catch {
      granted = false; // malformed/unreadable grant fails closed
    }
    if (!granted) {
      throw problem('此 Profile 未授权参与阶段协作', 403);
    }
    return target;
  }

  /**
   * Allowed choices for a caller: itself plus receivers whose persisted inbound
   * grant still binds the caller's current identity. Tombstoned, deleted or
   * recreated (stale-identity) callers are never advertised and never fall back.
   */
  function choices(owner) {
    let requested;
    try {
      requested = ownerOf(owner);
    } catch {
      throw problem('阶段协作缺少有效的 Profile，未授权参与阶段协作', 403);
    }
    let caller;
    try {
      caller = resolve(requested.id);
    } catch {
      throw problem('当前 Profile 不存在或已删除，未授权参与阶段协作', 403);
    }
    let callerIdentity;
    try {
      callerIdentity = profileIdentity(caller);
    } catch {
      throw problem('当前 Profile 身份无法校验，未授权参与阶段协作', 403);
    }

    const entries = [];
    const seen = new Set();
    const push = (context) => {
      if (!context || typeof context.id !== 'string' || seen.has(context.id)) return;
      seen.add(context.id);
      entries.push({ id: context.id, isDefault: Boolean(context.isDefault) });
    };
    push(caller);

    let listed = [];
    try {
      listed = typeof listProfiles === 'function' ? listProfiles() : [];
    } catch {
      listed = [];
    }
    for (const info of listed) {
      if (!info || typeof info.id !== 'string' || !PROFILE_ID_RE.test(info.id)) continue;
      if (seen.has(info.id) || info.id === caller.id) continue;
      let receiver;
      try {
        receiver = resolve(info.id);
      } catch {
        continue; // old/tombstoned receiver: never advertise
      }
      let granted = false;
      try {
        granted = grantMatches(readWorkflowGrants(receiver), caller.id, callerIdentity);
      } catch {
        granted = false; // malformed/unreadable grant fails closed
      }
      if (!granted) continue;
      push(receiver);
    }
    return entries;
  }

  return { inboundProfileIds, setInboundProfileIds, allows, authorize, choices };
}
