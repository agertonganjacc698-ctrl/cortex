import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { readWorkbenchGit } from './workbench-context.mjs';
import { createImageService } from './image-service.mjs';
import { assertExternalAgentAccess, externalAgentAccess, setExternalAgentAccess } from './profile-capabilities.mjs';
import { scanRoomTextForSecrets } from './bot-rooms.mjs';
import { resolveDeliverableFile } from './turn-file-evidence.mjs';
import { createStagedWorkflowService } from './staged-workflow.mjs';

export const capabilityExtension = 'cortex-workbench-capabilities.js';
const route = '/api/workbench/capabilities';
const imageErrors = {
  IMAGE_NOT_CONFIGURED: '请在 Profile 管理中选择默认生图模型。',
  IMAGE_KEY_MISSING: '请在 Profile 管理中配置生图 API Key。',
  IMAGE_REFERENCE_NOT_FOUND: '当前对话找不到所选参考图。',
  IMAGE_PROVIDER_TIMEOUT: '生图服务响应超时，请重试。',
  IMAGE_PROVIDER_UNAVAILABLE: '暂时无法连接生图服务。',
  IMAGE_REQUEST_ABORTED: '已停止生图。',
  IMAGE_OUTPUT_TOO_LARGE: '生成的图片超过当前大小限制。',
};

