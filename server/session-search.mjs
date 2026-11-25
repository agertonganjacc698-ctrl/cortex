/**
 * SessionSearch — read-only SQLite FTS5 index over Cortex conversation history.
 *
 * Sources:
 *   - conversations.json (the UI/desktop chat history)
 *   - <sessionsDir>/*.jsonl (engine session transcripts)
 *
 * Shape, caps and visibility rules are adapted from Hermes Agent's
 * tools/session_search_tool.py (MIT, https://github.com/NousResearch/hermes-agent):
 * hidden sources = kanban/subagent/tool; cron is searchable but demoted below
 * interactive sessions; reads cap each message at 2000 chars; discovery results
 * are de-duplicated by session lineage. The Python implementation was not copied;
 * the behavior is reimplemented for Cortex's Node + JSONL/conversations.json
 * formats.
 *
 * The module is intentionally standalone: it does not import cortex-core.mjs and
 * it never talks to a model. Every public method returns a structured result and
 * never throws into the caller (DB corruption/lock errors become
 * `{ success: false, error: { code, message } }`).
 */
import fs from 'node:fs';
import { readJsonState } from './json-state-io.mjs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { DatabaseSync } from 'node:sqlite';

export const HIDDEN_SOURCES = Object.freeze(['subagent', 'kanban', 'tool']);
export const DEMOTED_SOURCES = Object.freeze(['cron']);

export const DEFAULT_SEARCH_LIMIT = 10;
export const MAX_SEARCH_LIMIT = 50;
export const READ_MAX_CONTENT = 2000;
export const MAX_READ_MESSAGES = 50;

const HIDDEN_SET = new Set(HIDDEN_SOURCES);
const DEMOTED_SET = new Set(DEMOTED_SOURCES);
const KNOWN_SOURCES = new Set(['interactive', 'subagent', 'kanban', 'tool', 'cron']);

// Searchable message roles. Tool results are indexed with a 4000-char storage
// cap but ranked below user/assistant/compaction rows so archived command output
// cannot starve conversation recall. System prompts are never indexed.
const SEARCHABLE_ROLES = Object.freeze([
  'user',
  'assistant',
  'custom',
  'compaction',
  'branch_summary',
  'context_edit',
  'toolResult',
]);

const SCAN_LIMIT = 300;
const MAX_INDEX_CONTENT = 8000;
const MAX_TOOL_INDEX_CONTENT = 4000;
const DEFAULT_HEAD = 20;
const DEFAULT_TAIL = 10;
const DEFAULT_AROUND_WINDOW = 10;
const MAX_AROUND_WINDOW = 20;
const MAX_HEADER_SCAN_BYTES = 1024 * 1024;
const CONVERSATIONS_TOTAL_CAP = 500;

const FTS_SNIPPET_TOKEN_LIMIT = 24;
const FTS_HIGHLIGHT_START = '>>>';
const FTS_HIGHLIGHT_END = '<<<';

class SessionSearchError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'SessionSearchError';
    this.code = code;
    this.details = details;
  }
}

function errorResult(code, message, details = undefined) {
  const error = { code, message };
  if (details !== undefined) error.details = details;
  return { success: false, error };
}

function clampInt(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(num)));
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function workspaceFromObject(obj) {
  if (!isPlainObject(obj)) return null;
  const direct =
    nonEmptyString(obj.workspacePath) ||
    nonEmptyString(obj.cwd) ||
    nonEmptyString(obj.rootDir) ||
    nonEmptyString(obj.folderPath) ||
    nonEmptyString(obj.projectPath);
  if (direct) return direct;
  if (typeof obj.workspace === 'string') return nonEmptyString(obj.workspace);
  if (isPlainObject(obj.workspace)) {
    return (
      nonEmptyString(obj.workspace.path) ||
      nonEmptyString(obj.workspace.rootDir) ||
      nonEmptyString(obj.workspace.folderPath) ||
      null
    );
  }
  return null;
}

function toEpochMs(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value <= 0) return fallback;
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return fallback;
    if (/^\d+(?:\.\d+)?$/.test(text)) {
      const num = Number(text);
      if (!Number.isFinite(num) || num <= 0) return fallback;
      return num < 1e12 ? Math.round(num * 1000) : Math.round(num);
    }
    const parsed = Date.parse(text);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return fallback;
}

function isoOrNull(ms) {
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}

function normalizeRole(role) {
  const value = String(role || '').trim().toLowerCase();
  if (!value) return '';
  if (value === 'toolresult' || value === 'tool_result' || value === 'tool') return 'toolResult';
  if (value === 'hookmessage' || value === 'custom_message') return 'custom';
  return value;
}

function normalizeSource(source) {
  const value = String(source || '').trim().toLowerCase();
  if (!value) return null;
  if (['interactive', 'chat', 'ui', 'user', 'desktop', 'cli', 'code'].includes(value)) return 'interactive';
  if (['subagent', 'sub-agent', 'delegate', 'delegation'].includes(value)) return 'subagent';
  if (['kanban', 'board'].includes(value)) return 'kanban';
  if (['tool', 'integration', 'mcp'].includes(value)) return 'tool';
  if (['cron', 'scheduled', 'schedule', 'automation'].includes(value)) return 'cron';
  return value;
}

function detectSourceFromObject(obj) {
  if (!isPlainObject(obj)) return null;
  // Only accept the source values this module knows how to treat specially.
  // An unrelated UI badge (e.g. "beta") must not override a real engine source.
  const candidates = [
    obj.source,
    obj.sessionSource,
    obj.session_source,
    obj.origin,
    obj.badge,
    obj.metadata && obj.metadata.source,
    obj.meta && obj.meta.source,
  ];
  for (const candidate of candidates) {
    const normalized = normalizeSource(candidate);
    if (normalized && KNOWN_SOURCES.has(normalized)) return normalized;
  }
  return null;
}

function detectSourceFromFile(filePath) {
  const base = path.basename(filePath);
  const match = /^(subagent|kanban|tool|cron)[-_.]/i.exec(base);
  return match ? normalizeSource(match[1]) : null;
}

function stringifyLimited(value, max = 1000) {
  if (value === null || value === undefined) return '';
  try {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    if (typeof text !== 'string') return '';
    return text.length > max ? `${text.slice(0, max)}…` : text;
  } catch {
    return '';
  }
}

function textFromContent(content, { includeToolCalls = false } = {}) {
  if (content === null || content === undefined) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const part of content) {
      if (typeof part === 'string') {
        parts.push(part);
        continue;
      }
      if (!isPlainObject(part)) continue;
      if (typeof part.text === 'string') {
        parts.push(part.text);
        continue;
      }
      if (
        includeToolCalls &&
        (part.type === 'toolCall' || part.type === 'tool_call' || part.type === 'tool_use')
      ) {
        const name = part.name || part.toolName || (part.function && part.function.name) || 'unknown';
        const args =
          part.arguments !== undefined
            ? part.arguments
            : part.args !== undefined
              ? part.args
              : part.input !== undefined
                ? part.input
                : part.function && part.function.arguments;
        parts.push(`[tool ${name}] ${stringifyLimited(args, 1000)}`);
      }
    }
    return parts.join('\n');
  }
  if (isPlainObject(content)) {
    if (typeof content.text === 'string') return content.text;
    return stringifyLimited(content, 1000);
  }
  return String(content);
}

