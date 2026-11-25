/**
 * Cortex Kanban worker tools.
 *
 * Only registers when the engine is a Kanban worker (CORTEX_KANBAN_TASK or
 * CORTEX_SESSION_SOURCE=kanban), so normal chat sessions do not get board tools.
 * The tools call Cortex Core's /api/kanban endpoints; the owner token is the
 * claim lock issued by the dispatcher, which fences complete/block/review.
 *
 * Behavior is adapted from Hermes Agent's kanban tool surface (MIT); this is a
 * Cortex-native HTTP client, not a copy of the Python implementation.
 */
import { Type } from 'typebox';

const DEFAULT_BASE_URL = 'http://127.0.0.1:8765';

function baseUrl() {
  return String(process.env.CORTEX_SESSION_SEARCH_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
}

function profileId() {
  return process.env.CORTEX_PROFILE || 'default';
}

function taskId() {
  return process.env.CORTEX_KANBAN_TASK || '';
}

function owner() {
  return process.env.CORTEX_KANBAN_CLAIM_LOCK || '';
}

async function callCore(pathname, { method = 'GET', body = null, signal } = {}) {
  const url = `${baseUrl()}${pathname}`;
  const response = await fetch(url, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), 'X-Cortex-Tool-Token': process.env.CORTEX_INTERNAL_TOOL_TOKEN || '' },
    body: body ? JSON.stringify(body) : undefined,
    signal,
  });
  const text = await response.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`Kanban core returned HTTP ${response.status} with non-JSON body: ${text.slice(0, 300)}`);
  }
  if (!response.ok) {
    throw new Error(
      `Kanban core HTTP ${response.status}: ${data.error || data.message || text.slice(0, 300)}`
    );
  }
  return data;
}

function taskPath(task, suffix = '') {
  return `/api/kanban/tasks/${encodeURIComponent(task)}${suffix}`;
}