// Staged collaboration is bounded before any model work starts. The ledger
// repeats semantic validation (unique writers, version gaps, dependency
// order); these coarse limits keep the leased endpoint from receiving an
// oversized or permission-shaped payload in the first place.
const workflowLimits = Object.freeze({
  stages: 6,
  tasks: 12,
  seeds: 16,
  bytes: 128 * 1024,
  idLength: 128,
  titleLength: 200,
  instructionLength: 4000,
});
const workflowPlanKeys = new Set(['workflowId', 'title', 'seeds', 'stages', 'limits']);
// Profile ids are opaque local identifiers, never paths, objects or commands.
// This mirrors PROFILE_ID_RE from profiles.mjs; the registry re-validates and
// resolves every id before any model work starts.
const profileIdPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function fail(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function workflowProfileId(value, label) {
  if (typeof value !== 'string' || !profileIdPattern.test(value)) {
    throw fail(`${label} 必须是本地 Profile 标识`, 403);
  }
  return value;
}

/**
 * The model tool schema cannot express the workflow limits, so the leased
 * endpoint rebuilds the plan from explicit fields (a model-supplied `profile`,
 * `sessionId` or `cwd` can never reach the ledger scope) and enforces the
 * bounded shape before the service persists anything or starts model work.
 */
function workflowPlan(body) {
  if (!isPlainObject(body)) throw fail('无效的阶段协作计划');
  const unknown = Object.keys(body).filter((key) => key !== 'tool' && !workflowPlanKeys.has(key));
  if (unknown.length) throw fail('阶段协作计划包含未授权字段', 403);
  const { workflowId, title, seeds, stages } = body;
  if (typeof workflowId !== 'string' || !workflowId.trim() || workflowId.length > workflowLimits.idLength) {
    throw fail('阶段协作计划缺少有效的 workflowId');
  }
  if (typeof title !== 'string' || !title.trim() || title.length > workflowLimits.titleLength) {
    throw fail('阶段协作计划缺少有效的标题');
  }
  if (!Array.isArray(seeds) || seeds.length > workflowLimits.seeds) {
    throw fail(`阶段协作最多包含 ${workflowLimits.seeds} 个种子`);
  }
  if (!Array.isArray(stages) || stages.length < 1 || stages.length > workflowLimits.stages) {
    throw fail(`阶段协作需包含 1 到 ${workflowLimits.stages} 个阶段`);
  }
  let taskCount = 0;
  for (const stage of stages) {
    if (!isPlainObject(stage) || !Array.isArray(stage.tasks) || stage.tasks.length < 1) {
      throw fail('每个阶段必须包含任务');
    }
    taskCount += stage.tasks.length;
    for (const task of stage.tasks) {
      if (!isPlainObject(task)) throw fail('任务定义无效');
      if (typeof task.instruction === 'string' && task.instruction.length > workflowLimits.instructionLength) {
        throw fail(`任务说明超过 ${workflowLimits.instructionLength} 字符`);
      }
      // Optional per-task Profile choices are identifiers only. Existence and
      // receiver-side authorization are rechecked by the ledger on every run.
      if (task.workerProfileId !== undefined) {
        workflowProfileId(task.workerProfileId, 'workerProfileId');
      }
      if (task.reviewerProfileId !== undefined) {
        workflowProfileId(task.reviewerProfileId, 'reviewerProfileId');
      }
    }
  }
  if (taskCount > workflowLimits.tasks) {
    throw fail(`阶段协作最多包含 ${workflowLimits.tasks} 个任务`);
  }
  const plan = { workflowId, title, seeds, stages };
  // Optional bounded limits are validated by the ledger against its maximums;
  // the server still applies its own outer bounds above and below.
  if (body.limits !== undefined) {
    if (!isPlainObject(body.limits)) throw fail('阶段协作计划 limits 无效');
    plan.limits = body.limits;
  }
  let bytes;
  try {
    bytes = Buffer.byteLength(JSON.stringify(plan), 'utf8');
  } catch {
    throw fail('阶段协作计划无法序列化');
  }
  if (bytes > workflowLimits.bytes) {
    throw fail(`阶段协作计划超过 ${workflowLimits.bytes} 字节`, 413);
  }
  return plan;
}

/** Only trusted lease fields reach the ledger; nothing model-supplied. */
function workflowScopeFor(scope) {
  if (scope.workflowEnabled !== true) throw fail('当前对话未启用阶段协作', 403);
  if (scope.kind) throw fail('此群任务没有授权使用该工具', 403);
  if (scope.planning) throw fail('计划模式下只制定计划，请先退出计划模式', 403);
  if (scope.directChat === true) throw fail('直接对话没有授权使用该工具', 403);
  const profile = scope.profile;
  const runId = scope.runId ?? scope.currentRunId ?? scope.capabilityRunId;
  if (!isPlainObject(profile) || typeof profile.id !== 'string' || !profile.id) {
    throw fail('工作区工具所属会话已结束', 403);
  }
  if (typeof scope.sessionId !== 'string' || !scope.sessionId) {
    throw fail('工作区工具所属会话已结束', 403);
  }
  if (typeof runId !== 'string' || !runId) throw fail('阶段协作缺少当前运行标识', 403);
  if (!scope.signal || typeof scope.signal.aborted !== 'boolean') {
    throw fail('阶段协作缺少当前运行信号', 403);
  }
  if (typeof scope.cwd !== 'string' || !scope.cwd) throw fail('任务目录已变化，请重新选择', 409);
  let real;
  try {
    real = fs.realpathSync(scope.cwd);
  } catch {
    throw fail('任务目录已变化，请重新选择', 409);
  }
  if (real !== scope.cwd) throw fail('任务目录已变化，请重新选择', 409);
  return {
    profile,
    profileId: profile.id,
    sessionId: scope.sessionId,
    cwd: scope.cwd,
    runId,
    workflowModel: scope.workflowModel ?? null,
  };
}

/** Read-only listing scope: metadata only, never the leased tool scope. */
function workflowListScope(scope) {
  const profile = scope.profile;
  if (!isPlainObject(profile) || typeof profile.id !== 'string' || !profile.id) {
    throw fail('工作区请求缺少有效的 Profile', 403);
  }
  if (typeof scope.sessionId !== 'string' || !scope.sessionId) {
    throw fail('工作区请求缺少有效的会话', 403);
  }
  if (typeof scope.cwd !== 'string' || !scope.cwd) throw fail('工作区请求缺少有效的目录');
  return { profile, profileId: profile.id, sessionId: scope.sessionId, cwd: scope.cwd };
}

function respond(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function imageResponse(res, image) {
  if (!image) throw fail('当前会话找不到这张图片', 404);
  res.writeHead(200, {
    'Content-Type': image.meta.mimeType, 'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
  });
  res.end(image.bytes);
}

async function gitSnapshot(cwd) {
  const { modifiedFiles, gitAvailable, gitError } = await readWorkbenchGit(cwd);
  if (!gitAvailable || gitError) return null;
  return new Map(modifiedFiles.map((file) => {
    try {
      const stat = fs.lstatSync(path.join(cwd, file));
      return [file, `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`];
    } catch {
      return [file, 'deleted'];
    }
  }));
}

function comparisonDetails(before, after) {
  if (!before || !after) return [];
  return [...new Set([...before.keys(), ...after.keys()])]
    .filter((file) => before.get(file) !== after.get(file)).slice(0, 40)
    .map((file) => {
      const afterValue = after.get(file);
      if (afterValue === 'deleted') return { path: file, kind: 'deleted' };
      // A path present in both snapshots was already modified and is still
      // present, so 'modified' is trustworthy. A newly present path could be a
      // clean tracked file that was edited, so its kind is unknown and omitted.
      return before.has(file) ? { path: file, kind: 'modified' } : { path: file, kind: null };
    });
}

export function createWorkbenchCapabilities({
  externalAgents, resolveProfile, resolveContext, readBody, workspace, detectConnections, beforeRemoveConnection,
  runWorkflowNode, delegateProfile, authorizeExternalDelegate, authorizeProfile, workflowAccess, authorizeScopeAction,
}) {
  const images = createImageService();
  const scopes = new Map();
  const activeProjects = new Set();
  const activeImages = new Set();
  // Only Core turns that inject the stateless worker/reviewer runtime get the
  // ledger service. Every existing capability keeps working without it. The
  // secret scanner returns match entries, while the ledger contract wants a
  // boolean, so adapt it here without changing the scanner itself. Core also
  // injects the Profile authorizer; without it the service defaults to
  // same-owner work only (cross-Profile is denied).
  const workflows = typeof runWorkflowNode === 'function'
    ? createStagedWorkflowService({
      runNode: runWorkflowNode,
      containsSecret: (text) => scanRoomTextForSecrets(text).length > 0,
      ...(typeof authorizeProfile === 'function' ? { authorizeProfile } : {}),
    })
    : null;

  async function generate(scope, params, signal) {
    const key = JSON.stringify([scope.profile.id, scope.sessionId]);
    if (activeImages.has(key)) throw fail('当前会话已有生成中的图片', 409);
    activeImages.add(key);
    try {
      return await images.generate(scope, params, { signal });
    } finally {
      activeImages.delete(key);
    }
  }

  function issue(readScope) {
    const token = randomBytes(32).toString('hex');
    scopes.set(token, readScope);
    return { token, revoke: () => scopes.delete(token) };
  }

  function resolveScope(token) {
    if (typeof token !== 'string' || !token) return null;
    const reader = scopes.get(token);
    if (typeof reader !== 'function') return null;
    return reader() || null;
  }

  /**
   * The leased model call for staged collaboration. Requires the current main
   * workbench turn (never a kind/direct/planning turn), an unchanged canonical
   * cwd, a live turn signal and the current run id. The ledger owns semantic
   * plan validation, duplicate detection and every worker/reviewer call.
   */
  async function runStagedWorkflow(scope, body, signal) {
    if (!workflows) throw fail('当前运行不支持阶段协作', 409);
    const workflowScope = workflowScopeFor(scope);
    const plan = workflowPlan(body);
    if (signal.aborted) throw fail('阶段协作已停止', 409);
    const result = await workflows.run(workflowScope, plan, signal);
    if (!result || typeof result !== 'object' || !isPlainObject(result.workflow) || !Array.isArray(result.artifacts)) {
      throw fail('阶段协作未返回有效结果', 502);
    }
    return result;
  }

  /**
   * Read-only allowed choices for the leased list_workflow_profiles tool.
   * Requires the same current main scope as run_staged_workflow (never a
   * planning, direct, side or bot-room task turn). The model can only observe
   * choices; granting access is a separate user-only settings action.
   */
  function listWorkflowProfiles(scope) {
    const workflowScope = workflowScopeFor(scope);
    const raw = typeof workflowAccess?.choices === 'function'
      ? workflowAccess.choices(scope.profile)
      : [{ id: workflowScope.profileId, isDefault: Boolean(scope.profile.isDefault) }];
    const seen = new Set();
    const profiles = [];
    for (const entry of Array.isArray(raw) ? raw : []) {
      if (!entry || typeof entry.id !== 'string' || !profileIdPattern.test(entry.id)) continue;
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      profiles.push({ id: entry.id, isDefault: entry.isDefault === true });
    }
    if (!profiles.length) {
      profiles.push({ id: workflowScope.profileId, isDefault: Boolean(scope.profile.isDefault) });
    }
    return { profiles };
  }

  /** Read-only metadata for the Project Activity UI; no artifact payloads. */
  async function listWorkflows(req, url, body) {
    const scope = resolveContext(req, url, body);
    const workflowScope = workflowListScope(scope);
    if (!workflows) return { workflows: [] };
    const listed = await workflows.list(workflowScope);
    const entries = Array.isArray(listed) ? listed : listed?.workflows;
    return { workflows: Array.isArray(entries) ? entries : [] };
  }

  function available(profile) {
    const allowed = externalAgentAccess(profile);
    return externalAgents.connections().filter(({ id }) => allowed.includes(id))
      .map(({ id, name, transport }) => ({ id, name, transport }));
  }

  /**
   * Internal observation action used by the Cortex capability extension. It is
   * intentionally NOT registered as an engine tool. The turn-scoped capability
   * token authenticates it, exactly like the model-callable tools.
   */
  function observeFileEvidence(scope, body) {
    const evidence = scope.fileEvidence;
    if (!evidence) return { ok: false, skipped: true };
    const toolCallId = typeof body.toolCallId === 'string' ? body.toolCallId : '';
    if (!toolCallId) return { ok: false, skipped: true };
    if (body.action === 'before') {
      const result = evidence.beginObservation({
        toolCallId,
        paths: Array.isArray(body.paths) ? body.paths : [],
        toolName: body.toolName,
      });
      return { ok: result.observed > 0, observed: result.observed };
    }
    if (body.action === 'after') {
      const result = evidence.completeObservation({ toolCallId, isError: body.isError === true });
      return { ok: true, recorded: result.recorded };
    }
    if (body.action === 'abort') {
      evidence.abortObservation({ toolCallId });
      return { ok: true };
    }
    throw fail('未知的文件证据操作');
  }

  /**
   * Minimal deliverable publishing for files created by shell commands. The
   * file must already exist as a regular non-symlink file below the bound,
   * canonical cwd. Only metadata is returned/sent; contents are never read.
   */
  function publishArtifact(scope, body) {
    if (!scope.sessionId || !scope.profile?.id) throw fail('工作区工具所属会话已结束', 403);
    if (typeof scope.onDeliverable !== 'function') {
      throw fail('当前会话不支持发布交付物', 409);
    }
    const remaining = scope.limits?.artifact;
    if (typeof remaining === 'number' && remaining <= 0) {
      throw fail('当前任务已达到工具调用上限', 409);
    }
    let resolved;
    try {
      resolved = resolveDeliverableFile(scope.cwd, body.path);
    } catch (error) {
      if (['OUTSIDE_ROOT', 'SYMLINK_PATH', 'DENIED_PATH'].includes(error?.code)) {
        throw fail(error.message, 403);
      }
      if (error?.code === 'NOT_FOUND') throw fail('交付物文件不存在，请先创建文件', 404);
      if (error?.code === 'UNSUPPORTED_DELIVERABLE') throw fail(error.message, 415);
      throw fail(error?.message || '无法发布交付物', 400);
    }
    if (typeof remaining === 'number') scope.limits.artifact = remaining - 1;
    scope.publishedArtifacts ??= new Set();
    if (scope.publishedArtifacts.has(resolved.artifact.path)) {
      return { artifact: resolved.artifact, duplicate: true };
    }
    scope.publishedArtifacts.add(resolved.artifact.path);
    scope.onDeliverable(resolved.artifact);
    return { artifact: resolved.artifact };
  }

  async function runProfileDelegation(scope, body, signal) {
    if (typeof delegateProfile !== 'function') {
      throw fail('当前运行不支持跨 Profile 委派', 409);
    }
    if (scope.kind) throw fail('此群任务没有授权使用跨 Profile 委派', 403);
    if (scope.planning) throw fail('计划模式下只制定计划，请先退出计划模式', 403);
    if (scope.directChat === true) throw fail('直接对话没有授权使用跨 Profile 委派', 403);
    if (!scope.sessionId || !scope.profile?.id) throw fail('工作区工具所属会话已结束', 403);
    if (typeof scope.cwd !== 'string' || !scope.cwd) throw fail('任务目录已变化，请重新选择', 409);
    let real;
    try {
      real = fs.realpathSync(scope.cwd);
    } catch {
      throw fail('任务目录已变化，请重新选择', 409);
    }
    if (real !== scope.cwd) throw fail('任务目录已变化，请重新选择', 409);
    if (scope.limits?.handoff === 0) throw fail('当前任务已达到跨 Profile 委派调用上限', 409);

    const toProfileId = typeof body.toProfileId === 'string' ? body.toProfileId.trim() : '';
    if (!toProfileId) throw fail('缺少明确的目标 Profile ID，拒绝自行猜测目标', 400);
    if (!profileIdPattern.test(toProfileId)) throw fail('目标 Profile ID 格式无效', 400);

    const title = typeof body.title === 'string' ? body.title.trim() : '';
    const briefing = typeof body.briefing === 'string' ? body.briefing.trim() : '';
    if (!title || !briefing) throw fail('交接标题与任务说明不能为空', 400);

    for (const field of [briefing, body.background, body.deliveryRequirements]) {
      if (typeof field === 'string' && scanRoomTextForSecrets(field).length) {
        throw fail('交接说明含有凭据，请先移除', 400);
      }
    }
    if (typeof scope.limits?.handoff === 'number' && scope.limits.handoff > 0) {
      scope.limits.handoff -= 1;
    }
    return await delegateProfile(
      scope,
      {
        toProfileId,
        title,
        briefing,
        background: typeof body.background === 'string' ? body.background : '',
        deliveryRequirements: typeof body.deliveryRequirements === 'string' ? body.deliveryRequirements : '',
        artifacts: Array.isArray(body.artifacts) ? body.artifacts : [],
        criteria: Array.isArray(body.criteria) ? body.criteria : [],
        constraints: isPlainObject(body.constraints) ? body.constraints : null,
        requireReview: body.requireReview !== false,
        idempotencyKey: typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim() : '',
      },
      signal
    );
  }

  async function execute(scope, body, signal) {
    const { profile, cwd } = scope;
    if (scope.planning) throw fail('计划模式下只制定计划，请先退出计划模式', 403);
    if (typeof authorizeScopeAction === 'function') authorizeScopeAction(scope, body);
    if (body.tool === 'list_workflow_profiles') return listWorkflowProfiles(scope);
    if (body.tool === 'run_staged_workflow') return runStagedWorkflow(scope, body, signal);
    if (body.tool === 'delegate_profile') return runProfileDelegation(scope, body, signal);
    if (body.tool === 'file_evidence') return observeFileEvidence(scope, body);
    if (body.tool === 'publish_artifact') return publishArtifact(scope, body);
    if (body.tool === 'list_external_agents' && (!scope.kind || scope.kind === 'delegate')) {
      if (typeof authorizeExternalDelegate === 'function') {
        await authorizeExternalDelegate(scope, { tool: 'list_external_agents', prompt: '' }, signal);
      }
      return { agents: available(profile) };
    }
    if (scope.kind && scope.kind !== body.tool) throw fail('此群任务没有授权使用该工具', 403);
    if (body.tool === 'delegate') {
      const agentId = scope.agentId || body.agentId;
      if (scope.agentId && body.agentId && scope.agentId !== body.agentId) {
        throw fail('此群任务已指定外部 Agent', 403);
      }
      return delegate(scope, { agentId, prompt: body.prompt }, signal);
    }
    if (scope.limits[body.tool] === 0) throw fail('当前任务已达到工具调用上限', 409);
    if (typeof body.prompt === 'string' && scanRoomTextForSecrets(body.prompt).length) {
      throw fail('任务说明含有凭据，请先移除');
    }
    if (body.tool === 'image') {
      if (scope.limits.image > 0) scope.limits.image -= 1;
      const params = { prompt: body.prompt, aspectRatio: body.aspectRatio, referenceImageId: body.referenceImageId };
      if (body.useAttachedImage === true) {
        if (!scope.referenceAttachment) throw fail('当前消息没有可用的参考图');
        params.referenceImage = scope.referenceAttachment;
      } else if (body.useLatest === true && !params.referenceImageId) {
        const latest = images.list(scope)[0];
        if (!latest) throw fail('当前对话还没有可引用的图片');
        params.referenceImageId = latest.id;
      }
      const image = await generate(scope, params, signal);
      scope.onImage?.(image);
      return { image };
    }
    throw fail('未知的工作区工具');
  }

  async function delegate(scope, { agentId, prompt }, signal) {
    const { profile, cwd } = scope;
    assertExternalAgentAccess(profile, agentId, { scope });
    if (scope.limits?.delegate === 0) throw fail('当前任务已达到工具调用上限', 409);
    if (typeof prompt === 'string' && scanRoomTextForSecrets(prompt).length) {
      throw fail('任务说明含有凭据，请先移除');
    }
    if (typeof authorizeExternalDelegate === 'function') {
      await authorizeExternalDelegate(scope, { tool: 'delegate_agent', agentId, prompt }, signal);
    }
    if (activeProjects.has(cwd)) throw fail('当前目录已有外部 Agent 在执行', 409);
    activeProjects.add(cwd);
    if (scope.limits.delegate > 0) scope.limits.delegate -= 1;
    let runId;
    try {
      const before = await gitSnapshot(cwd);
      // Re-check authorization after the asynchronous snapshot.
      signal.throwIfAborted();
      if (fs.realpathSync(cwd) !== cwd) throw fail('任务目录已变化，请重新选择', 409);
      assertExternalAgentAccess(profile, agentId, { scope });
      const first = externalAgents.start(scope, { agentId, prompt });
      runId = first.id;
      const run = await externalAgents.result(scope, first.id, {
        signal,
        onUpdate: (state) => scope.onProgress?.(state.output),
      });
      const details = comparisonDetails(before, await gitSnapshot(cwd));
      const changedFiles = details.map((entry) => entry.path);
      const changedFileKinds = details
        .filter((entry) => entry.kind)
        .map(({ path: file, kind }) => ({ path: file, kind }));
      if (run.status !== 'completed') {
        throw fail(run.error || (run.status === 'cancelled' ? '外派任务已停止' : '外部 Agent 未完成任务'), 409);
      }
      const output = String(run.output || '').slice(-12000);
      const result = {
        runId: run.id, agentName: run.agentName,
        output: scanRoomTextForSecrets(output).length ? '结果包含凭据，已隐藏。' : output, changedFiles,
        ...(changedFileKinds.length ? { changedFileKinds } : {}),
      };
      scope.onDelegation?.(result);
      return result;
    } catch (error) {
      if (runId && signal.aborted) {
        // Keep the project claimed while ACP acknowledges its stop request.
        await externalAgents.result(scope, runId, { timeoutMs: 4000 }).catch(() => {});
      }
      throw error;
    } finally {
      activeProjects.delete(cwd);
    }
  }

  async function handle(req, res, url) {
    if (!(url.pathname === route || url.pathname.startsWith(route + '/'))) return false;
    const action = url.pathname.slice(route.length);
    const method = req.method;
    const token = req.headers['x-cortex-workbench'];
    let controller;
    try {
      if (token !== '1' && !(action === '/tool' && method === 'POST' && scopes.has(token))) {
        throw fail('工作区请求缺少应用授权', 403);
      }
      const body = method === 'POST' || method === 'PATCH' ? await readBody(req) : {};
      if (body.__invalidJson) throw fail('无效的请求');
      if (action === '/tool' && method === 'POST') {
        const scope = scopes.get(token)?.();
        if (!scope) throw fail('工作区工具所属会话已结束', 403);
        controller = new AbortController();
        res.once('close', () => controller.abort());
        const signal = scope.signal ? AbortSignal.any([scope.signal, controller.signal]) : controller.signal;
        respond(res, await execute(scope, body, signal));
      } else if (action === '/workflows' && method === 'GET') {
        // The app header plus the existing resolved context scope are both
        // required; the response is metadata only.
        respond(res, await listWorkflows(req, url, body));
      } else if (action === '/connections' && method === 'GET') {
        const scan = url.searchParams.get('scan');
        respond(res, scan === '1' || scan === 'disk'
          ? externalAgents.scanConnections(scan === 'disk')
          : { connections: externalAgents.connections() });
      } else if (action === '/connections' && method === 'POST') {
        if (body.action === 'save') respond(res, { connection: externalAgents.saveConnection(body.connection) });
        else if (body.action === 'register-local') {
          respond(res, { connection: externalAgents.registerDetected(body.transport, body.command, body.preset) });
        }
        else if (body.action === 'start-disk-scan' || body.action === 'stop-disk-scan') {
          if (body.action === 'start-disk-scan') externalAgents.startDiskScan();
          else externalAgents.stopDiskScan();
          respond(res, externalAgents.scanConnections(true));
        }
        else if (body.action === 'remove') {
          beforeRemoveConnection?.(body.id);
          respond(res, { removed: externalAgents.removeConnection(body.id) });
        }
        else if (body.action === 'detect' && detectConnections) respond(res, { detected: detectConnections() });
        else if (body.action === 'test') respond(res, await externalAgents.testConnection(body.id, workspace));
        else throw fail('未知的连接操作');
      } else if (action === '/workflow-access' && ['GET', 'PATCH'].includes(method)) {
        // Profile-scoped inbound grant. The selected Profile is the receiver;
        // the body carries only ids and is validated against the registry.
        const profile = resolveProfile(url, body);
        if (!workflowAccess ||
            typeof workflowAccess.inboundProfileIds !== 'function' ||
            typeof workflowAccess.setInboundProfileIds !== 'function') {
          throw fail('当前 Core 不支持阶段协作授权', 409);
        }
        if (method === 'PATCH') {
          const inboundProfileIds = workflowAccess.setInboundProfileIds(
            profile,
            Object.hasOwn(body, 'inboundProfileIds') ? body.inboundProfileIds : undefined
          );
          respond(res, { inboundProfileIds });
        } else {
          respond(res, { inboundProfileIds: workflowAccess.inboundProfileIds(profile) });
        }
      } else if (action === '/settings' && ['GET', 'PATCH'].includes(method)) {
        const profile = resolveProfile(url, body);
        if (method === 'PATCH') {
          if (Object.hasOwn(body, 'delegate')) setExternalAgentAccess(profile, body.delegate, externalAgents.connections());
          else if (Object.hasOwn(body, 'image')) images.update(profile, body.image);
          else throw fail('请选择要保存的设置');
        }
        respond(res, { image: images.settings(profile), delegate: available(profile) });
      } else if (action === '/images' && ['GET', 'POST'].includes(method)) {
        const scope = resolveContext(req, url, body);
        if (method === 'POST') {
          if (scope.planning) throw fail('计划模式下只制定计划，请先退出计划模式', 403);
          controller = new AbortController();
          res.once('close', () => controller.abort());
          respond(res, { image: await generate(scope, body, controller.signal) });
        } else if (url.searchParams.has('id')) {
          imageResponse(res, images.get(scope, url.searchParams.get('id')));
        } else {
          respond(res, { images: images.list(scope) });
        }
      } else throw fail('未知的工作区能力', 404);
    } catch (error) {
      if (!res.destroyed && !res.headersSent) respond(res, { error: imageErrors[error.code] || error.message }, error.status || 400);
    }
    return true;
  }
  return { images, issue, resolveScope, handle, available, imageResponse, delegate, workflows };
}
