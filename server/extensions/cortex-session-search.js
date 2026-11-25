/**
 * Cortex session_search extension.
 *
 * Exposes a read-only tool over the Core session-search HTTP endpoint
 * (POST /api/sessions/search). The Core owns the SQLite FTS5 index; this file
 * only formats the request/response and never writes or calls a model.
 *
 * Visibility/caps live in server/session-search.mjs:
 *   - hidden sources: subagent / kanban / tool
 *   - cron is searchable but demoted below interactive sessions
 *   - reads cap each message at 2000 chars and 50 messages
 *
 * Shape adapted from Hermes Agent's session_search tool (MIT,
 * https://github.com/NousResearch/hermes-agent); implementation is Cortex-native.
 */
import { Type } from 'typebox';

const DEFAULT_BASE_URL = 'http://127.0.0.1:8765';
const REQUEST_TIMEOUT_MS = 15000;
const TEXT_CAP = 50000;

function requestSignal(signal) {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  if (signal && typeof AbortSignal.any === 'function') {
    return AbortSignal.any([signal, timeout]);
  }
  return signal || timeout;
}

function baseUrl() {
  const configured = process.env.CORTEX_SESSION_SEARCH_URL || DEFAULT_BASE_URL;
  return String(configured).replace(/\/+$/, '');
}

function formatSearch(data) {
  const hits = Array.isArray(data.hits) ? data.hits : [];
  const query = data.query || '';
  if (hits.length === 0) {
    return `No stored messages matched "${query}". Try broader terms or call session_search with no query to browse recent sessions.`;
  }
  const lines = [`Found ${hits.length} matching message(s) for "${query}":`];
  hits.forEach((hit, index) => {
    const title = hit.title || '(untitled session)';
    const when = hit.createdAtIso ? ` · ${hit.createdAtIso}` : '';
    lines.push(
      `${index + 1}. [${hit.role || 'message'}] ${title} (session_id="${hit.sessionId}", message_id=${hit.messageId}${when})`
    );
    lines.push(`   ${String(hit.snippet || '').replace(/\s+/g, ' ').trim() || '(no snippet)'}`);
  });
  lines.push(
    '',
    'Read around a hit with session_search(session_id="...", around_message_id=<message_id>).'
  );
  return lines.join('\n');
}

function formatRead(data) {
  const session = data.session || {};
  const messages = Array.isArray(data.messages) ? data.messages : [];
  const title = session.title || '(untitled session)';
  const total = data.messagesTotal ?? session.messageCount ?? messages.length;
  const lines = [
    `Session: ${title} (session_id="${session.id}", source=${session.source || 'interactive'}, ${messages.length}/${total} messages)`,
  ];
  if (session.workspace) lines.push(`Workspace: ${session.workspace}`);
  if (data.mode === 'scroll' && data.aroundMessageId) {
    lines.push(`Scrolled around message_id=${data.aroundMessageId}.`);
  }
  if (messages.length === 0) {
    lines.push('(no messages indexed for this session)');
    return lines.join('\n');
  }
  for (const message of messages) {
    const truncated = message.contentTruncated
      ? ` [truncated from ${message.originalContentChars} chars]`
      : '';
    const anchor = message.anchor ? ' (anchor)' : '';
    lines.push(
      `\n[${message.role || 'message'} message_id=${message.messageId}${anchor}${truncated}]`
    );
    lines.push(String(message.content || ''));
  }
  if (data.message) lines.push(`\n${data.message}`);
  return lines.join('\n');
}

function formatBrowse(data) {
  const sessions = Array.isArray(data.sessions) ? data.sessions : [];
  if (sessions.length === 0) return 'No recent sessions are indexed yet.';
  const lines = [`Recent sessions (${sessions.length}):`];
  sessions.forEach((session, index) => {
    const when = session.updatedAtIso ? ` · ${session.updatedAtIso}` : '';
    lines.push(
      `${index + 1}. ${session.title || '(untitled session)'} — session_id="${session.id}" — ${session.source || 'interactive'}${when} — ${session.messageCount ?? 0} messages`
    );
    if (session.preview) lines.push(`   ${String(session.preview).replace(/\s+/g, ' ')}`);
  });
  lines.push('', 'Search with query="...", or read with session_id="...".');
  return lines.join('\n');
}

