/**
 * Bots-group staged collaboration adapter.
 *
 * One room (owned by the requesting Profile) may ask its defined local
 * Profile-backed leader to draft a bounded versioned plan for an explicit goal.
 * The draft is validated through the shared staged-workflow service
 * (`workflows.prepare`) and never exposed as raw payloads: the HTTP surface
 * returns names and a metadata preview plus a short-lived opaque confirmation
 * token. Work starts only when that token is explicitly confirmed.
 *
 * The staged ledger is always owned by the requesting room owner, never by the
 * selected leader, so changing leaders cannot hide receipts or move storage to
 * another Profile. The room hook (`scope.assertRoomParticipant`) only proves
 * membership, liveness and project stability; grants are checked separately by
 * `authorizeWorkflowProfile(scope, profileId)` for every participant at
 * selection, proposal and start, and by the ledger before each node call.
 *
 * The room never receives artifact values. `list()` output is sanitized and
 * this module never posts workflow output to ordinary group chat.
 */

import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { scanRoomTextForSecrets } from './bot-rooms.mjs';

/** Goal bound and confirmation lifetime are part of the room contract. */
export const ROOM_WORKFLOW_GOAL_BYTES = 4096;
export const ROOM_WORKFLOW_TOKEN_TTL_MS = 2 * 60 * 1000;
export const ROOM_WORKFLOW_MAX_PENDING_PER_ROOM = 3;
export const ROOM_WORKFLOW_MAX_PENDING = 32;
export const ROOM_WORKFLOW_TIMEOUT_MS = 15 * 60 * 1000;
export const ROOM_WORKFLOW_MAX_DRAFT_BYTES = 64 * 1024;

const TOKEN_RE = /^[a-f0-9]{64}$/;
const PLAN_KEYS = new Set(['workflowId', 'title', 'seeds', 'stages', 'limits']);
const STAGE_KEYS = new Set(['id', 'label', 'tasks']);
const TASK_KEYS = new Set([
  'id', 'title', 'instruction', 'required', 'inputs', 'output', 'criteria',
  'workerProfileId', 'reviewerProfileId',
]);
const REF_KEYS = new Set(['key', 'version']);
const CRITERION_KEYS = new Set(['id', 'description']);
const MAX_STAGES = 6;
const MAX_TASKS = 12;
const MAX_INPUTS = 8;
const MAX_CRITERIA = 8;
const MAX_ID_LENGTH = 64;
const MAX_TITLE_LENGTH = 200;
const MAX_INSTRUCTION_LENGTH = 4000;
const MAX_DESCRIPTION_LENGTH = 500;

function failure(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasSecret(text) {
  try {
    return scanRoomTextForSecrets(String(text)).length > 0;
  } catch {
    // A scanner failure must never let credential-like text through.
    return true;
  }
}

function safeName(value, fallback = '') {
  const text = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return text || fallback;
}

function textField(value, label, max, { identity = false } = {}) {
  if (typeof value !== 'string') throw failure(`${label} 无效`, 422);
  const text = value;
  if (!text.trim() || text.length > max) throw failure(`${label} 无效`, 422);
  if (identity) {
    if (/[\u0000-\u001f\u007f]/.test(text) || text.trim() !== text) {
      throw failure(`${label} 无效`, 422);
    }
  }
  return text;
}

function refField(value, label) {
  if (!isPlainObject(value)) throw failure(`${label} 无效`, 422);
  for (const key of Object.keys(value)) {
    if (!REF_KEYS.has(key)) throw failure(`${label} 包含未授权字段`, 422);
  }
  if (!Object.hasOwn(value, 'key') || !Object.hasOwn(value, 'version')) {
    throw failure(`${label} 无效`, 422);
  }
  const key = textField(value.key, `${label}.key`, MAX_ID_LENGTH, { identity: true });
  if (!Number.isInteger(value.version) || value.version < 1 || value.version > 64) {
    throw failure(`${label}.version 无效`, 422);
  }
  return { key, version: value.version };
}

function checkedGoal(value) {
  if (typeof value !== 'string') throw failure('请输入协作目标', 400);
  const goal = value.trim();
  if (!goal) throw failure('请输入协作目标', 400);
  if (goal.length > ROOM_WORKFLOW_GOAL_BYTES || Buffer.byteLength(goal, 'utf8') > ROOM_WORKFLOW_GOAL_BYTES) {
    throw failure(`协作目标不能超过 ${ROOM_WORKFLOW_GOAL_BYTES} 字节`, 413);
  }
  if (hasSecret(goal)) throw failure('协作目标含有凭据，请先移除', 422);
  return goal;
}

function jsonResponse(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

/**
 * The ledger's own list() is documented as metadata-only. Still, the room HTTP
 * boundary independently refuses to serialize artifact values, drafts or
 * reviewer evidence, so a future ledger regression cannot leak payloads here.
 */
const FORBIDDEN_METADATA_KEYS = new Set([
  'value', 'values', 'draft', 'drafts', 'evidence', 'checks', 'credentials',
  'credential', 'secret', 'secrets', 'prompt', 'instruction',
]);

function publicMetadata(value, depth = 0) {
  if (depth > 16) throw failure('阶段协作状态无效', 502);
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((entry) => publicMetadata(entry, depth + 1));
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      if (FORBIDDEN_METADATA_KEYS.has(key)) {
        throw failure('阶段协作状态包含不可公开的数据', 502);
      }
      out[key] = publicMetadata(entry, depth + 1);
    }
    return out;
  }
  throw failure('阶段协作状态无效', 502);
}