function renderedMessageText(message) {
  if (!isPlainObject(message)) return '';
  const role = normalizeRole(message.role);
  if (role === 'system') return '';
  let text = textFromContent(message.content);
  if (Array.isArray(message.toolCalls) && message.toolCalls.length > 0) {
    const calls = [];
    for (const call of message.toolCalls.slice(0, 20)) {
      if (!isPlainObject(call)) continue;
      const name = call.name || (call.function && call.function.name) || 'tool';
      const detail =
        call.command !== undefined
          ? String(call.command)
          : stringifyLimited(
              call.args !== undefined
                ? call.args
                : call.arguments !== undefined
                  ? call.arguments
                  : call.function && call.function.arguments,
              1000
            );
      calls.push(
        `[tool ${name}]${detail ? ` ${detail}` : ''}${
          call.output !== undefined ? `\n${stringifyLimited(call.output, 1000)}` : ''
        }`
      );
    }
    if (calls.length > 0) text = text ? `${text}\n${calls.join('\n')}` : calls.join('\n');
  }
  return text;
}

function runtimeMessageText(message) {
  if (!isPlainObject(message)) return '';
  const role = normalizeRole(message.role);
  if (role === 'system') return '';
  let text = textFromContent(message.content, { includeToolCalls: role === 'assistant' });
  if (role === 'toolResult' && !text.trim() && message.toolName) {
    text = `[tool ${message.toolName}]`;
  }
  return text;
}

function capStoredContent(text, role) {
  if (typeof text !== 'string') return '';
  const cleaned = text.replace(/\u0000/g, '');
  if (!cleaned.trim()) return '';
  const max = role === 'toolResult' ? MAX_TOOL_INDEX_CONTENT : MAX_INDEX_CONTENT;
  if (cleaned.length <= max) return cleaned;
  const marker = '\n…[truncated]';
  return cleaned.slice(0, Math.max(0, max - marker.length)) + marker;
}

function truncateForRead(content, max = READ_MAX_CONTENT) {
  if (typeof content !== 'string' || content.length === 0) {
    return { content: typeof content === 'string' ? content : '', contentTruncated: false };
  }
  if (content.length <= max) return { content, contentTruncated: false };
  return {
    content: content.slice(0, max),
    contentTruncated: true,
    originalContentChars: content.length,
  };
}

function meaningfulTitle(title) {
  const value = nonEmptyString(title);
  if (!value) return null;
  if (/^(新对话|新会话|新的对话|新建对话|new chat|new conversation|untitled|untitled chat)$/i.test(value)) {
    return null;
  }
  return value;
}

function compactTitle(text, max = 80) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  if (!value) return null;
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

export function sanitizeFtsQuery(query) {
  const tokens = String(query || '').match(/[\p{L}\p{N}_]+/gu) || [];
  return tokens.map((token) => `"${token.replace(/"/g, '""')}"`).join(' ');
}

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, (char) => `\\${char}`);
}

function makeSubstringSnippet(content, query) {
  if (!content) return '';
  const probes = [];
  const raw = String(query || '').trim();
  if (raw) probes.push(raw);
  const tokens = String(query || '').match(/[\p{L}\p{N}_]+/gu) || [];
  if (tokens.length > 0) probes.push(tokens[0]);
  let position = -1;
  let probe = '';
  const lowered = content.toLowerCase();
  for (const candidate of probes) {
    if (!candidate) continue;
    position = lowered.indexOf(candidate.toLowerCase());
    if (position >= 0) {
      probe = candidate;
      break;
    }
  }
  if (position < 0) return content.slice(0, 240);
  const start = Math.max(0, position - 100);
  const end = Math.min(content.length, position + probe.length + 200);
  let window = content.slice(start, end);
  const relative = position - start;
  window = `${window.slice(0, relative)}${FTS_HIGHLIGHT_START}${window.slice(
    relative,
    relative + probe.length
  )}${FTS_HIGHLIGHT_END}${window.slice(relative + probe.length)}`;
  return `${start > 0 ? '…' : ''}${window}${end < content.length ? '…' : ''}`;
}

function parseTimeBound(value, label) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value <= 0 ? null : value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  const text = String(value).trim();
  if (!text) return null;
  const relative = /^(\d+)\s*(h|d|w)$/i.exec(text);
  if (relative) {
    const unit = relative[2].toLowerCase();
    const seconds = unit === 'h' ? 3600 : unit === 'd' ? 86400 : 604800;
    return Date.now() - Number(relative[1]) * seconds * 1000;
  }
  const parsed = Date.parse(text);
  if (Number.isNaN(parsed)) {
    throw new SessionSearchError(
      'INVALID_ARGUMENT',
      `invalid ${label} time bound: ${JSON.stringify(value)} (expected epoch ms, ISO date/datetime, or 7d/24h/2w)`
    );
  }
  return parsed;
}

