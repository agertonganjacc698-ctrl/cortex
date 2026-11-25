import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertWritableTarget, writeScopedFile } from './profile-scope.mjs';
import { scanRoomTextForSecrets } from './bot-rooms.mjs';

function problem(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function checkedText(value, max, label) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > max) throw problem(`请输入不超过 ${max} 字的${label}`);
  if (scanRoomTextForSecrets(text).length) throw problem(`${label}含有凭据，请先移除`);
  return text;
}

function publicText(value, max) {
  const text = String(value || '').slice(0, max);
  return scanRoomTextForSecrets(text).length ? '结果包含凭据，已从群聊隐藏。' : text;
}

function taskFile(owner, room) {
  if (!/^[a-zA-Z0-9._-]{1,100}$/.test(room.id) || ['.', '..'].includes(room.id)) throw problem('群聊标识无效');
  return assertWritableTarget(path.join(owner.stateDir, 'bot-room-tasks', room.id + '.json'), owner, 'group tasks');
}

function load(owner, room) {
  const target = taskFile(owner, room);
  try {
    if (fs.lstatSync(target).isSymbolicLink()) throw problem('群任务记录不可读取', 409);
    const value = JSON.parse(fs.readFileSync(target, 'utf8'));
    if (!Array.isArray(value)) throw problem('群任务记录格式无效', 409);
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export function createRoomTaskManager({ execute, publish, checkAssignment }) {
  const active = new Map();
  const workspaces = new Set();
  const keyOf = (owner, room, id) => JSON.stringify([owner.id, room.id, id]);
  function save(owner, room, tasks) {
    writeScopedFile(taskFile(owner, room), JSON.stringify(tasks), owner, { label: 'group tasks' });
  }
  function list(owner, room) {
    const tasks = load(owner, room);
    const interrupted = tasks.filter((task) => task.status === 'running' && !active.has(keyOf(owner, room, task.id)));
    for (const task of interrupted) {
      task.status = 'failed';
      task.error = 'Cortex 已重启，可重新执行此任务。';
    }
    if (interrupted.length) save(owner, room, tasks);
    return tasks;
  }
  function get(owner, room, id) {
    const task = list(owner, room).find((item) => item.id === id);
    if (!task) throw problem('当前群聊找不到此任务', 404);
    return task;
  }
  function update(owner, room, id, fields) {
    const tasks = load(owner, room);
    const task = tasks.find((entry) => entry.id === id);
    if (!task) return;
    Object.assign(task, fields, { updatedAt: Date.now() });
    save(owner, room, tasks);
    return task;
  }
  function create(owner, room, body) {
    const tasks = list(owner, room);
    if (tasks.length >= 100) throw problem('此群的任务记录已达到上限', 409);
    if (!['delegate', 'image'].includes(body.kind)) throw problem('请选择任务类型');
    if (room.leaderId && !room.workspacePath) throw problem('请先在群设置中绑定项目。', 409);
    const workspace = room.workspacePath || body.workspacePath;
    let cwd;
    try {
      if (typeof workspace !== 'string' || !path.isAbsolute(workspace)) throw new Error();
      cwd = fs.realpathSync(workspace);
      if (!fs.statSync(cwd).isDirectory()) throw new Error();
      if (room.workspacePath && cwd !== room.workspacePath) throw new Error();
    } catch { throw problem('请选择有效的项目目录'); }
    const task = {
      id: randomUUID(), kind: body.kind, title: checkedText(body.title, 100, '任务标题'),
      prompt: checkedText(body.prompt, 8000, '任务说明'), cwd, status: 'pending',
      projectName: path.basename(cwd), createdAt: Date.now(), updatedAt: Date.now(),
      ...(room.members.includes(body.suggestedBotId) ? { botId: body.suggestedBotId } : {}),
    };
    save(owner, room, [task, ...tasks]);
    return task;
  }
  function emit(owner, room, task, event) {
    try { publish(owner, room, task, event); } catch { /* The task record is authoritative. */ }
  }
  function start(owner, room, body) {
    const task = get(owner, room, body.id);
    if (!['pending', 'failed', 'cancelled', 'returned'].includes(task.status)) throw problem('此任务当前不能执行', 409);
    if (!room.members.includes(body.botId)) throw problem('请选择当前群聊的成员');
    if (room.leaderId && !room.workspacePath) throw problem('请先在群设置中绑定项目。', 409);
    if (active.size >= 8) throw problem('正在执行的群任务已达到上限', 409);
    if (task.kind === 'delegate' && workspaces.has(task.cwd)) throw problem('此项目已有群任务在执行', 409);
    if (room.workspacePath && task.cwd !== room.workspacePath) {
      throw problem('群聊项目已变更，请在当前项目新建此任务。', 409);
    }
    const assignment = checkAssignment(task, body, owner, room);
    const key = keyOf(owner, room, task.id);
    const controller = new AbortController();
    const current = update(owner, room, task.id, {
      ...assignment, attempt: randomUUID(), status: 'running', output: '', error: '', changedFiles: [], image: null, review: '',
    });
    active.set(key, { ownerId: owner.id, roomId: room.id, controller });
    if (task.kind === 'delegate') workspaces.add(task.cwd);
    emit(owner, room, current, 'started');
    let lastUpdate = 0;
    void (async () => {
      try {
        const result = await execute(current, {
          signal: controller.signal,
          onUpdate(progress) {
            if (Date.now() - lastUpdate < 1200) return;
            lastUpdate = Date.now();
            update(owner, room, current.id, { output: publicText(progress, 8000) });
          },
        });
        const next = update(owner, room, current.id, {
          status: controller.signal.aborted ? 'cancelled' : 'review',
          output: publicText(result?.output, 12000), image: result?.image ?? null,
          changedFiles: result?.changedFiles || [],
        });
        emit(owner, room, next, next.status);
      } catch (error) {
        try {
          const next = update(owner, room, current.id, {
            status: controller.signal.aborted ? 'cancelled' : 'failed',
            error: publicText(error.message, 600),
          });
          emit(owner, room, next, next.status);
        } catch {
          // If disk writes fail, the next read recovers the interrupted run.
        }
      } finally {
        active.delete(key);
        if (task.kind === 'delegate') workspaces.delete(task.cwd);
      }
    })();
    return current;
  }
  return {
    list, get, create, start,
    hasRunning: () => active.size > 0,
    hasActive(owner, room) {
      return [...active.values()].some((run) => run.ownerId === owner.id && run.roomId === room.id);
    },
    cancelRoom(owner, room) {
      for (const run of active.values()) {
        if (run.ownerId === owner.id && run.roomId === room.id) run.controller.abort();
      }
    },
    cancel(owner, room, id) {
      const task = get(owner, room, id);
      active.get(keyOf(owner, room, id))?.controller.abort();
      return task;
    },
    review(owner, room, body) {
      const task = get(owner, room, body.id);
      if (task.status !== 'review' || typeof body.accepted !== 'boolean') throw problem('此任务当前不能验收', 409);
      const next = update(owner, room, task.id, {
        status: body.accepted ? 'completed' : 'returned', review: publicText(body.note, 500),
      });
      emit(owner, room, next, next.status);
      return next;
    },
  };
}