function generatedWorkflowId() {
  return `gwf-${randomBytes(10).toString('hex')}`;
}

function tokenKey(ownerId, roomId, token) {
  return JSON.stringify([ownerId, roomId, token]);
}

/**
 * Room ledger scopes must never collide with a Workbench session: Workbench
 * session ids match `[A-Za-z0-9._-]`, while this stable room identity contains
 * a colon. The ledger hashes the value, so no raw room id reaches disk.
 */
function roomSessionId(room) {
  return `group-workflow:${room.id}`;
}

function activeKey(ownerId, roomId, workflowId) {
  return JSON.stringify([ownerId, roomId, workflowId]);
}

function planBytes(plan) {
  try {
    return Buffer.byteLength(JSON.stringify(plan), 'utf8');
  } catch {
    return null;
  }
}

function parseDraftText(value) {
  if (typeof value !== 'string') throw failure('群主 Agent 未返回有效的协作计划', 502);
  const text = value.trim();
  if (!text) throw failure('群主 Agent 未返回有效的协作计划', 502);
  if (Buffer.byteLength(text, 'utf8') > ROOM_WORKFLOW_MAX_DRAFT_BYTES) {
    throw failure('群主 Agent 返回的协作计划过大', 502);
  }
  const attempts = [text];
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) attempts.push(fenced[1].trim());
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) attempts.push(text.slice(first, last + 1));
  for (const candidate of attempts) {
    try {
      return JSON.parse(candidate);
    } catch {
      // Try the next bounded extraction.
    }
  }
  throw failure('群主 Agent 未返回有效的协作计划', 502);
}

