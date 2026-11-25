import fs from 'node:fs';
import { createRoomTaskManager } from './room-tasks.mjs';
import { createRoomStagedWorkflows } from './room-staged-workflows.mjs';
import { TRUSTED_EXTERNAL_BOT_SCOPE } from './profile-capabilities.mjs';

function failure(message, status) {
  return Object.assign(new Error(message), { status });
}

export function createBotRoomCapabilities({
  capabilities, resolveProfile, profileForRequest, roomsFor, readBody, runBotTurn, findBot,
  workflows, authorizeWorkflowProfile,
}) {
  function options(owner, id) {
    const bot = findBot(id);
    const base = { id, name: bot?.title || id, agents: [], imageReady: false };
    if (!bot || bot.archived || !bot.ready) return base;
    if (bot.source.kind === 'external') {
      return { ...base, agents: capabilities.available(owner).filter((entry) => entry.id === bot.source.agentId) };
    }
    const profile = resolveProfile(bot.source.profileId);
    const image = capabilities.images.settings(profile);
    return { ...base, agents: capabilities.available(profile), imageReady: Boolean(image.provider && image.hasKey[image.provider]) };
  }
  const manager = createRoomTaskManager({
    checkAssignment(task, body, owner) {
      const bot = findBot(body.botId);
      if (!bot || bot.archived || !bot.ready) throw failure('请选择可用的群成员', 409);
      const profile = bot.source.kind === 'profile' ? resolveProfile(bot.source.profileId) : owner;
      if (fs.realpathSync(task.cwd) !== task.cwd) throw failure('任务目录已变化，请重新创建任务', 409);
      const available = options(owner, bot.id);
      if (task.kind === 'delegate') {
        const agent = available.agents.find((entry) => entry.id === body.agentId);
        if (!agent) throw failure('请在成员的 Profile 设置中授权此连接', 403);
        return {
          botId: bot.id, agentId: agent.id, agentName: agent.name, executorProfileId: profile.id,
          directAgent: bot.source.kind === 'external',
        };
      }
      if (!available.imageReady) throw failure('请为此成员设置默认生图模型和 API Key', 409);
      return { botId: bot.id, executorProfileId: profile.id };
    },
    async execute(task, { signal, onUpdate }) {
      const profile = resolveProfile(task.executorProfileId);
      const sessionId = `group-task-${task.attempt}`;
      let execution;
      const scope = {
        profile, profileId: profile.id, sessionId, cwd: task.cwd, kind: task.kind,
        agentId: task.agentId, signal, limits: { image: 1, delegate: 1 },
        onProgress: onUpdate,
        onImage: (image) => { execution = { image: { ...image, sessionId } }; },
        onDelegation: (result) => { execution = result; },
      };
      if (task.directAgent) {
        return capabilities.delegate(
          { ...scope, [TRUSTED_EXTERNAL_BOT_SCOPE]: true },
          { agentId: task.agentId, prompt: task.prompt },
          signal
        );
      }
      const lease = capabilities.issue(() => signal.aborted ? null : scope);
      const tool = task.kind === 'image' ? 'generate_image' : 'delegate_agent';
      try {
        const result = await runBotTurn({
          profile, sessionId, cwd: task.cwd, signal, timeoutMs: 11 * 60_000,
          tools: tool, capability: { ...lease, kind: task.kind },
          prompt: [
            `你认领了群任务「${task.title}」。本次经用户指派，只调用 ${tool} 执行这项任务，收到工具结果后回复。遇到失败时如实说明。`,
            findBot(task.botId)?.rolePrompt,
            task.prompt,
          ].filter(Boolean).join('\n\n'),
        });
        signal.throwIfAborted();
        if (!execution) throw new Error(result.error || result.text || 'Bot 未调用此任务的执行工具');
        const output = [result.error ? '' : result.text, execution.output].filter(Boolean).join('\n\n');
        return { ...execution, output };
      } finally {
        lease.revoke();
      }
    },
    publish(owner, room, task, status) {
      const stage = {
        started: '已认领', review: '已回传结果，等待验收', failed: '执行失败',
        cancelled: '已停止', completed: '已通过验收', returned: '已退回',
      }[status];
      roomsFor(owner).appendMessage(room.id, {
        author: task.botId, role: 'bot',
        text: `「${task.title}」${stage}${task.agentName ? ' · ' + task.agentName : ''}`,
        idempotencyKey: `task:${task.attempt}:${status}`,
      });
    },
  });

  // Group staged collaboration shares the room, owner scope and app header with
  // the task route, but keeps its own ledger session and confirmation tokens.
  const staged = createRoomStagedWorkflows({
    roomsFor, readBody, findBot, resolveProfile, runBotTurn, profileForRequest,
    workflows: workflows || null,
    authorizeWorkflowProfile,
  });

  async function handle(req, res, url) {
    if (await staged.handle(req, res, url)) return true;
    const match = url.pathname.match(/^\/api\/workbench\/bot-rooms\/([^/]+)\/tasks$/);
    if (!match) return false;
    try {
      if (req.headers['x-cortex-workbench'] !== '1') throw failure('工作区请求缺少应用授权', 403);
      const body = req.method === 'POST' ? await readBody(req) : {};
      if (body.__invalidJson) throw failure('无效的请求', 400);
      const owner = profileForRequest(url, body);
      const room = roomsFor(owner).getRoom(decodeURIComponent(match[1]));
      let result;
      if (req.method === 'GET' && url.searchParams.has('imageTask')) {
        const task = manager.get(owner, room, url.searchParams.get('imageTask'));
        if (!task.image) throw failure('群任务图片不可用', 404);
        const image = capabilities.images.get(
          { profile: resolveProfile(task.executorProfileId || task.botId), sessionId: task.image.sessionId }, task.image.id,
        );
        capabilities.imageResponse(res, image);
        return true;
      } else if (req.method === 'GET') {
        result = { tasks: manager.list(owner, room), members: room.members.map((id) => options(owner, id)) };
      } else if (req.method === 'POST') {
        if (room.dissolvedAt) throw failure('此群已解散，仅可查看历史。', 409);
        if (body.action === 'create') result = manager.create(owner, room, body);
        else if (body.action === 'start') result = manager.start(owner, room, body);
        else if (body.action === 'cancel') result = manager.cancel(owner, room, body.id);
        else if (body.action === 'review') result = manager.review(owner, room, body);
        else throw failure('未知的群任务操作', 400);
      } else {
        throw failure('不支持此任务操作', 405);
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(result));
    } catch (error) {
      res.writeHead(error.status || (error.code === 'ROOM_NOT_FOUND' ? 404 : 400), { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: error.message }));
    }
    return true;
  }
  function propose(owner, room, proposal) {
    if (!room.workspacePath) return null;
    return manager.create(owner, room, { ...proposal, kind: 'delegate' });
  }
  return {
    handle,
    propose,
    hasActive(owner, room) {
      return manager.hasActive(owner, room) || staged.hasActive(owner, room);
    },
    hasRunning: () => manager.hasRunning() || staged.hasRunning(),
    cancelRoom(owner, room) {
      manager.cancelRoom(owner, room);
      staged.cancelRoom(owner, room);
    },
  };
}
