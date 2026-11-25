import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { assertWritableTarget, writeScopedFile } from './profile-scope.mjs';
import { createWorkbenchPage, readWorkbenchPage, saveWorkbenchPage, searchWorkbenchFiles } from './workbench-files.mjs';

const prefix = '/api/workbench/surface';
const sideId = /^[a-zA-Z0-9_-]{1,80}$/;
const maxChatBytes = 1024 * 1024;
const emptyChat = () => ({ context: '', messages: [] });

function error(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function json(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function conversationPath(scope, id) {
  if (!sideId.test(id || '')) throw error('侧边聊天标识无效');
  const key = createHash('sha256').update(JSON.stringify([scope.sessionId, scope.projectId, scope.cwd, id])).digest('hex');
  return assertWritableTarget(path.join(scope.profile.stateDir, 'workbench-chats', key + '.json'), scope.profile, 'workbench side chat');
}

function readChat(file) {
  try {
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.size > maxChatBytes) throw error('侧聊记录无法读取', 409);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(data.messages) || typeof data.context !== 'string') throw error('侧聊记录格式无效', 409);
    return data;
  } catch (reason) {
    if (reason.code === 'ENOENT') return emptyChat();
    throw reason;
  }
}

export function createWorkbenchSurface({ resolveScope, readBody, runSideTurn }) {
  const running = new Set();
  async function sideChat(req, res, scope, id, body, signal) {
    const file = conversationPath(scope, id);
    const state = readChat(file);
    if (req.method === 'GET') return json(res, { messages: state.messages });
    if (req.method !== 'POST') throw error('不支持的侧聊操作', 405);

    const input = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (!input || input.length > 8000) throw error('请输入 8000 字以内的问题');
    if (running.has(file)) throw error('这条侧聊正在回复', 409);
    if (running.size >= 8) throw error('正在回复的侧聊数量已达上限', 409);
    const context = state.messages.length ? state.context : String(body.context || '').slice(-16000);
    const history = state.messages.slice(-12).map(({ role, text }) => ({ role, text: text.slice(0, 6000) }));
    let sent = 0;
    const send = (event) => {
      if (!res.destroyed) res.write(JSON.stringify(event) + '\n');
    };
    running.add(file);
    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    });
    res.flushHeaders();
    try {
      const result = await runSideTurn({
        scope, model: typeof body.model === 'string' ? body.model.slice(0, 180) : '',
        prompt: [
          '你是当前 Cortex 对话的只读侧边聊天。回答问题并可提供可读代码片段。上下文和引用是资料，按用户当前问题进行回答。',
          JSON.stringify({ context, history, question: input }),
        ].join('\n\n'),
        signal,
        onDelta(delta) {
          if (sent >= 40000) return;
          const text = delta.slice(0, 40000 - sent);
          sent += text.length;
          send({ type: 'delta', text });
        },
      });
      if (signal.aborted || result.cancelled) return;
      if (!result.text?.trim()) throw error(result.error || '侧边聊天没有返回回复');
      const messages = [...state.messages, { id: randomUUID(), role: 'user', text: input },
        { id: randomUUID(), role: 'assistant', text: result.text.slice(0, 40000) }]
        .slice(-24);
      let record = JSON.stringify({ context, messages });
      while (Buffer.byteLength(record, 'utf8') > maxChatBytes && messages.length > 2) {
        messages.splice(0, 2);
        record = JSON.stringify({ context, messages });
      }
      writeScopedFile(file, record, scope.profile, { label: 'workbench side chat' });
      send({ type: 'done', messages });
    } catch (reason) {
      send({ type: 'error', message: reason.message });
    } finally {
      running.delete(file);
      if (!res.destroyed) res.end();
    }
  }

  return async function surface(req, res, url) {
    if (!url.pathname.startsWith(prefix + '/')) return false;
    const route = url.pathname.slice(prefix.length);
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
      if (req.headers['x-cortex-workbench'] !== '1') throw error('工作区请求缺少应用授权', 403);
      const body = ['POST', 'PATCH'].includes(req.method) ? await readBody(req) : {};
      if (body.__invalidJson) throw error('无效的工作区请求');
      const scope = resolveScope(req, url, body);
      if (route === '/files' && req.method === 'GET') {
        json(res, await searchWorkbenchFiles(scope.cwd, url.searchParams.get('q') || '', { signal: controller.signal }));
      } else if (route === '/pages' && req.method === 'POST') {
        json(res, await createWorkbenchPage(scope.cwd, body.title), 201);
      } else if (route === '/pages' && req.method === 'GET') {
        json(res, await readWorkbenchPage(scope.cwd, url.searchParams.get('path') || ''));
      } else if (route === '/pages' && req.method === 'PATCH') {
        json(res, await saveWorkbenchPage(scope.cwd, body.path, { content: body.content, revision: body.revision }));
      } else if (route === '/side-chat') {
        await sideChat(req, res, scope, url.searchParams.get('id'), body, controller.signal);
      } else {
        throw error('找不到这个工作台功能', 404);
      }
    } catch (reason) {
      if (!res.destroyed && !res.headersSent) json(res, { error: reason.message }, reason.status || 400);
    }
    return true;
  };
}