/** Strict, bounded reconstruction of the model draft. Unknown fields are dropped. */
function buildPlan(raw, { goal, participants }) {
  if (!isPlainObject(raw)) throw failure('群主 Agent 未返回有效的协作计划', 502);
  const title = typeof raw.title === 'string' && raw.title.trim()
    ? textField(raw.title, '计划标题', MAX_TITLE_LENGTH)
    : safeName(goal, '群聊阶段协作').slice(0, MAX_TITLE_LENGTH);
  if (!Array.isArray(raw.stages) || raw.stages.length < 1) {
    throw failure('阶段协作计划至少需要 1 个阶段', 422);
  }
  if (raw.stages.length > MAX_STAGES) throw failure(`阶段协作计划最多 ${MAX_STAGES} 个阶段`, 422);
  if (!Array.isArray(participants) || participants.length < 2) {
    throw failure('阶段协作需要至少 2 个可用的本机 Profile 成员', 409);
  }

  const byId = new Map(participants.map((entry) => [entry.profileId, entry]));
  const order = participants.map((entry) => entry.profileId);
  const stageIds = new Set();
  const taskIds = new Set();
  const stages = [];
  let taskCount = 0;
  let cursor = 0;

  for (const [stageIndex, rawStage] of raw.stages.entries()) {
    if (!isPlainObject(rawStage)) throw failure('阶段定义无效', 422);
    for (const key of Object.keys(rawStage)) {
      if (!STAGE_KEYS.has(key)) throw failure('阶段定义包含未授权字段', 422);
    }
    const id = textField(rawStage.id, `阶段 ${stageIndex + 1} 标识`, MAX_ID_LENGTH, { identity: true });
    if (stageIds.has(id)) throw failure('阶段标识重复', 422);
    stageIds.add(id);
    const label = textField(rawStage.label, `阶段 ${stageIndex + 1} 名称`, MAX_TITLE_LENGTH);
    if (!Array.isArray(rawStage.tasks) || rawStage.tasks.length < 1) {
      throw failure('每个阶段至少需要 1 个任务', 422);
    }
    taskCount += rawStage.tasks.length;
    if (taskCount > MAX_TASKS) throw failure(`阶段协作计划最多 ${MAX_TASKS} 个任务`, 422);

    const tasks = [];
    for (const [taskIndex, rawTask] of rawStage.tasks.entries()) {
      if (!isPlainObject(rawTask)) throw failure('任务定义无效', 422);
      for (const key of Object.keys(rawTask)) {
        if (!TASK_KEYS.has(key)) throw failure('任务定义包含未授权字段', 422);
      }
      const taskId = textField(rawTask.id, `任务 ${taskIndex + 1} 标识`, MAX_ID_LENGTH, { identity: true });
      if (taskIds.has(taskId)) throw failure('任务标识重复', 422);
      taskIds.add(taskId);
      const taskTitle = textField(rawTask.title, `任务 ${taskIndex + 1} 标题`, MAX_TITLE_LENGTH);
      const instruction = textField(rawTask.instruction, `任务 ${taskIndex + 1} 说明`, MAX_INSTRUCTION_LENGTH);
      const required = rawTask.required === undefined ? true : rawTask.required;
      if (typeof required !== 'boolean') throw failure('任务 required 字段无效', 422);
      const inputs = rawTask.inputs === undefined ? [] : rawTask.inputs;
      if (!Array.isArray(inputs) || inputs.length > MAX_INPUTS) {
        throw failure('任务输入无效', 422);
      }
      const output = refField(rawTask.output, `任务 ${taskIndex + 1} 产出`);
      if (output.key === 'goal' && output.version === 1) {
        throw failure('任务产出不能覆盖用户目标', 422);
      }
      const criteria = rawTask.criteria === undefined ? [] : rawTask.criteria;
      if (!Array.isArray(criteria) || criteria.length < 1 || criteria.length > MAX_CRITERIA) {
        throw failure('每个任务至少需要 1 条可验证标准', 422);
      }
      const criterionIds = new Set();
      const normalizedCriteria = criteria.map((rawCriterion, criterionIndex) => {
        if (!isPlainObject(rawCriterion)) throw failure('审核标准无效', 422);
        for (const key of Object.keys(rawCriterion)) {
          if (!CRITERION_KEYS.has(key)) throw failure('审核标准包含未授权字段', 422);
        }
        const criterionId = textField(
          rawCriterion.id, `任务 ${taskIndex + 1} 标准 ${criterionIndex + 1} 标识`, MAX_ID_LENGTH, { identity: true },
        );
        if (criterionIds.has(criterionId)) throw failure('审核标准标识重复', 422);
        criterionIds.add(criterionId);
        return {
          id: criterionId,
          description: textField(
            rawCriterion.description, `任务 ${taskIndex + 1} 标准 ${criterionIndex + 1} 说明`, MAX_DESCRIPTION_LENGTH,
          ),
        };
      });

      const explicitWorker = rawTask.workerProfileId;
      const explicitReviewer = rawTask.reviewerProfileId;
      if (explicitWorker !== undefined && (typeof explicitWorker !== 'string' || !byId.has(explicitWorker))) {
        throw failure('任务指定的执行成员不在当前可用成员中', 403);
      }
      if (explicitReviewer !== undefined && (typeof explicitReviewer !== 'string' || !byId.has(explicitReviewer))) {
        throw failure('任务指定的审核成员不在当前可用成员中', 403);
      }
      let worker = explicitWorker;
      let reviewer = explicitReviewer;
      if (worker === undefined) {
        // Deterministic fallback: rotate through eligible members, never
        // silently falling back to an unrelated owner.
        for (let step = 0; step < order.length; step += 1) {
          const candidate = order[(cursor + step) % order.length];
          if (candidate !== reviewer) {
            worker = candidate;
            cursor = (cursor + step + 1) % order.length;
            break;
          }
        }
      }
      if (reviewer === undefined) {
        reviewer = order.find((candidate) => candidate !== worker);
      }
      if (!worker || !reviewer) throw failure('阶段协作需要至少 2 个不同的成员 Profile', 409);
      if (worker === reviewer) throw failure('执行与审核必须使用不同的成员 Profile', 409);

      tasks.push({
        id: taskId,
        title: taskTitle,
        instruction,
        required,
        inputs: inputs.map((entry, inputIndex) => refField(entry, `任务 ${taskIndex + 1} 输入 ${inputIndex + 1}`)),
        output,
        criteria: normalizedCriteria,
        workerProfileId: worker,
        reviewerProfileId: reviewer,
      });
    }
    stages.push({ id, label, tasks });
  }

  const distinct = new Set();
  for (const stage of stages) {
    for (const task of stage.tasks) {
      distinct.add(task.workerProfileId);
      distinct.add(task.reviewerProfileId);
    }
  }
  if (distinct.size < 2) throw failure('阶段协作需要至少 2 个不同的成员 Profile', 409);

  const plan = {
    workflowId: generatedWorkflowId(),
    title,
    // The user's explicit goal is the only seed; the model cannot invent
    // private payloads that would later reach worker prompts.
    seeds: [{ key: 'goal', version: 1, value: goal }],
    stages,
  };
  const bytes = planBytes(plan);
  if (bytes === null || bytes > ROOM_WORKFLOW_MAX_DRAFT_BYTES) {
    throw failure('阶段协作计划过大', 422);
  }
  if (hasSecret(JSON.stringify(plan))) {
    throw failure('阶段协作计划含有凭据，请修改目标后重试', 422);
  }
  return plan;
}