function parseJsonFile(filePath) {
  try {
    return { ok: true, value: JSON.parse(fs.readFileSync(filePath, 'utf8')) };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

function readJsonlHeader(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const decoder = new StringDecoder('utf8');
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let pending = '';
    let scanned = 0;
    const parseLine = (line) => {
      const text = line.replace(/^﻿/, '').trim();
      if (!text) return undefined;
      try {
        const header = JSON.parse(text);
        return header &&
          header.type === 'session' &&
          typeof header.id === 'string' &&
          header.id.trim()
          ? header
          : null;
      } catch {
        return null;
      }
    };
    while (scanned < MAX_HEADER_SCAN_BYTES) {
      const length = Math.min(buffer.length, MAX_HEADER_SCAN_BYTES - scanned);
      const read = fs.readSync(fd, buffer, 0, length, null);
      if (read === 0) break;
      scanned += read;
      pending += decoder.write(buffer.subarray(0, read));
      let newline = pending.indexOf('\n');
      while (newline !== -1) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        const result = parseLine(line);
        if (result) return result;
        newline = pending.indexOf('\n');
      }
    }
    pending += decoder.end();
    const result = parseLine(pending);
    return result === undefined ? null : result;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function compactJsonlEntry(entry) {
  if (entry.type === 'message' && isPlainObject(entry.message)) {
    const role = normalizeRole(entry.message.role);
    if (!role || role === 'system') return null;
    const text = capStoredContent(runtimeMessageText(entry.message), role);
    if (!text) return null;
    return {
      type: 'message',
      id: entry.id,
      timestamp: entry.timestamp,
      role,
      text,
      messageTimestamp: toEpochMs(entry.message.timestamp, null),
    };
  }
  if (entry.type === 'custom_message') {
    const text = capStoredContent(
      textFromContent(entry.content, { includeToolCalls: true }),
      'custom'
    );
    if (!text) return null;
    return { type: 'custom_message', id: entry.id, timestamp: entry.timestamp, text };
  }
  if (entry.type === 'compaction' && typeof entry.summary === 'string') {
    const text = capStoredContent(`[Compaction summary]\n${entry.summary}`, 'compaction');
    if (!text) return null;
    return { type: 'compaction', id: entry.id, timestamp: entry.timestamp, text };
  }
  if (entry.type === 'branch_summary' && typeof entry.summary === 'string') {
    const text = capStoredContent(`[Branch summary]\n${entry.summary}`, 'branch_summary');
    if (!text) return null;
    return { type: 'branch_summary', id: entry.id, timestamp: entry.timestamp, text };
  }
  if (entry.type === 'context_edit') {
    if (!entry.replacement || entry.replacement.content === undefined) return null;
    const text = capStoredContent(
      textFromContent(entry.replacement.content, { includeToolCalls: true }),
      'context_edit'
    );
    if (!text) return null;
    return { type: 'context_edit', id: entry.id, timestamp: entry.timestamp, text };
  }
  if (entry.type === 'session_info') {
    return {
      type: 'session_info',
      id: entry.id,
      timestamp: entry.timestamp,
      name: typeof entry.name === 'string' ? entry.name : null,
    };
  }
  return null;
}

function readJsonlSessionFile(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const decoder = new StringDecoder('utf8');
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    const entries = [];
    let header = null;
    let malformed = 0;
    let pending = '';
    const consume = (line) => {
      if (!line.trim()) return;
      const text = line.charCodeAt(0) === 0xfeff ? line.slice(1) : line;
      let entry;
      try {
        entry = JSON.parse(text);
      } catch {
        malformed += 1;
        return;
      }
      if (!isPlainObject(entry)) {
        malformed += 1;
        return;
      }
      if (!header) {
        if (entry.type === 'session' && typeof entry.id === 'string' && entry.id.trim()) {
          header = entry;
        } else {
          malformed += 1;
        }
        return;
      }
      const compact = compactJsonlEntry(entry);
      if (compact) entries.push(compact);
    };
    while (true) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      pending += decoder.write(buffer.subarray(0, read));
      let newline = pending.indexOf('\n');
      while (newline !== -1) {
        consume(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
        newline = pending.indexOf('\n');
      }
    }
    pending += decoder.end();
    consume(pending);
    if (!header) return null;
    return { file: filePath, header, entries, malformed };
  } catch (error) {
    return { file: filePath, header: null, entries: [], malformed: 0, error: error.message };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function listJsonlFiles(sessionsDir) {
  if (!sessionsDir) return [];
  try {
    if (!fs.statSync(sessionsDir).isDirectory()) return [];
    return fs
      .readdirSync(sessionsDir)
      .filter((file) => file.endsWith('.jsonl'))
      .sort()
      .map((file) => path.join(sessionsDir, file));
  } catch {
    return [];
  }
}

function sessionMapPath(conversationsPath) {
  return conversationsPath ? path.join(path.dirname(conversationsPath), 'session-map.json') : null;
}

function loadSessionMap(conversationsPath) {
  const map = new Map();
  const mapPath = sessionMapPath(conversationsPath);
  if (!mapPath) return map;
  const data = readJsonState(mapPath, { validate: isPlainObject, initial: () => ({}) });
  for (const [uiId, filePath] of Object.entries(data)) {
    if (typeof filePath !== 'string' || !uiId.trim()) continue;
    const baseDir = conversationsPath ? path.dirname(conversationsPath) : process.cwd();
    const resolved = path.isAbsolute(filePath)
      ? path.resolve(filePath)
      : path.resolve(baseDir, filePath);
    if (!map.has(resolved)) map.set(resolved, uiId.trim());
  }
  return map;
}

function parentIdFromPath(filePath) {
  if (typeof filePath !== 'string') return null;
  const base = path.basename(filePath);
  if (!base.endsWith('.jsonl')) return null;
  // Engine files are `<fileTimestamp>_<sessionId>.jsonl`; the timestamp never
  // contains an underscore, so split on the first one (session ids may).
  const underscore = base.indexOf('_');
  if (underscore < 0) return null;
  const id = base.slice(underscore + 1, -'.jsonl'.length);
  return id || null;
}

function normalizeConversationSession(raw) {
  if (!isPlainObject(raw)) return null;
  const id = nonEmptyString(raw.id);
  if (!id) return null;
  const detectedSource = detectSourceFromObject(raw);
  const updatedAt = toEpochMs(
    raw.updatedAt !== undefined ? raw.updatedAt : raw.lastUpdatedAt,
    null
  );
  const startCandidate = toEpochMs(
    raw.startedAt !== undefined
      ? raw.startedAt
      : raw.createdAt !== undefined
        ? raw.createdAt
        : raw.created !== undefined
          ? raw.created
          : raw.lastUpdatedAt,
    null
  );
  const workspace = workspaceFromObject(raw);

  const messages = [];
  const seen = new Set();
  const rawMessages = Array.isArray(raw.messages) ? raw.messages.slice(0, 20000) : [];
  rawMessages.forEach((message, index) => {
    if (!isPlainObject(message)) return;
    const role = normalizeRole(message.role);
    if (!role || role === 'system') return;
    const content = capStoredContent(renderedMessageText(message), role);
    if (!content) return;
    const entryId = nonEmptyString(message.id) || `${id}:m${index}`;
    const dedupeKey = `${entryId}|${role}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    messages.push({
      entryId,
      role,
      content,
      createdAt:
        toEpochMs(message.timestamp, null) ??
        toEpochMs(message.createdAt, null) ??
        updatedAt ??
        startCandidate ??
        0,
      sequence: index,
    });
  });

  const messageTimes = messages
    .map((message) => message.createdAt)
    .filter((time) => Number.isFinite(time) && time > 0);
  let startedAt = startCandidate;
  if (startedAt === null && messageTimes.length > 0) {
    startedAt = Math.min(...messageTimes);
  }
  let finalUpdatedAt = updatedAt;
  if (finalUpdatedAt === null && messageTimes.length > 0) {
    finalUpdatedAt = Math.max(...messageTimes);
  }
  if (finalUpdatedAt === null) finalUpdatedAt = startedAt;

  return {
    id,
    title: meaningfulTitle(raw.title),
    source: detectedSource || 'interactive',
    sourceExplicit: Boolean(detectedSource),
    parentId: nonEmptyString(raw.parentSessionId) || nonEmptyString(raw.parentSession) || null,
    workspace,
    startedAt,
    updatedAt: finalUpdatedAt,
    messages,
    fromConversations: true,
    fromJsonl: false,
  };
}

function normalizeEngineSession(parsed, pathToKey) {
  const { header, entries, file } = parsed;
  const id = nonEmptyString(header.id);
  if (!id) return null;
  const detectedSource = detectSourceFromObject(header) || detectSourceFromFile(file);
  const startedAt = toEpochMs(header.timestamp, null);
  const workspace = workspaceFromObject(header);
  let parentId = null;
  if (typeof header.parentSession === 'string' && header.parentSession.trim()) {
    const resolvedParent = path.resolve(header.parentSession);
    parentId = pathToKey.get(resolvedParent) || parentIdFromPath(header.parentSession);
  }

  const messages = [];
  const messageByEntryId = new Map();
  let sessionInfoName = null;
  let sequence = 0;
  const pushMessage = (entryId, role, content, createdAt) => {
    const capped = capStoredContent(content, role);
    if (!capped) return;
    const dedupeKey = `${entryId}|${role}`;
    const existing = messageByEntryId.get(dedupeKey);
    const row = {
      entryId,
      role,
      content: capped,
      createdAt: createdAt ?? startedAt ?? 0,
      sequence: sequence++,
    };
    if (existing) {
      // A resumed transcript may repeat an entry; keep the newest copy.
      Object.assign(existing, row);
      return;
    }
    messageByEntryId.set(dedupeKey, row);
    messages.push(row);
  };

  for (const entry of entries) {
    if (!isPlainObject(entry)) continue;
    const entryId =
      nonEmptyString(entry.id) || `${path.basename(file, '.jsonl')}:${sequence}:${entry.type || 'entry'}`;
    const createdAt = toEpochMs(entry.timestamp, null);
    if (entry.type === 'message') {
      pushMessage(
        entryId,
        entry.role,
        entry.text,
        entry.messageTimestamp ?? createdAt
      );
      continue;
    }
    if (entry.type === 'custom_message') {
      pushMessage(entryId, 'custom', entry.text, createdAt);
      continue;
    }
    if (entry.type === 'compaction') {
      pushMessage(entryId, 'compaction', entry.text, createdAt);
      continue;
    }
    if (entry.type === 'branch_summary') {
      pushMessage(entryId, 'branch_summary', entry.text, createdAt);
      continue;
    }
    if (entry.type === 'context_edit') {
      pushMessage(`${entryId}#context_edit`, 'context_edit', entry.text, createdAt);
      continue;
    }
    if (entry.type === 'session_info') {
      // SessionInfoEntry can clear a previous name (name: undefined).
      sessionInfoName = typeof entry.name === 'string' ? meaningfulTitle(entry.name) : null;
    }
  }

  const firstUser = messages.find((message) => message.role === 'user');
  const title =
    sessionInfoName ||
    compactTitle(firstUser ? firstUser.content : '') ||
    null;

  let updatedAt = startedAt;
  for (const message of messages) {
    if (message.createdAt && (updatedAt === null || message.createdAt > updatedAt)) {
      updatedAt = message.createdAt;
    }
  }

  return {
    id,
    title,
    source: detectedSource || 'interactive',
    sourceExplicit: Boolean(detectedSource),
    parentId,
    workspace,
    startedAt,
    updatedAt,
    messages,
    fromConversations: false,
    fromJsonl: true,
  };
}

function mergeEngineSessions(first, second) {
  const messages = new Map();
  for (const message of first.messages) {
    messages.set(`${message.entryId}|${message.role}`, message);
  }
  for (const message of second.messages) {
    messages.set(`${message.entryId}|${message.role}`, message);
  }
  const merged = [...messages.values()].sort(
    (a, b) => (a.createdAt || 0) - (b.createdAt || 0) || (a.sequence || 0) - (b.sequence || 0)
  );
  return {
    ...first,
    title: second.title || first.title,
    source: HIDDEN_SET.has(first.source) || HIDDEN_SET.has(second.source)
      ? HIDDEN_SET.has(first.source)
        ? first.source
        : second.source
      : second.source || first.source,
    sourceExplicit: first.sourceExplicit || second.sourceExplicit,
    parentId: first.parentId || second.parentId,
    workspace: first.workspace || second.workspace,
    startedAt:
      first.startedAt !== null && second.startedAt !== null
        ? Math.min(first.startedAt, second.startedAt)
        : first.startedAt ?? second.startedAt,
    updatedAt:
      first.updatedAt !== null && second.updatedAt !== null
        ? Math.max(first.updatedAt, second.updatedAt)
        : first.updatedAt ?? second.updatedAt,
    messages: merged,
    fromJsonl: true,
  };
}

function mergeLinkedSession(uiSession, engineSession, uiId) {
  if (!engineSession) {
    return uiSession ? { ...uiSession, id: uiId } : null;
  }
  if (!uiSession) {
    return { ...engineSession, id: uiId, fromConversations: false, fromJsonl: true };
  }
  const messages = engineSession.messages.length > 0 ? engineSession.messages : uiSession.messages;
  const source = uiSession.sourceExplicit ? uiSession.source : engineSession.source;
  const sourceExplicit = uiSession.sourceExplicit || engineSession.sourceExplicit;
  return {
    id: uiId,
    title: uiSession.title || engineSession.title,
    source: source || 'interactive',
    sourceExplicit,
    parentId: uiSession.parentId || engineSession.parentId,
    workspace: uiSession.workspace || engineSession.workspace,
    startedAt:
      uiSession.startedAt !== null && engineSession.startedAt !== null
        ? Math.min(uiSession.startedAt, engineSession.startedAt)
        : uiSession.startedAt ?? engineSession.startedAt,
    updatedAt:
      uiSession.updatedAt !== null && engineSession.updatedAt !== null
        ? Math.max(uiSession.updatedAt, engineSession.updatedAt)
        : uiSession.updatedAt ?? engineSession.updatedAt,
    messages,
    fromConversations: true,
    fromJsonl: true,
  };
}

function readConversations(conversationsPath) {
  const map = new Map();
  const errors = [];
  if (!conversationsPath) return { map, errors };
  if (!fs.existsSync(conversationsPath)) return { map, errors };
  const parsed = parseJsonFile(conversationsPath);
  if (!parsed.ok) {
    errors.push({ source: 'conversations', path: conversationsPath, message: parsed.error });
    return { map, errors };
  }
  const sessions = isPlainObject(parsed.value) && Array.isArray(parsed.value.sessions)
    ? parsed.value.sessions
    : [];
  for (const raw of sessions.slice(0, CONVERSATIONS_TOTAL_CAP)) {
    const session = normalizeConversationSession(raw);
    if (session) map.set(session.id, session);
  }
  return { map, errors };
}

/**
 * Reads every configured source. UI sessions that are linked to an engine JSONL
 * through session-map.json share one session row and use the engine transcript
 * as the authoritative message list; all other sources are indexed as-is.
 */
function collectSources({ conversationsPath, sessionsDir }) {
  const errors = [];
  const conversations = readConversations(conversationsPath);
  errors.push(...conversations.errors);
  const uiSessions = new Map(conversations.map);

  const fileToUiId = loadSessionMap(conversationsPath);
  const files = listJsonlFiles(sessionsDir);
  const parsedFiles = [];
  for (const file of files) {
    const parsed = readJsonlSessionFile(file);
    if (!parsed || !parsed.header) {
      errors.push({
        source: 'jsonl',
        path: file,
        message: parsed && parsed.error ? parsed.error : 'missing or invalid session header',
      });
      continue;
    }
    if (parsed.malformed > 0) {
      errors.push({
        source: 'jsonl',
        path: file,
        message: `${parsed.malformed} malformed line(s) skipped`,
      });
    }
    parsedFiles.push(parsed);
  }

  const pathToKey = new Map();
  for (const parsed of parsedFiles) {
    const resolved = path.resolve(parsed.file);
    const uiId = fileToUiId.get(resolved);
    pathToKey.set(resolved, uiId || parsed.header.id);
  }

  const engineSessions = new Map();
  for (const parsed of parsedFiles) {
    const resolved = path.resolve(parsed.file);
    const uiId = fileToUiId.get(resolved);
    const normalized = normalizeEngineSession(parsed, pathToKey);
    if (!normalized) continue;
    if (uiId) {
      const existing = uiSessions.get(uiId) || null;
      uiSessions.set(uiId, mergeLinkedSession(existing, normalized, uiId));
    } else {
      const existing = engineSessions.get(normalized.id);
      engineSessions.set(
        normalized.id,
        existing ? mergeEngineSessions(existing, normalized) : normalized
      );
    }
  }
  for (const [id, session] of engineSessions) {
    if (!uiSessions.has(id)) uiSessions.set(id, session);
  }

  return { sessions: uiSessions, errors, fileToUiId, pathToKey, parsedFiles };
}

function metaFromCollection(collection) {
  const parents = new Map();
  const workspace = new Map();
  for (const [id, session] of collection.sessions) {
    if (session.parentId) parents.set(id, session.parentId);
    if (session.workspace) workspace.set(id, session.workspace);
  }
  return {
    loaded: true,
    parents,
    workspace,
    fileToUiId: collection.fileToUiId || new Map(),
    pathToKey: collection.pathToKey || new Map(),
    parsedFiles: collection.parsedFiles || [],
  };
}

function readConversationMeta(conversationsPath) {
  const parents = new Map();
  const workspace = new Map();
  if (!conversationsPath || !fs.existsSync(conversationsPath)) return { parents, workspace };
  const parsed = parseJsonFile(conversationsPath);
  if (!parsed.ok || !isPlainObject(parsed.value) || !Array.isArray(parsed.value.sessions)) {
    return { parents, workspace };
  }
  for (const raw of parsed.value.sessions.slice(0, CONVERSATIONS_TOTAL_CAP)) {
    if (!isPlainObject(raw)) continue;
    const id = nonEmptyString(raw.id);
    if (!id) continue;
    const parentId =
      nonEmptyString(raw.parentSessionId) || nonEmptyString(raw.parentSession);
    if (parentId) parents.set(id, parentId);
    const sessionWorkspace = workspaceFromObject(raw);
    if (sessionWorkspace) workspace.set(id, sessionWorkspace);
  }
  return { parents, workspace };
}

function buildMetaFromDisk({ conversationsPath, sessionsDir }) {
  const fileToUiId = loadSessionMap(conversationsPath);
  const conversationMeta = readConversationMeta(conversationsPath);
  const parents = conversationMeta.parents;
  const workspace = conversationMeta.workspace;

  const parsedFiles = [];
  for (const file of listJsonlFiles(sessionsDir)) {
    const header = readJsonlHeader(file);
    if (header) parsedFiles.push({ file, header });
  }
  const pathToKey = new Map();
  for (const { file, header } of parsedFiles) {
    const resolved = path.resolve(file);
    pathToKey.set(resolved, fileToUiId.get(resolved) || header.id);
  }
  for (const { file, header } of parsedFiles) {
    const resolved = path.resolve(file);
    const key = pathToKey.get(resolved);
    if (!key) continue;
    if (typeof header.parentSession === 'string' && header.parentSession.trim()) {
      const parentKey =
        pathToKey.get(path.resolve(header.parentSession)) || parentIdFromPath(header.parentSession);
      if (parentKey) parents.set(key, parentKey);
    }
    if (typeof header.cwd === 'string' && header.cwd.trim()) {
      if (!workspace.has(key)) workspace.set(key, header.cwd.trim());
    }
  }

  return {
    loaded: true,
    parents,
    workspace,
    fileToUiId,
    pathToKey,
    parsedFiles,
  };
}

function collectSessionById(sessionId, { conversationsPath, sessionsDir }, meta) {
  const conversations = readConversations(conversationsPath);
  const targetUi = conversations.map.get(sessionId) || null;
  const matchingFiles = [];
  for (const candidate of meta.parsedFiles) {
    const resolved = path.resolve(candidate.file);
    const uiId = meta.fileToUiId.get(resolved);
    if (candidate.header.id !== sessionId && uiId !== sessionId) continue;
    // buildMetaFromDisk() caches headers only; read the full transcript here.
    const parsed = Array.isArray(candidate.entries)
      ? candidate
      : readJsonlSessionFile(candidate.file);
    if (parsed && parsed.header) matchingFiles.push(parsed);
  }

  let engineSession = null;
  for (const parsed of matchingFiles) {
    const normalized = normalizeEngineSession(parsed, meta.pathToKey);
    if (!normalized) continue;
    engineSession = engineSession
      ? mergeEngineSessions(engineSession, normalized)
      : normalized;
  }

  if (targetUi) {
    const linked = engineSession
      ? mergeLinkedSession(targetUi, engineSession, sessionId)
      : { ...targetUi, id: sessionId };
    return linked;
  }
  if (engineSession) return { ...engineSession, id: sessionId };
  return null;
}

function eventTimeBounds(after, before) {
  const where = [];
  const params = [];
  if (after !== null) {
    where.push('m.created_at >= ?');
    params.push(after);
  }
  if (before !== null) {
    where.push('m.created_at < ?');
    params.push(before);
  }
  return { where, params };
}

/**
 * Create a read-only session index.
 *
 * @param {object} options
 * @param {string} options.dbPath absolute or relative SQLite file path
 * @param {string} [options.conversationsPath] path to conversations.json
 * @param {string} [options.sessionsDir] directory containing engine *.jsonl files
 */
export function createSessionSearch(options = {}) {
  if (!options || typeof options !== 'object') options = {};
  const rawDbPath = nonEmptyString(options.dbPath);
  const dbPath =
    rawDbPath === ':memory:' ? ':memory:' : rawDbPath ? path.resolve(rawDbPath) : null;
  const conversationsPath = nonEmptyString(options.conversationsPath)
    ? path.resolve(options.conversationsPath)
    : null;
  const sessionsDir = nonEmptyString(options.sessionsDir)
    ? path.resolve(options.sessionsDir)
    : null;

  let db = null;
  let initError = null;
  let closed = false;
  let meta = {
    loaded: false,
    parents: new Map(),
    workspace: new Map(),
    fileToUiId: new Map(),
    pathToKey: new Map(),
    parsedFiles: [],
  };

  const schema = `
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY, title TEXT, source TEXT, started_at INTEGER, updated_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL, role TEXT, content TEXT,
      entry_id TEXT, created_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_session_search_messages_session
      ON messages(session_id, created_at, id);
    CREATE INDEX IF NOT EXISTS idx_session_search_sessions_updated
      ON sessions(updated_at);
    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      content, content='messages', content_rowid='id', tokenize='trigram'
    );
  `;
  // The FTS index is maintained with manual 'rebuild' after each mutation
  // (rather than triggers). A trigram tokenizer is used so Chinese/CJK text is
  // searchable by substring; short (1-2 char) queries fall back to LIKE.

  if (!dbPath) {
    initError = errorResult('INVALID_ARGUMENT', 'dbPath is required').error;
  } else {
    try {
      if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      db = new DatabaseSync(dbPath);
      try {
        db.exec('PRAGMA busy_timeout = 5000');
      } catch {}
      try {
        db.exec('PRAGMA journal_mode = WAL');
      } catch {}
      db.exec(schema);
    } catch (error) {
      initError = {
        code: 'DB_UNAVAILABLE',
        message: `session search database unavailable: ${error.message}`,
        details: { path: dbPath, sqliteCode: error.code || null },
      };
      try {
        db?.close();
      } catch {}
      db = null;
    }
  }

  function guard(fn) {
    if (initError) return { success: false, error: initError };
    if (closed || !db) {
      return errorResult('DB_CLOSED', 'session search database is closed');
    }
    try {
      return fn();
    } catch (error) {
      if (error.code?.startsWith('JSON_STATE_')) {
        return errorResult(error.code, '会话映射读取失败，请检查恢复副本。');
      }
      if (error instanceof SessionSearchError) {
        return errorResult(error.code, error.message, error.details);
      }
      return errorResult(
        'DB_ERROR',
        `session search failed: ${error.message || String(error)}`,
        { sqliteCode: error.code || null }
      );
    }
  }

  function ensureMeta() {
    if (meta.loaded) return meta;
    try {
      meta = buildMetaFromDisk({ conversationsPath, sessionsDir });
    } catch {
      meta = buildMetaFromDiskSafeFallback();
    }
    return meta;
  }

  function buildMetaFromDiskSafeFallback() {
    return {
      loaded: true,
      parents: new Map(),
      workspace: new Map(),
      fileToUiId: new Map(),
      pathToKey: new Map(),
      parsedFiles: [],
    };
  }

  function resolveLineage(sessionId) {
    const parents = ensureMeta().parents;
    let current = sessionId;
    const visited = new Set();
    while (current && parents.has(current) && !visited.has(current)) {
      visited.add(current);
      const parent = parents.get(current);
      if (!parent || parent === current) break;
      current = parent;
    }
    return current || sessionId;
  }

  function insertSession(session) {
    db.prepare(
      'INSERT INTO sessions(id, title, source, started_at, updated_at) VALUES(?,?,?,?,?)'
    ).run(
      session.id,
      session.title || null,
      normalizeSource(session.source) || 'interactive',
      Number.isFinite(session.startedAt) ? session.startedAt : null,
      Number.isFinite(session.updatedAt) ? session.updatedAt : null
    );
  }

  function insertMessages(session) {
    const statement = db.prepare(
      'INSERT INTO messages(session_id, role, content, entry_id, created_at) VALUES(?,?,?,?,?)'
    );
    let inserted = 0;
    for (const message of session.messages || []) {
      statement.run(
        session.id,
        message.role,
        message.content,
        message.entryId || null,
        Number.isFinite(message.createdAt) ? message.createdAt : null
      );
      inserted += 1;
    }
    return inserted;
  }

  function deleteSessionRows(sessionId) {
    db.prepare('DELETE FROM messages WHERE session_id = ?').run(sessionId);
    db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
  }

  function rebuildFts() {
    db.exec("INSERT INTO messages_fts(messages_fts) VALUES('rebuild')");
  }

  function runTransaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {}
      throw error;
    }
  }

  function applyMetaForSession(session) {
    if (!meta.loaded) return;
    if (session.parentId) meta.parents.set(session.id, session.parentId);
    else meta.parents.delete(session.id);
    if (session.workspace) meta.workspace.set(session.id, session.workspace);
    else meta.workspace.delete(session.id);
  }

  function searchRowsFts(query, { sessionId, after, before }) {
    const clauses = [
      "LOWER(COALESCE(s.source,'interactive')) NOT IN (?,?,?)",
      `m.role IN (${SEARCHABLE_ROLES.map(() => '?').join(',')})`,
    ];
    const params = [...HIDDEN_SOURCES, ...SEARCHABLE_ROLES];
    if (sessionId) {
      clauses.push('m.session_id = ?');
      params.push(sessionId);
    }
    const bounds = eventTimeBounds(after, before);
    clauses.push(...bounds.where);
    params.push(...bounds.params);
    const sql = `
      SELECT f.rowid AS messageId, m.session_id AS sessionId, m.role AS role,
             m.entry_id AS entryId, m.created_at AS createdAt, m.content AS content,
             s.title AS title, s.source AS source,
             snippet(messages_fts, 0, '${FTS_HIGHLIGHT_START}', '${FTS_HIGHLIGHT_END}', '…', ${FTS_SNIPPET_TOKEN_LIMIT}) AS snippet
      FROM messages_fts f
      JOIN messages m ON m.id = f.rowid
      JOIN sessions s ON s.id = m.session_id
      WHERE messages_fts MATCH ? AND ${clauses.join(' AND ')}
      ORDER BY bm25(messages_fts)
      LIMIT ?
    `;
    return db.prepare(sql).all(query, ...params, SCAN_LIMIT).map((row) => ({ ...row }));
  }

  function searchRowsLike(query, { sessionId, after, before }) {
    const clauses = [
      "LOWER(COALESCE(s.source,'interactive')) NOT IN (?,?,?)",
      `m.role IN (${SEARCHABLE_ROLES.map(() => '?').join(',')})`,
      "m.content LIKE ? ESCAPE '\\'",
    ];
    const params = [...HIDDEN_SOURCES, ...SEARCHABLE_ROLES, `%${escapeLike(query)}%`];
    if (sessionId) {
      clauses.push('m.session_id = ?');
      params.push(sessionId);
    }
    const bounds = eventTimeBounds(after, before);
    clauses.push(...bounds.where);
    params.push(...bounds.params);
    const sql = `
      SELECT m.id AS messageId, m.session_id AS sessionId, m.role AS role,
             m.entry_id AS entryId, m.created_at AS createdAt, m.content AS content,
             s.title AS title, s.source AS source
      FROM messages m
      JOIN sessions s ON s.id = m.session_id
      WHERE ${clauses.join(' AND ')}
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT ?
    `;
    return db.prepare(sql).all(...params, SCAN_LIMIT).map((row) => ({ ...row }));
  }

  function shapeHits(rows, query, limit) {
    const decorate = (row, index) => {
      const source = normalizeSource(row.source) || 'interactive';
      const sourceDemoted = DEMOTED_SET.has(source);
      // Rank tier: conversation content first, then bounded tool output, then cron.
      const tier = sourceDemoted ? 2 : row.role === 'toolResult' ? 1 : 0;
      return { row, index, source, tier };
    };
    const decorated = rows
      .map(decorate)
      .filter((item) => !HIDDEN_SET.has(item.source));

    // Stable demotion keeps BM25 order within each tier.
    decorated.sort((a, b) => a.tier - b.tier || a.index - b.index);

    const seenLineages = new Set();
    const hits = [];
    for (const item of decorated) {
      const { row } = item;
      const sessionId = row.sessionId;
      if (!sessionId) continue;
      const lineage = resolveLineage(sessionId);
      if (seenLineages.has(lineage)) continue;
      seenLineages.add(lineage);
      const createdAt = Number.isFinite(row.createdAt) ? row.createdAt : null;
      hits.push({
        sessionId,
        title: meaningfulTitle(row.title),
        source: item.source,
        role: row.role || null,
        entryId: row.entryId || null,
        messageId: row.messageId,
        createdAt,
        createdAtIso: isoOrNull(createdAt),
        snippet:
          (typeof row.snippet === 'string' && row.snippet) ||
          makeSubstringSnippet(row.content || '', query),
      });
      if (hits.length >= limit) break;
    }
    return hits;
  }

  function browseInternal(limit) {
    const sql = `
      SELECT s.id AS id, s.title AS title, s.source AS source,
             s.started_at AS startedAt, s.updated_at AS updatedAt,
             (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS messageCount,
             (SELECT m.content FROM messages m
               WHERE m.session_id = s.id AND m.role IN ('user','assistant')
               ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS preview
      FROM sessions s
      WHERE LOWER(COALESCE(s.source,'interactive')) NOT IN (?,?,?)
      ORDER BY COALESCE(s.updated_at, 0) DESC, s.id ASC
      LIMIT ?
    `;
    const rows = db.prepare(sql).all(...HIDDEN_SOURCES, SCAN_LIMIT).map((row) => ({ ...row }));
    const decorated = rows
      .map((row, index) => {
        const source = normalizeSource(row.source) || 'interactive';
        return { row, index, source, demoted: DEMOTED_SET.has(source) };
      })
      .filter((item) => !HIDDEN_SET.has(item.source));
    decorated.sort((a, b) => Number(a.demoted) - Number(b.demoted) || a.index - b.index);
    const currentMeta = ensureMeta();
    const sessions = decorated.slice(0, limit).map(({ row, source }) => {
      const preview = typeof row.preview === 'string' ? row.preview : '';
      return {
        id: row.id,
        title: meaningfulTitle(row.title),
        source,
        startedAt: Number.isFinite(row.startedAt) ? row.startedAt : null,
        startedAtIso: isoOrNull(row.startedAt),
        updatedAt: Number.isFinite(row.updatedAt) ? row.updatedAt : null,
        updatedAtIso: isoOrNull(row.updatedAt),
        workspace: currentMeta.workspace.get(row.id) || null,
        messageCount: Number(row.messageCount) || 0,
        preview: preview ? preview.replace(/\s+/g, ' ').slice(0, 200) : null,
        previewTruncated: preview.length > 200,
      };
    });
    return { success: true, mode: 'browse', sessions, count: sessions.length };
  }

  function indexAll() {
    return guard(() => {
      const collection = collectSources({ conversationsPath, sessionsDir });
      let sessionCount = 0;
      let messageCount = 0;
      runTransaction(() => {
        db.exec('DELETE FROM messages');
        db.exec('DELETE FROM sessions');
        for (const session of collection.sessions.values()) {
          if (!session.id) continue;
          insertSession(session);
          messageCount += insertMessages(session);
          sessionCount += 1;
        }
        rebuildFts();
      });
      meta = metaFromCollection(collection);
      return {
        success: true,
        sessions: sessionCount,
        messages: messageCount,
        errors: collection.errors,
      };
    });
  }

  function indexSession(sessionId) {
    return guard(() => {
      const id = nonEmptyString(sessionId);
      if (!id) throw new SessionSearchError('INVALID_ARGUMENT', 'sessionId is required');
      let currentMeta = ensureMeta();
      let session = collectSessionById(id, { conversationsPath, sessionsDir }, currentMeta);
      if (!session) {
        // A brand-new JSONL may have appeared after the cached header snapshot;
        // refresh metadata once before reporting NOT_FOUND.
        meta = buildMetaFromDisk({ conversationsPath, sessionsDir });
        currentMeta = meta;
        session = collectSessionById(id, { conversationsPath, sessionsDir }, currentMeta);
      }
      if (!session) {
        throw new SessionSearchError('NOT_FOUND', `session not found: ${id}`, { sessionId: id });
      }
      let messageCount = 0;
      runTransaction(() => {
        deleteSessionRows(id);
        insertSession(session);
        messageCount = insertMessages(session);
        rebuildFts();
      });
      applyMetaForSession(session);
      return {
        success: true,
        sessionId: id,
        title: session.title || null,
        source: normalizeSource(session.source) || 'interactive',
        messages: messageCount,
      };
    });
  }

  function search(args = {}) {
    return guard(() => {
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      const limit = clampInt(args.limit, DEFAULT_SEARCH_LIMIT, 1, MAX_SEARCH_LIMIT);
      if (!query) return browseInternal(limit);

      const sessionId = nonEmptyString(args.sessionId) || nonEmptyString(args.session_id);
      const after = parseTimeBound(args.after, 'after');
      const before = parseTimeBound(args.before, 'before');
      const scope = { sessionId, after, before };

      let rows = [];
      let note = null;
      try {
        rows = searchRowsFts(query, scope);
      } catch (error) {
        note = `FTS syntax error (${error.message}); retried with a sanitized query`;
      }

      if (rows.length === 0) {
        const sanitized = sanitizeFtsQuery(query);
        if (sanitized && sanitized !== query) {
          try {
            rows = searchRowsFts(sanitized, scope);
            if (rows.length > 0 && !note) note = 'used sanitized FTS query';
          } catch (error) {
            if (!note) note = `sanitized FTS query failed (${error.message})`;
          }
        }
      }

      if (rows.length === 0) {
        // Trigram FTS needs >= 3 chars; short / CJK / punctuation-heavy queries
        // fall back to a bounded substring scan instead of failing.
        rows = searchRowsLike(query, scope);
        if (rows.length > 0 && !note) note = 'used substring fallback';
      }

      const hits = shapeHits(rows, query, limit);
      return {
        success: true,
        mode: 'discover',
        query,
        hits,
        count: hits.length,
        ...(note ? { note } : {}),
      };
    });
  }

  function read(args = {}) {
    return guard(() => {
      const sessionId =
        nonEmptyString(args.sessionId) || nonEmptyString(args.session_id);
      if (!sessionId) throw new SessionSearchError('INVALID_ARGUMENT', 'sessionId is required');
      const currentMeta = ensureMeta();
      const sessionRow = db
        .prepare(
          'SELECT id, title, source, started_at AS startedAt, updated_at AS updatedAt FROM sessions WHERE id = ?'
        )
        .get(sessionId);
      if (!sessionRow) {
        throw new SessionSearchError('NOT_FOUND', `session not found: ${sessionId}`, { sessionId });
      }
      const source = normalizeSource(sessionRow.source) || 'interactive';
      const total = Number(
        db.prepare('SELECT COUNT(*) AS count FROM messages WHERE session_id = ?').get(sessionId).count
      );

      const aroundRaw = args.aroundMessageId !== undefined ? args.aroundMessageId : args.around_message_id;
      const hasAround = aroundRaw !== null && aroundRaw !== undefined && aroundRaw !== '';
      let mode = 'read';
      let messages;
      let anchorMessageId = null;
      let head = 0;
      let tail = 0;

      if (hasAround) {
        mode = 'scroll';
        anchorMessageId = clampInt(aroundRaw, Number.NaN, 1, Number.MAX_SAFE_INTEGER);
        if (!Number.isFinite(anchorMessageId)) {
          throw new SessionSearchError('INVALID_ARGUMENT', 'around_message_id must be an integer');
        }
        const anchor = db
          .prepare(
            'SELECT id, session_id AS sessionId, created_at AS createdAt FROM messages WHERE id = ?'
          )
          .get(anchorMessageId);
        if (!anchor || anchor.sessionId !== sessionId) {
          throw new SessionSearchError(
            'NOT_FOUND',
            `around_message_id ${anchorMessageId} not found in session ${sessionId}`,
            { sessionId, aroundMessageId: anchorMessageId }
          );
        }
        const window = clampInt(
          args.window !== undefined ? args.window : DEFAULT_AROUND_WINDOW,
          DEFAULT_AROUND_WINDOW,
          1,
          MAX_AROUND_WINDOW
        );
        const anchorTime = Number.isFinite(anchor.createdAt) ? anchor.createdAt : 0;
        const beforeRows = db
          .prepare(
            `SELECT id, entry_id AS entryId, role, content, created_at AS createdAt
             FROM messages
             WHERE session_id = ? AND (created_at < ? OR (created_at = ? AND id < ?))
             ORDER BY created_at DESC, id DESC LIMIT ?`
          )
          .all(sessionId, anchorTime, anchorTime, anchorMessageId, window)
          .map((row) => ({ ...row }))
          .reverse();
        const afterRows = db
          .prepare(
            `SELECT id, entry_id AS entryId, role, content, created_at AS createdAt
             FROM messages
             WHERE session_id = ? AND (created_at > ? OR (created_at = ? AND id > ?))
             ORDER BY created_at ASC, id ASC LIMIT ?`
          )
          .all(sessionId, anchorTime, anchorTime, anchorMessageId, window)
          .map((row) => ({ ...row }));
        const anchorRow = db
          .prepare(
            'SELECT id, entry_id AS entryId, role, content, created_at AS createdAt FROM messages WHERE id = ?'
          )
          .get(anchorMessageId);
        messages = [...beforeRows, { ...anchorRow }, ...afterRows].slice(0, MAX_READ_MESSAGES);
      } else {
        const hasHead = args.head !== undefined && args.head !== null && args.head !== '';
        const hasTail = args.tail !== undefined && args.tail !== null && args.tail !== '';
        if (hasHead || hasTail) {
          head = hasHead ? clampInt(args.head, DEFAULT_HEAD, 0, MAX_READ_MESSAGES) : 0;
          tail = hasTail ? clampInt(args.tail, DEFAULT_TAIL, 0, MAX_READ_MESSAGES) : 0;
        } else if (args.limit !== undefined && args.limit !== null && args.limit !== '') {
          head = clampInt(args.limit, DEFAULT_HEAD, 1, MAX_READ_MESSAGES);
          tail = 0;
        } else {
          head = DEFAULT_HEAD;
          tail = DEFAULT_TAIL;
        }
        if (head + tail > MAX_READ_MESSAGES) {
          const excess = head + tail - MAX_READ_MESSAGES;
          tail = Math.max(0, tail - excess);
          head = Math.max(0, MAX_READ_MESSAGES - tail);
        }
        if (head + tail >= total) {
          messages = db
            .prepare(
              `SELECT id, entry_id AS entryId, role, content, created_at AS createdAt
               FROM messages WHERE session_id = ?
               ORDER BY created_at ASC, id ASC`
            )
            .all(sessionId)
            .map((row) => ({ ...row }));
        } else {
          const first = db
            .prepare(
              `SELECT id, entry_id AS entryId, role, content, created_at AS createdAt
               FROM messages WHERE session_id = ?
               ORDER BY created_at ASC, id ASC LIMIT ?`
            )
            .all(sessionId, head)
            .map((row) => ({ ...row }));
          const last = db
            .prepare(
              `SELECT id, entry_id AS entryId, role, content, created_at AS createdAt
               FROM messages WHERE session_id = ?
               ORDER BY created_at DESC, id DESC LIMIT ?`
            )
            .all(sessionId, tail)
            .map((row) => ({ ...row }))
            .reverse();
          messages = head > 0 ? [...first, ...last] : last;
        }
      }

      const shapedMessages = messages.map((message) => {
        const truncated = truncateForRead(message.content);
        const createdAt = Number.isFinite(message.createdAt) ? message.createdAt : null;
        return {
          messageId: message.id,
          entryId: message.entryId || null,
          role: message.role || null,
          content: truncated.content,
          contentTruncated: Boolean(truncated.contentTruncated),
          ...(truncated.originalContentChars !== undefined
            ? { originalContentChars: truncated.originalContentChars }
            : {}),
          createdAt,
          createdAtIso: isoOrNull(createdAt),
          ...(mode === 'scroll' && message.id === anchorMessageId ? { anchor: true } : {}),
        };
      });

      const startedAt = Number.isFinite(sessionRow.startedAt) ? sessionRow.startedAt : null;
      const updatedAt = Number.isFinite(sessionRow.updatedAt) ? sessionRow.updatedAt : null;
      const hasMore = shapedMessages.length < total;
      return {
        success: true,
        mode,
        session: {
          id: sessionRow.id,
          title: meaningfulTitle(sessionRow.title),
          source,
          startedAt,
          startedAtIso: isoOrNull(startedAt),
          updatedAt,
          updatedAtIso: isoOrNull(updatedAt),
          workspace: currentMeta.workspace.get(sessionRow.id) || null,
          messageCount: total,
        },
        messages: shapedMessages,
        messagesTotal: total,
        hasMore,
        ...(mode === 'scroll' ? { aroundMessageId: anchorMessageId } : {}),
        ...(HIDDEN_SET.has(source)
          ? { warning: `session ${sessionId} is a hidden source (${source})` }
          : {}),
        ...(hasMore
          ? {
              message:
                mode === 'scroll'
                  ? 'Scroll by passing another messageId as around_message_id.'
                  : 'Use head/tail or around_message_id to inspect the rest of this session.',
            }
          : {}),
      };
    });
  }

  function browse(args = {}) {
    return guard(() => {
      const limit = clampInt(args.limit, DEFAULT_SEARCH_LIMIT, 1, MAX_SEARCH_LIMIT);
      return browseInternal(limit);
    });
  }

  function close() {
    if (closed) return { success: true, closed: true };
    closed = true;
    try {
      db?.close();
    } catch (error) {
      return errorResult('DB_ERROR', `failed to close session search database: ${error.message}`);
    } finally {
      db = null;
    }
    return { success: true, closed: true };
  }

  return {
    indexAll,
    indexSession,
    search,
    read,
    browse,
    close,
    // Introspection for tests/diagnostics; not part of the tool contract.
    get dbPath() {
      return dbPath;
    },
    get isAvailable() {
      return Boolean(db && !initError && !closed);
    },
  };
}