function formatResult(data) {
  if (data.mode === 'discover') return formatSearch(data);
  if (data.mode === 'browse') return formatBrowse(data);
  return formatRead(data);
}

async function callCore(payload, signal) {
  const url = `${baseUrl()}/api/sessions/search`;
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cortex-Tool-Token': process.env.CORTEX_INTERNAL_TOOL_TOKEN || '' },
      body: JSON.stringify(payload),
      signal: requestSignal(signal),
    });
  } catch (error) {
    if (error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
      throw new Error(`request to ${url} timed out after ${REQUEST_TIMEOUT_MS}ms`);
    }
    throw new Error(
      `cannot reach Cortex core at ${url} (${error && error.message ? error.message : String(error)}). ` +
        'The core may be starting, or the session index is unavailable in this build.'
    );
  }

  const text = await response.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(
      `Cortex core returned HTTP ${response.status} with a non-JSON body: ${text.slice(0, 300)}`
    );
  }
  if (!response.ok) {
    const detail =
      typeof data.error === 'string'
        ? data.error
        : (data.error && data.error.message) || data.message || text.slice(0, 300);
    throw new Error(`Cortex core returned HTTP ${response.status}: ${detail}`);
  }
  if (data && data.success === false) {
    const code = data.error && data.error.code ? data.error.code : 'SESSION_SEARCH_ERROR';
    const message = data.error && data.error.message ? data.error.message : 'session search failed';
    const error = new Error(`${code}: ${message}`);
    error.details = data;
    throw error;
  }
  return data;
}

export default function (bridge) {
  bridge.registerTool({
    name: 'session_search',
    label: 'Session Search',
    description:
      'Read-only. Search and read past Cortex sessions. No LLM: returns actual stored messages. ' +
      'Call with query to find messages, session_id to read a session (optionally around_message_id to scroll around a hit), ' +
      'or no arguments to browse recent sessions. Use this to recover decisions, commands, errors, or context from earlier sessions.',
    parameters: Type.Object({
      query: Type.Optional(
        Type.String({
          description:
            'Search terms. Supports FTS syntax (phrases, OR, NOT, prefix*) when valid; special characters are handled safely. Omit to browse.',
        })
      ),
      session_id: Type.Optional(
        Type.String({
          description:
            'Session id returned by a previous search/browse. Reads that session instead of searching.',
        })
      ),
      around_message_id: Type.Optional(
        Type.Integer({
          description:
            'With session_id: return messages around this message_id (from a search hit) instead of the head/tail.',
        })
      ),
      limit: Type.Optional(
        Type.Integer({
          description:
            'Maximum hits (default 10, max 50) or, when reading a session, maximum messages to return (default 20+10 head/tail, max 50).',
        })
      ),
    }),
    async execute(toolCallId, params, signal) {
      params = params || {};
      const payload = {};
      // Search the profile that owns this engine, never another profile's index.
      if (process.env.CORTEX_PROFILE) payload.profile = process.env.CORTEX_PROFILE;
      const query = typeof params.query === 'string' ? params.query.trim() : '';
      const sessionId = typeof params.session_id === 'string' ? params.session_id.trim() : '';
      if (query) payload.query = query;
      if (sessionId) payload.session_id = sessionId;
      if (params.around_message_id !== undefined && params.around_message_id !== null) {
        payload.around_message_id = params.around_message_id;
      }
      if (params.limit !== undefined && params.limit !== null) payload.limit = params.limit;

      try {
        const data = await callCore(payload, signal);
        const text = formatResult(data);
        return {
          content: [{ type: 'text', text: text.slice(0, TEXT_CAP) }],
          details: data,
        };
      } catch (error) {
        const details = error && error.details ? error.details : {
          success: false,
          error: { code: 'SESSION_SEARCH_UNAVAILABLE', message: error.message },
        };
        return {
          content: [
            {
              type: 'text',
              text: `session_search failed: ${error && error.message ? error.message : String(error)}`,
            },
          ],
          details,
        };
      }
    },
  });
}