function formatTask(data) {
  const task = data.task || data;
  if (!task || !task.id) return JSON.stringify(data, null, 2);
  return [
    `Task ${task.id}: ${task.title || '(untitled)'}`,
    `status=${task.status} assignee=${task.assignee || '(none)'} priority=${task.priority ?? 0}`,
    `workspace=${task.workspace_kind || 'scratch'}${task.workspace_path ? ` ${task.workspace_path}` : ''}`,
    task.block_kind ? `block_kind=${task.block_kind}` : '',
    task.consecutive_failures ? `failures=${task.consecutive_failures}` : '',
    task.body ? `\n${task.body}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

export default function (bridge) {
  const inKanban = Boolean(taskId()) || process.env.CORTEX_SESSION_SOURCE === 'kanban';
  if (!inKanban) return;

  bridge.registerTool({
    name: 'kanban_show',
    label: 'Kanban Show',
    description: 'Read the current Kanban card (or another card on this profile board). Read-only.',
    parameters: Type.Object({
      task_id: Type.Optional(Type.String({ description: 'Card id; defaults to the current card.' })),
    }),
    async execute(_id, params = {}, signal) {
      const id = params.task_id || taskId();
      if (!id) throw new Error('No current Kanban task.');
      const data = await callCore(
        `${taskPath(id)}?profile=${encodeURIComponent(profileId())}`,
        { signal }
      );
      return { content: [{ type: 'text', text: formatTask(data) }], details: data };
    },
  });

  bridge.registerTool({
    name: 'kanban_comment',
    label: 'Kanban Comment',
    description: 'Append a comment to the current Kanban card. Use for progress, evidence, and blockers.',
    parameters: Type.Object({
      body: Type.String({ description: 'Comment text.' }),
    }),
    async execute(_id, params = {}, signal) {
      const id = taskId();
      if (!id) throw new Error('No current Kanban task.');
      const data = await callCore(taskPath(id, '/comment'), {
        method: 'POST',
        body: {
          profile: profileId(),
          author: `kanban:${profileId()}`,
          body: String(params.body || ''),
          owner: owner(),
        },
        signal,
      });
      return { content: [{ type: 'text', text: `Comment added to ${id}.` }], details: data };
    },
  });

  bridge.registerTool({
    name: 'kanban_heartbeat',
    label: 'Kanban Heartbeat',
    description: 'Extend the current card claim lease while long work is still running.',
    parameters: Type.Object({
      ttl_ms: Type.Optional(Type.Integer({ description: 'Lease duration; default 15 minutes.' })),
    }),
    async execute(_id, params = {}, signal) {
      const id = taskId();
      if (!id) throw new Error('No current Kanban task.');
      const data = await callCore(taskPath(id, '/heartbeat'), {
        method: 'POST',
        body: { profile: profileId(), owner: owner(), ttlMs: params.ttl_ms },
        signal,
      });
      return { content: [{ type: 'text', text: `Heartbeat recorded for ${id}.` }], details: data };
    },
  });

  bridge.registerTool({
    name: 'kanban_request_review',
    label: 'Kanban Request Review',
    description: 'Hand the current card to review with a summary of the work and evidence.',
    parameters: Type.Object({
      summary: Type.String({ description: 'What was done and how it was verified.' }),
    }),
    async execute(_id, params = {}, signal) {
      const id = taskId();
      if (!id) throw new Error('No current Kanban task.');
      const data = await callCore(taskPath(id, '/review'), {
        method: 'POST',
        body: {
          profile: profileId(),
          summary: String(params.summary || ''),
          owner: owner(),
        },
        signal,
      });
      return { content: [{ type: 'text', text: `Review requested for ${id}.` }], details: data };
    },
  });

  bridge.registerTool({
    name: 'kanban_complete',
    label: 'Kanban Complete',
    description: 'Mark the current card complete with a summary/result. Only do this when the work and evidence are real.',
    parameters: Type.Object({
      summary: Type.String({ description: 'Completion summary.' }),
      result: Type.Optional(Type.String({ description: 'Evidence, paths, command output, or result text.' })),
    }),
    async execute(_id, params = {}, signal) {
      const id = taskId();
      if (!id) throw new Error('No current Kanban task.');
      const data = await callCore(taskPath(id, '/complete'), {
        method: 'POST',
        body: {
          profile: profileId(),
          owner: owner(),
          summary: String(params.summary || ''),
          result: params.result ? String(params.result) : null,
        },
        signal,
      });
      return { content: [{ type: 'text', text: `Completion recorded for ${id}.` }], details: data };
    },
  });

  bridge.registerTool({
    name: 'kanban_block',
    label: 'Kanban Block',
    description: 'Block the current card with a concrete reason and kind.',
    parameters: Type.Object({
      reason: Type.String({ description: 'Why the card cannot proceed.' }),
      kind: Type.Optional(
        Type.String({
          description: 'block kind: needs_input | dependency | transient | policy',
        })
      ),
    }),
    async execute(_id, params = {}, signal) {
      const id = taskId();
      if (!id) throw new Error('No current Kanban task.');
      const data = await callCore(taskPath(id, '/block'), {
        method: 'POST',
        body: {
          profile: profileId(),
          owner: owner(),
          reason: String(params.reason || ''),
          kind: params.kind || null,
        },
        signal,
      });
      return { content: [{ type: 'text', text: `Blocked ${id}.` }], details: data };
    },
  });

  bridge.registerTool({
    name: 'kanban_list',
    label: 'Kanban List',
    description: 'List cards on the current profile board. Read-only.',
    parameters: Type.Object({
      status: Type.Optional(Type.String()),
      limit: Type.Optional(Type.Integer()),
    }),
    async execute(_id, params = {}, signal) {
      const query = new URLSearchParams({ profile: profileId() });
      if (params.status) query.set('status', String(params.status));
      if (params.limit) query.set('limit', String(params.limit));
      const data = await callCore(`/api/kanban/tasks?${query.toString()}`, { signal });
      const tasks = Array.isArray(data.tasks) ? data.tasks : [];
      const text = tasks
        .map((task) => `${task.id} [${task.status}] ${task.title}`)
        .join('\n');
      return { content: [{ type: 'text', text: text || 'No cards.' }], details: data };
    },
  });
}