function buildPrompt(goal, participants) {
  const members = participants
    .map((entry) => `- ${entry.name} (profileId: ${entry.profileId})`)
    .join('\n');
  return [
    '你是群聊阶段协作的计划生成器。只输出一个 JSON 对象，不要输出 Markdown、解释、工具调用或命令。',
    '',
    '用户目标：',
    goal,
    '',
    '可参与的本机 Profile 成员（只能使用以下 profileId）：',
    members,
    '',
    '严格 JSON 结构：',
    '{',
    '  "title": "计划标题，最多 200 字",',
    '  "stages": [',
    '    {',
    '      "id": "唯一阶段 id，最多 64 字符",',
    '      "label": "阶段名称，最多 200 字",',
    '      "tasks": [',
    '        {',
    '          "id": "唯一任务 id，最多 64 字符",',
    '          "title": "任务标题，最多 200 字",',
    '          "instruction": "只描述要产出的数据或文档内容，最多 4000 字",',
    '          "required": true,',
    '          "inputs": [{"key": "goal", "version": 1}],',
    '          "output": {"key": "art-唯一名", "version": 1},',
    '          "criteria": [{"id": "c1", "description": "可验证的通过标准"}],',
    '          "workerProfileId": "从上方 profileId 中选择",',
    '          "reviewerProfileId": "从上方 profileId 中选择，且不同于 workerProfileId"',
    '        }',
    '      ]',
    '    }',
    '  ]',
    '}',
    '',
    '约束：1-6 个阶段，总共 1-12 个任务，每个阶段至少 1 个任务；每个任务至少 1 条 criteria；',
    '可用输入 goal@1（用户目标）以及前面阶段已验证的 output；不得引用未定义的输入；',
    'workerProfileId 与 reviewerProfileId 必须不同，且整体至少使用 2 个不同的成员 Profile；',
    '节点按无状态、无工具、仅数据/文档处理执行；不得要求运行命令、访问网络、读取文件或使用凭据。',
  ].join('\n');
}

function previewWorkflow(plan, participants) {
  const names = new Map(participants.map((entry) => [entry.profileId, entry.name]));
  const nameFor = (profileId) => names.get(profileId) || profileId;
  return {
    id: plan.workflowId,
    title: plan.title,
    stages: plan.stages.map((stage) => ({
      id: stage.id,
      label: stage.label,
      tasks: stage.tasks.map((task) => ({
        id: task.id,
        title: task.title,
        required: task.required,
        inputs: task.inputs.map(({ key, version }) => ({ key, version })),
        output: { key: task.output.key, version: task.output.version },
        worker: { profileId: task.workerProfileId, name: nameFor(task.workerProfileId) },
        reviewer: { profileId: task.reviewerProfileId, name: nameFor(task.reviewerProfileId) },
      })),
    })),
    artifacts: [],
  };
}

function planProfileIds(plan) {
  const ids = new Set();
  for (const stage of plan.stages || []) {
    for (const task of stage.tasks || []) {
      for (const key of ['workerProfileId', 'reviewerProfileId']) {
        if (typeof task[key] === 'string' && task[key]) ids.add(task[key]);
      }
    }
  }
  return [...ids];
}

export function createRoomStagedWorkflows({
  roomsFor, readBody, findBot, resolveProfile, runBotTurn, profileForRequest,
  workflows, authorizeWorkflowProfile,
}) {
  const pending = new Map();
  const active = new Map();

  const serviceReady = () => Boolean(
    workflows && typeof workflows.prepare === 'function' &&
    typeof workflows.run === 'function' && typeof workflows.list === 'function',
  );

  function prunePending(now = Date.now()) {
    for (const [key, record] of pending) {
      if (record.expiresAt <= now) pending.delete(key);
    }
  }

  function currentRoom(owner, roomId) {
    try {
      const room = roomsFor(owner).getRoom(roomId);
      if (!room || typeof room !== 'object') throw failure('当前群聊不存在', 404);
      return room;
    } catch (error) {
      if (error?.code === 'ROOM_NOT_FOUND') throw failure('当前群聊不存在', 404);
      throw error;
    }
  }

  function canonicalWorkspace(room) {
    if (typeof room.workspacePath !== 'string' || !room.workspacePath) {
      throw failure('请先在群设置中绑定项目。', 409);
    }
    let real;
    try {
      real = fs.realpathSync(room.workspacePath);
      if (!fs.statSync(real).isDirectory()) throw new Error('not a directory');
    } catch {
      throw failure('群聊项目目录不可用，请重新绑定。', 409);
    }
    if (real !== room.workspacePath) {
      throw failure('群聊项目目录已变化，请重新绑定。', 409);
    }
    return real;
  }

  function leaderFor(room) {
    if (typeof room.leaderId !== 'string' || !room.leaderId) return null;
    if (!Array.isArray(room.members) || !room.members.includes(room.leaderId)) return null;
    const bot = findBot(room.leaderId);
    if (!bot || bot.archived || !bot.ready) return null;
    if (bot.source?.kind !== 'profile') return null;
    const profileId = bot.source.profileId;
    if (typeof profileId !== 'string' || !profileId) return null;
    let profile;
    try {
      profile = resolveProfile(profileId);
    } catch {
      return null;
    }
    if (!profile || profile.id !== profileId) return null;
    return { bot, profile };
  }

  /**
   * Room participant hook.
   *
   * This is what Core's `authorizeWorkflowProfile` calls back into. It must
   * ONLY prove room membership, a live local Profile and project stability.
   * Calling `authorizeWorkflowProfile` from here would recurse forever, so the
   * grant check lives in `authorizeParticipant` below and is invoked once per
   * participant at selection, proposal and start.
   */
  function assertParticipant(owner, roomId, scope, profileId) {
    if (typeof profileId !== 'string' || !profileId || profileId.length > 128) {
      throw failure('成员 Profile 无效', 403);
    }
    const room = currentRoom(owner, roomId);
    if (room.dissolvedAt) throw failure('群聊已解散，不能执行阶段协作。', 409);
    const cwd = canonicalWorkspace(room);
    if (cwd !== scope.cwd) throw failure('群聊项目已变更，请重新生成协作计划。', 409);
    const members = Array.isArray(room.members) ? room.members : [];
    const member = members
      .map((id) => findBot(id))
      .find((bot) => bot && bot.source?.kind === 'profile' && bot.source.profileId === profileId);
    if (!member) throw failure('所选成员已不在当前群聊。', 403);
    if (member.archived || !member.ready) throw failure('所选成员当前不可用。', 409);
    let profile;
    try {
      profile = resolveProfile(profileId);
    } catch {
      throw failure('所选成员 Profile 已不可用。', 403);
    }
    if (!profile || profile.id !== profileId) throw failure('所选成员 Profile 已不可用。', 403);
    return profile;
  }

  /**
   * Authorize one selected participant: room hook first (membership, liveness,
   * project), then the injected `authorizeWorkflowProfile` grant (which safely
   * re-enters the hook above). The owner needs no cross-Profile grant, but is
   * still required to pass the hook.
   */
  function authorizeParticipant(scope, profileId) {
    const participant = scope.assertRoomParticipant(profileId);
    if (typeof authorizeWorkflowProfile !== 'function') {
      if (profileId === scope.profileId) return participant;
      throw failure('未授权此成员参与阶段协作。', 403);
    }
    let authorized;
    try {
      authorized = authorizeWorkflowProfile(scope, profileId);
    } catch (error) {
      throw failure(error?.message || '未授权此成员参与阶段协作。', error?.status || 403);
    }
    if (!authorized || authorized.id !== profileId) {
      throw failure('未授权此成员参与阶段协作。', 403);
    }
    return authorized;
  }

  /** The room's ledger is owned by the requesting Profile, never the leader. */
  function makeScope(owner, room, cwd) {
    const scope = {
      profile: owner,
      profileId: owner.id,
      sessionId: roomSessionId(room),
      cwd,
      roomId: room.id,
    };
    scope.assertRoomParticipant = (profileId) => assertParticipant(owner, room.id, scope, profileId);
    return scope;
  }

  function localParticipants(room) {
    const seen = new Set();
    const list = [];
    for (const id of Array.isArray(room.members) ? room.members : []) {
      const bot = findBot(id);
      if (!bot || !bot.ready || bot.archived) continue;
      if (bot.source?.kind !== 'profile') continue;
      const profileId = bot.source.profileId;
      if (typeof profileId !== 'string' || !profileId || seen.has(profileId)) continue;
      let profile;
      try {
        profile = resolveProfile(profileId);
      } catch {
        continue;
      }
      if (!profile || profile.id !== profileId) continue;
      seen.add(profileId);
      list.push({ profileId, name: safeName(bot.title, profileId), botId: bot.id });
    }
    return list;
  }

  /**
   * The authorized roster used for `canPropose` and plan generation. Locally
   * resolvable members are not enough: each one must also carry a current
   * inbound Profile grant for this exact room owner/room/project scope.
   */
  function eligibleParticipants(room, scope) {
    const list = [];
    for (const entry of localParticipants(room)) {
      try {
        authorizeParticipant(scope, entry.profileId);
      } catch {
        // Denied, revoked, archived or deleted identities are simply not
        // eligible; they never fall back to another member.
        continue;
      }
      list.push(entry);
    }
    return list;
  }

  function serviceError(error) {
    if (!error) return failure('阶段协作计划未通过校验', 400);
    if (error.status && Number.isInteger(error.status)) {
      return failure(error.message || '阶段协作计划未通过校验', error.status);
    }
    if (error.code === 'INVALID_PLAN' || error.code === 'INVALID_SCOPE') {
      return failure('阶段协作计划未通过校验', 400);
    }
    return error;
  }

  async function propose(owner, room, body, signal) {
    if (!serviceReady()) throw failure('当前 Core 尚未启用群阶段协作。', 503);
    const goal = checkedGoal(body.goal);
    const leader = leaderFor(room);
    if (!leader) throw failure('请先在群设置中选择可用的本机 Profile 主 Agent。', 409);
    const cwd = canonicalWorkspace(room);
    // The ledger belongs to the requesting room owner; the leader only drafts.
    const scope = makeScope(owner, room, cwd);
    const participants = eligibleParticipants(room, scope);
    if (participants.length < 2) {
      throw failure('群聊需要至少 2 个已授权的本机 Profile 成员。', 409);
    }
    // The planner runs as the selected leader and needs the same membership,
    // liveness and inbound grant as every other selected participant.
    authorizeParticipant(scope, leader.profile.id);
    if (signal.aborted) throw failure('阶段协作计划生成已停止。', 409);

    const prompt = buildPrompt(goal, participants);
    if (hasSecret(prompt)) throw failure('协作上下文含有凭据，请先移除', 422);

    let result;
    try {
      result = await runBotTurn({
        profile: leader.profile,
        sessionId: roomSessionId(room),
        cwd,
        stateless: true,
        workflowIsolation: true,
        signal,
        timeoutMs: 90_000,
        prompt,
      });
    } catch (error) {
      if (signal.aborted || error?.name === 'AbortError') {
        throw failure('阶段协作计划生成已停止。', 409);
      }
      throw failure('群主 Agent 未能生成协作计划。', 502);
    }
    if (signal.aborted || result?.cancelled === true || result?.aborted === true) {
      throw failure('阶段协作计划生成已停止。', 409);
    }
    if (result?.error) throw failure('群主 Agent 未能生成协作计划。', 502);
    const text = typeof result === 'string'
      ? result
      : typeof result?.text === 'string' ? result.text
        : typeof result?.output === 'string' ? result.output : '';

    const draft = parseDraftText(text);
    const plan = buildPlan(draft, { goal, participants });
    const assignedIds = planProfileIds(plan);
    const assigned = participants.filter((entry) => assignedIds.includes(entry.profileId));
    if (assigned.length < 2) {
      throw failure('阶段协作需要至少 2 个不同的成员 Profile', 409);
    }

    // The draft may take a while: re-check that the room, project, leader and
    // every chosen participant are still current before storing a token.
    const freshRoom = currentRoom(owner, room.id);
    if (freshRoom.dissolvedAt) throw failure('群聊已解散，不能执行阶段协作。', 409);
    const freshLeader = leaderFor(freshRoom);
    if (!freshLeader || freshLeader.profile.id !== leader.profile.id) {
      throw failure('群主 Agent 已变化，请重新生成协作计划。', 409);
    }
    if (canonicalWorkspace(freshRoom) !== cwd) {
      throw failure('群聊项目已变更，请重新生成协作计划。', 409);
    }
    for (const participant of assigned) {
      scope.assertRoomParticipant(participant.profileId);
    }

    try {
      workflows.prepare(scope, plan);
    } catch (error) {
      throw serviceError(error);
    }

    prunePending();
    let roomPending = 0;
    for (const record of pending.values()) {
      if (record.ownerId === owner.id && record.roomId === room.id) roomPending += 1;
    }
    if (roomPending >= ROOM_WORKFLOW_MAX_PENDING_PER_ROOM) {
      throw failure('待确认的协作计划过多，请先取消或等待过期。', 429);
    }
    if (pending.size >= ROOM_WORKFLOW_MAX_PENDING) {
      throw failure('待确认的协作计划过多，请稍后再试。', 429);
    }

    const token = randomBytes(32).toString('hex');
    const expiresAt = Date.now() + ROOM_WORKFLOW_TOKEN_TTL_MS;
    const preview = previewWorkflow(plan, assigned);
    pending.set(tokenKey(owner.id, room.id, token), {
      ownerId: owner.id,
      roomId: room.id,
      // The token is bound to the exact project and selected leader Bot +
      // Profile. The only raw value the caller ever sees is the random token.
      cwd,
      leaderBotId: leader.bot.id,
      leaderProfileId: leader.profile.id,
      sessionId: scope.sessionId,
      // `run()` validates a raw plan; `prepare()` is a validation/fingerprint
      // view and must never be handed to `run()`.
      plan,
      workflowId: plan.workflowId,
      title: plan.title,
      assignedProfileIds: planProfileIds(plan),
      expiresAt,
    });
    return {
      proposal: {
        token,
        expiresAt,
        workflow: preview,
        participants: assigned.map(({ profileId, name }) => ({ profileId, name })),
      },
    };
  }

  async function start(owner, room, body) {
    if (typeof body.token !== 'string' || !TOKEN_RE.test(body.token)) {
      throw failure('请先确认协作计划后再开始。', 400);
    }
    const key = tokenKey(owner.id, room.id, body.token);
    const record = pending.get(key);
    // One-time start: any attempt consumes the confirmation, even when a
    // revalidation fails, so a stale token can never be replayed. The record
    // is bound to this exact owner/room/project and selected leader Bot+Profile.
    if (record) pending.delete(key);
    if (!record) throw failure('确认信息已失效，请重新生成协作计划。', 409);
    if (record.expiresAt <= Date.now()) {
      throw failure('确认信息已过期，请重新生成协作计划。', 409);
    }
    if (!serviceReady()) throw failure('当前 Core 尚未启用群阶段协作。', 503);
    if (record.roomId !== room.id || record.ownerId !== owner.id) {
      throw failure('确认信息与当前群聊不匹配。', 409);
    }
    const leader = leaderFor(room);
    if (!leader ||
        leader.bot.id !== record.leaderBotId ||
        leader.profile.id !== record.leaderProfileId) {
      throw failure('群主 Agent 已变化，请重新生成协作计划。', 409);
    }
    const cwd = canonicalWorkspace(room);
    if (cwd !== record.cwd || record.sessionId !== roomSessionId(room)) {
      throw failure('群聊项目或会话已变化，请重新生成协作计划。', 409);
    }
    // The ledger stays owned by the requesting room owner; the selected
    // leader is only authorized as a node participant.
    const scope = makeScope(owner, room, cwd);
    // Revalidate room membership/liveness/project and the inbound Profile grant
    // for the leader and every participant before any model work.
    const assigned = new Set(record.assignedProfileIds);
    assigned.add(leader.profile.id);
    for (const profileId of assigned) {
      authorizeParticipant(scope, profileId);
    }

    // Same complete validation run() repeats, against the RAW plan and current
    // grants, immediately before scheduling. A normalized prepare() result is
    // never passed to run().
    try {
      workflows.prepare(scope, record.plan);
    } catch (error) {
      throw serviceError(error);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ROOM_WORKFLOW_TIMEOUT_MS);
    timer.unref?.();
    const keyActive = activeKey(owner.id, room.id, record.workflowId);
    const entry = {
      ownerId: owner.id, roomId: room.id, workflowId: record.workflowId, controller, timer,
    };
    const cleanup = () => {
      if (active.get(keyActive) === entry) active.delete(keyActive);
      clearTimeout(timer);
    };
    active.set(keyActive, entry);
    let running;
    try {
      running = workflows.run(scope, record.plan, controller.signal);
    } catch (error) {
      cleanup();
      throw serviceError(error);
    }
    // run() persists its initial record synchronously before its first await.
    // One macrotask boundary therefore separates pre-persistence rejections
    // (returned with their structured error) from a launched run, which is
    // allowed to settle in the background.
    const settled = Promise.resolve(running).then(
      () => true,
      (error) => ({ error }),
    );
    const early = await Promise.race([
      settled,
      new Promise((resolve) => { setImmediate(() => resolve(undefined)); }),
    ]);
    if (early && typeof early === 'object') {
      cleanup();
      throw serviceError(early.error);
    }
    if (early === true) {
      cleanup();
    } else {
      void settled.then(cleanup);
    }
    return { started: true, workflowId: record.workflowId, title: record.title };
  }

  async function handle(req, res, url) {
    const match = url.pathname.match(/^\/api\/workbench\/bot-rooms\/([^/]+)\/workflows$/);
    if (!match) return false;
    try {
      if (req.headers['x-cortex-workbench'] !== '1') throw failure('工作区请求缺少应用授权', 403);
      const method = req.method;
      if (method !== 'GET' && method !== 'POST') throw failure('不支持此阶段协作操作', 405);
      const body = method === 'POST' ? await readBody(req) : {};
      if (body.__invalidJson) throw failure('无效的请求', 400);
      const owner = profileForRequest(url, body);
      const room = currentRoom(owner, decodeURIComponent(match[1]));
      prunePending();

      if (method === 'GET') {
        const service = serviceReady();
        const projectReady = typeof room.workspacePath === 'string' && Boolean(room.workspacePath);
        const leader = leaderFor(room);
        const participants = localParticipants(room);
        let workflowsList = [];
        let projectIssue = !projectReady;
        let authorizedParticipants = [];
        let scope;
        if (service && projectReady) {
          try {
            const cwd = canonicalWorkspace(room);
            // Receipts are scoped to the room owner and canonical project, so
            // a leader change (or no leader at all) never hides old records.
            scope = makeScope(owner, room, cwd);
            const listed = workflows.list(scope);
            const entries = Array.isArray(listed) ? listed : listed?.workflows;
            if (!Array.isArray(entries)) throw failure('阶段协作状态无效', 502);
            workflowsList = publicMetadata(entries.slice(0, 50));
            projectIssue = false;
          } catch (error) {
            if (error?.status !== 409) throw error;
            projectIssue = true;
            scope = undefined;
          }
        }
        // `canPropose` needs the authorized roster, not merely locally
        // resolvable members; no plan or model work runs on GET.
        if (service && !projectIssue && scope) {
          authorizedParticipants = eligibleParticipants(room, scope);
        }
        const leaderAuthorized = Boolean(leader) && authorizedParticipants
          .some((entry) => entry.profileId === leader.profile.id);
        const canPropose = !room.dissolvedAt && service && Boolean(leader) &&
          !projectIssue && leaderAuthorized && authorizedParticipants.length >= 2;
        let notice;
        if (room.dissolvedAt) notice = '群聊已解散，仅可查看历史。';
        else if (!service) notice = '当前 Core 尚未启用群阶段协作。';
        else if (!projectReady || projectIssue) notice = '请先在群设置中绑定有效的项目。';
        else if (!leader) notice = '请先在群设置中选择本机 Profile 成员作为主 Agent。';
        else if (!leaderAuthorized || authorizedParticipants.length < 2) {
          notice = '阶段协作需要至少 2 个已授权的本机 Profile 成员。';
        }
        jsonResponse(res, {
          workflows: workflowsList,
          participants,
          projectReady: projectReady && !projectIssue,
          leaderReady: Boolean(leader),
          canPropose,
          ...(notice ? { notice } : {}),
        });
        return true;
      }

      if (room.dissolvedAt) throw failure('此群已解散，仅可查看历史。', 409);
      if (!isPlainObject(body)) throw failure('无效的请求', 400);
      if (body.action === 'propose') {
        const controller = new AbortController();
        res.once('close', () => controller.abort());
        jsonResponse(res, await propose(owner, room, body, controller.signal));
      } else if (body.action === 'start') {
        jsonResponse(res, await start(owner, room, body));
      } else if (body.action === 'cancel') {
        if (typeof body.id !== 'string' || !body.id) throw failure('请选择要停止的协作', 400);
        const run = active.get(activeKey(owner.id, room.id, body.id));
        if (run) run.controller.abort();
        jsonResponse(res, { cancelled: Boolean(run), id: body.id });
      } else {
        throw failure('未知的阶段协作操作', 400);
      }
    } catch (error) {
      if (!res.destroyed && !res.headersSent) {
        jsonResponse(res, { error: error.message || '阶段协作请求失败' }, error.status || 400);
      }
    }
    return true;
  }

  function cancelRoom(owner, room) {
    for (const [key, run] of active) {
      if (run.ownerId !== owner.id || run.roomId !== room.id) continue;
      run.controller.abort();
      clearTimeout(run.timer);
      active.delete(key);
    }
    for (const [key, record] of pending) {
      if (record.ownerId === owner.id && record.roomId === room.id) pending.delete(key);
    }
  }

  return {
    handle,
    cancelRoom,
    hasActive(owner, room) {
      return [...active.values()].some((run) => run.ownerId === owner.id && run.roomId === room.id);
    },
    hasRunning() {
      return active.size > 0;
    },
  };
}
