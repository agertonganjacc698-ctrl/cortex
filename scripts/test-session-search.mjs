import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  createSessionSearch,
  DEMOTED_SOURCES,
  HIDDEN_SOURCES,
  MAX_READ_MESSAGES,
  READ_MAX_CONTENT,
} from '../server/session-search.mjs';

const BASE = Date.parse('2026-01-01T00:00:00.000Z');

function writeJsonl(file, entries) {
  fs.writeFileSync(
    file,
    entries.map((entry) => (typeof entry === 'string' ? entry : JSON.stringify(entry))).join('\n') + '\n'
  );
}

function baseConversations() {
  return {
    activeSessionId: 'ui-deploy',
    sessions: [
      {
        id: 'ui-deploy',
        title: 'Deploy notes',
        workspacePath: '/workspace/deploy',
        lastUpdatedAt: BASE + 7000,
        messages: [
          {
            id: 'u1',
            role: 'user',
            content: 'Please deploy the falcon service to staging',
            timestamp: BASE + 6000,
          },
          {
            id: 'a1',
            role: 'assistant',
            content: 'The deploy plan uses blue-green migration and rollback.',
            timestamp: BASE + 7000,
          },
        ],
      },
      {
        id: 'ui-cron',
        title: 'Cron report',
        source: 'cron',
        lastUpdatedAt: BASE + 6000,
        messages: Array.from({ length: 8 }, (_, index) => ({
          id: `cron-${index}`,
          role: 'user',
          content: 'cronicle cron report repeated',
          timestamp: BASE + 6000 - index,
        })),
      },
      {
        id: 'ui-interactive',
        title: 'Interactive recall',
        lastUpdatedAt: BASE + 5000,
        messages: [
          {
            id: 'i1',
            role: 'user',
            content: 'cronicle interactive question',
            timestamp: BASE + 5000,
          },
        ],
      },
      {
        id: 'ui-parent',
        title: 'Parent lineage',
        lastUpdatedAt: BASE + 4000,
        messages: [
          { id: 'p1', role: 'user', content: 'lineageui marker parent', timestamp: BASE + 4000 },
        ],
      },
      {
        id: 'ui-child',
        title: 'Child lineage',
        parentSessionId: 'ui-parent',
        lastUpdatedAt: BASE + 3000,
        messages: [
          { id: 'ch1', role: 'user', content: 'lineageui marker child', timestamp: BASE + 3000 },
        ],
      },
      {
        id: 'ui-hidden',
        title: 'Subagent scratch',
        source: 'subagent',
        lastUpdatedAt: BASE + 2500,
        messages: [
          { id: 'h1', role: 'user', content: 'hidden subagent secret', timestamp: BASE + 2500 },
        ],
      },
      {
        id: 'ui-hidden-kanban',
        title: 'Kanban scratch',
        source: 'kanban',
        lastUpdatedAt: BASE + 2400,
        messages: [
          { id: 'hk1', role: 'user', content: 'kanban hidden secret', timestamp: BASE + 2400 },
        ],
      },
      {
        id: 'ui-hidden-tool',
        title: 'Tool scratch',
        source: 'tool',
        lastUpdatedAt: BASE + 2300,
        messages: [
          { id: 'ht1', role: 'user', content: 'tool hidden secret', timestamp: BASE + 2300 },
        ],
      },
      {
        id: 'ui-long',
        title: 'Long transcript',
        lastUpdatedAt: BASE + 2000,
        messages: [
          {
            id: 'l1',
            role: 'assistant',
            content: `longcap ${'x'.repeat(6000)}`,
            timestamp: BASE + 2000,
          },
        ],
      },
      {
        id: 'ui-many',
        title: 'Many messages',
        lastUpdatedAt: BASE + 1500,
        messages: Array.from({ length: 70 }, (_, index) => ({
          id: `many-${index}`,
          role: index % 2 === 0 ? 'user' : 'assistant',
          content: `message number ${index} about manythings`,
          timestamp: BASE + 1500 + index,
        })),
      },
      {
        id: 'ui-mapped',
        title: 'Mapped session',
        lastUpdatedAt: BASE + 1000,
        messages: [
          {
            id: 'um1',
            role: 'user',
            content: 'placeholder ui copy only',
            timestamp: BASE + 1000,
          },
        ],
      },
      {
        id: 'ui-cjk',
        title: '中文会话',
        lastUpdatedAt: BASE + 800,
        messages: [
          {
            id: 'cjk-1',
            role: 'user',
            content: '文件搜索测试：部署说明',
            timestamp: BASE + 800,
          },
        ],
      },
    ],
  };
}

function makeFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-session-search-'));
  const conversationsPath = path.join(dir, 'conversations.json');
  const sessionsDir = path.join(dir, 'sessions');
  const dbPath = path.join(dir, 'session-search.db');
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.writeFileSync(conversationsPath, JSON.stringify(baseConversations()));

  const engineFile = path.join(sessionsDir, '2026-01-01T00-00-00-000Z_engine-1.jsonl');
  writeJsonl(engineFile, [
    {
      type: 'session',
      version: 3,
      id: 'engine-1',
      timestamp: '2026-01-01T00:00:00.000Z',
      cwd: '/workspace/engine',
    },
    {
      type: 'message',
      id: 'sys-1',
      parentId: null,
      timestamp: '2026-01-01T00:00:00.500Z',
      message: { role: 'system', content: 'zanzibar system prompt secret' },
    },
    {
      type: 'message',
      id: 'm-waldo',
      parentId: 'sys-1',
      timestamp: '2026-01-01T00:00:00.800Z',
      message: {
        role: 'user',
        content: [{ type: 'text', text: 'archived waldo detail before compaction' }],
        timestamp: BASE + 800,
      },
    },
    {
      type: 'message',
      id: 'm1',
      parentId: 'm-waldo',
      timestamp: '2026-01-01T00:00:01.000Z',
      message: {
        role: 'user',
        content: [{ type: 'text', text: 'engine sqlite migration strategy' }],
        timestamp: BASE + 1000,
      },
    },
    {
      type: 'message',
      id: 'm2',
      parentId: 'm1',
      timestamp: '2026-01-01T00:00:02.000Z',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'We will use FTS5 for search.' }],
        timestamp: BASE + 2000,
      },
    },
    {
      type: 'message',
      id: 'm3',
      parentId: 'm2',
      timestamp: '2026-01-01T00:00:03.000Z',
      message: {
        role: 'toolResult',
        toolName: 'grep',
        content: [{ type: 'text', text: `toolblob ${'y'.repeat(9000)}` }],
        timestamp: BASE + 3000,
      },
    },
    {
      type: 'compaction',
      id: 'comp-1',
      parentId: 'm3',
      timestamp: '2026-01-01T00:00:04.000Z',
      summary: 'compacted historical macguffin details',
      firstKeptEntryId: 'm2',
    },
    {
      type: 'context_edit',
      id: 'edit-1',
      parentId: 'comp-1',
      timestamp: '2026-01-01T00:00:05.000Z',
      targetId: 'm2',
      replacement: {
        content: [{ type: 'text', text: 'context edited macguffin replacement' }],
      },
    },
    {
      type: 'session_info',
      id: 'info-1',
      parentId: 'edit-1',
      timestamp: '2026-01-01T00:00:06.000Z',
      name: 'Engine FTS Session',
    },
    '{ this is not valid json',
  ]);

  const engineParent = path.join(sessionsDir, '2025-12-31T23-59-40-000Z_engine-parent.jsonl');
  writeJsonl(engineParent, [
    {
      type: 'session',
      version: 3,
      id: 'engine-parent',
      timestamp: '2025-12-31T23:59:40.000Z',
      cwd: '/workspace/lineage',
    },
    {
      type: 'message',
      id: 'ep-1',
      parentId: null,
      timestamp: '2025-12-31T23:59:40.500Z',
      message: {
        role: 'user',
        content: [{ type: 'text', text: 'jsonllineage marker parent' }],
        timestamp: BASE - 19500,
      },
    },
  ]);
  const engineChild = path.join(sessionsDir, '2025-12-31T23-59-41-000Z_engine-child.jsonl');
  writeJsonl(engineChild, [
    {
      type: 'session',
      version: 3,
      id: 'engine-child',
      timestamp: '2025-12-31T23:59:41.000Z',
      cwd: '/workspace/lineage',
      parentSession: engineParent,
    },
    {
      type: 'message',
      id: 'ec-1',
      parentId: null,
      timestamp: '2025-12-31T23:59:41.500Z',
      message: {
        role: 'user',
        content: [{ type: 'text', text: 'jsonllineage marker child' }],
        timestamp: BASE - 18500,
      },
    },
  ]);

  writeJsonl(path.join(sessionsDir, 'subagent-hidden.jsonl'), [
    {
      type: 'session',
      version: 3,
      id: 'engine-hidden',
      timestamp: '2026-01-01T00:00:20.000Z',
      cwd: '/workspace/hidden',
      source: 'subagent',
    },
    {
      type: 'message',
      id: 'eh-1',
      parentId: null,
      timestamp: '2026-01-01T00:00:20.500Z',
      message: {
        role: 'user',
        content: [{ type: 'text', text: 'hidden engine needle' }],
        timestamp: BASE + 20500,
      },
    },
  ]);

  const mappedEngine = path.join(sessionsDir, 'mapped-engine.jsonl');
  writeJsonl(mappedEngine, [
    {
      type: 'session',
      version: 3,
      id: 'mapped-engine',
      timestamp: '2025-12-31T23:00:00.000Z',
      cwd: '/workspace/mapped',
    },
    {
      type: 'message',
      id: 'mm-1',
      parentId: null,
      timestamp: '2025-12-31T23:00:01.000Z',
      message: {
        role: 'user',
        content: [{ type: 'text', text: 'mapped wombat transcript' }],
        timestamp: BASE - 10000,
      },
    },
  ]);
  fs.writeFileSync(
    path.join(dir, 'session-map.json'),
    JSON.stringify({ 'ui-mapped': mappedEngine })
  );

  const search = createSessionSearch({ dbPath, conversationsPath, sessionsDir });
  t.after(() => {
    try {
      search.close();
    } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, dbPath, conversationsPath, sessionsDir, search };
}

function assertStructuredError(result, code) {
  assert.equal(result.success, false);
  assert.equal(result.error.code, code);
  assert.equal(typeof result.error.message, 'string');
  assert.ok(result.error.message.length > 0);
}

test('indexAll indexes conversations and JSONL, tolerating malformed lines', (t) => {
  const fx = makeFixture(t);
  const result = fx.search.indexAll();
  assert.equal(result.success, true);
  assert.ok(result.sessions >= 11, `expected sessions, got ${result.sessions}`);
  assert.ok(result.messages > 20, `expected messages, got ${result.messages}`);
  assert.ok(
    result.errors.some((error) => /malformed line/.test(error.message)),
    'malformed JSONL line should be reported as a non-fatal error'
  );
  assert.ok(fs.existsSync(fx.dbPath));
  assert.equal(fx.search.isAvailable, true);
});

test('keyword search returns a real stored hit with snippet and metadata', (t) => {
  const fx = makeFixture(t);
  fx.search.indexAll();
  const result = fx.search.search({ query: 'falcon' });
  assert.equal(result.success, true);
  assert.equal(result.mode, 'discover');
  assert.equal(result.hits.length, 1);
  const hit = result.hits[0];
  assert.equal(hit.sessionId, 'ui-deploy');
  assert.equal(hit.title, 'Deploy notes');
  assert.equal(hit.role, 'user');
  assert.equal(hit.entryId, 'u1');
  assert.ok(Number.isInteger(hit.messageId));
  assert.ok(hit.snippet.includes('falcon'));
  assert.ok(hit.createdAtIso);

  const read = fx.search.read({ sessionId: 'ui-deploy' });
  assert.equal(read.success, true);
  assert.equal(read.session.workspace, '/workspace/deploy');
  const engineRead = fx.search.read({ sessionId: 'engine-1' });
  assert.equal(engineRead.session.workspace, '/workspace/engine');
});

test('search returns no hits for an absent term and never throws', (t) => {
  const fx = makeFixture(t);
  fx.search.indexAll();
  const result = fx.search.search({ query: 'xylophonequasar' });
  assert.equal(result.success, true);
  assert.deepEqual(result.hits, []);
  assert.equal(result.count, 0);
});

test('hidden sources are excluded from search and browse', (t) => {
  const fx = makeFixture(t);
  fx.search.indexAll();
  const result = fx.search.search({ query: 'hidden' });
  assert.equal(result.success, true);
  assert.deepEqual(result.hits, []);

  const browse = fx.search.browse({ limit: 50 });
  assert.equal(browse.success, true);
  const ids = browse.sessions.map((session) => session.id);
  for (const hiddenId of ['ui-hidden', 'ui-hidden-kanban', 'ui-hidden-tool', 'engine-hidden']) {
    assert.ok(!ids.includes(hiddenId), `${hiddenId} should be hidden from browse`);
  }
  for (const session of browse.sessions) {
    assert.ok(!HIDDEN_SOURCES.includes(session.source), `${session.id} has hidden source`);
  }
});

test('cron sessions are demoted below interactive sessions even with stronger BM25', (t) => {
  const fx = makeFixture(t);
  fx.search.indexAll();
  const result = fx.search.search({ query: 'cronicle', limit: 10 });
  assert.equal(result.success, true);
  assert.equal(result.hits.length, 2);
  assert.equal(result.hits[0].source, 'interactive');
  assert.equal(result.hits[1].source, 'cron');
  assert.ok(DEMOTED_SOURCES.includes(result.hits[1].source));
});

test('lineage dedupe keeps one hit per parent/child chain (conversations and JSONL)', (t) => {
  const fx = makeFixture(t);
  fx.search.indexAll();

  const ui = fx.search.search({ query: 'lineageui' });
  assert.equal(ui.success, true);
  assert.equal(ui.hits.length, 1);
  assert.ok(['ui-parent', 'ui-child'].includes(ui.hits[0].sessionId));

  const jsonl = fx.search.search({ query: 'jsonllineage' });
  assert.equal(jsonl.success, true);
  assert.equal(jsonl.hits.length, 1);
  assert.ok(['engine-parent', 'engine-child'].includes(jsonl.hits[0].sessionId));
});

test('read caps each message at 2000 chars and respects the 50-message cap', (t) => {
  const fx = makeFixture(t);
  fx.search.indexAll();

  const long = fx.search.read({ sessionId: 'ui-long' });
  assert.equal(long.success, true);
  assert.equal(long.messages.length, 1);
  assert.equal(long.messages[0].content.length, READ_MAX_CONTENT);
  assert.equal(long.messages[0].contentTruncated, true);
  assert.ok(long.messages[0].originalContentChars > READ_MAX_CONTENT);

  const engine = fx.search.read({ sessionId: 'engine-1' });
  assert.equal(engine.success, true);
  for (const message of engine.messages) {
    assert.ok(message.content.length <= READ_MAX_CONTENT);
  }
  const toolMessage = engine.messages.find((message) => message.role === 'toolResult');
  assert.ok(toolMessage, 'toolResult row should be readable');
  assert.equal(toolMessage.contentTruncated, true);
  assert.ok(toolMessage.originalContentChars > READ_MAX_CONTENT);

  const manyDefault = fx.search.read({ sessionId: 'ui-many' });
  assert.equal(manyDefault.success, true);
  assert.equal(manyDefault.messagesTotal, 70);
  assert.ok(manyDefault.messages.length <= MAX_READ_MESSAGES);
  assert.equal(manyDefault.hasMore, true);

  const manyLimit = fx.search.read({ sessionId: 'ui-many', limit: 100 });
  assert.equal(manyLimit.success, true);
  assert.equal(manyLimit.messages.length, MAX_READ_MESSAGES);

  const manyBoth = fx.search.read({ sessionId: 'ui-many', head: 50, tail: 50 });
  assert.equal(manyBoth.success, true);
  assert.ok(manyBoth.messages.length <= MAX_READ_MESSAGES);
});

test('read scrolls around a message id and rejects an anchor from another session', (t) => {
  const fx = makeFixture(t);
  fx.search.indexAll();
  const hit = fx.search.search({ query: 'macguffin' }).hits[0];
  assert.ok(hit);

  const scrolled = fx.search.read({
    sessionId: 'engine-1',
    aroundMessageId: hit.messageId,
    window: 2,
  });
  assert.equal(scrolled.success, true);
  assert.equal(scrolled.mode, 'scroll');
  assert.equal(scrolled.aroundMessageId, hit.messageId);
  const anchor = scrolled.messages.find((message) => message.messageId === hit.messageId);
  assert.ok(anchor);
  assert.equal(anchor.anchor, true);

  const missing = fx.search.read({ sessionId: 'engine-1', aroundMessageId: 999999 });
  assertStructuredError(missing, 'NOT_FOUND');

  const wrongSession = fx.search.read({
    sessionId: 'engine-1',
    aroundMessageId: fx.search.search({ query: 'falcon' }).hits[0].messageId,
  });
  assertStructuredError(wrongSession, 'NOT_FOUND');
});

test('browse returns recent sessions, excludes hidden sources, and orders cron last', (t) => {
  const fx = makeFixture(t);
  fx.search.indexAll();
  const result = fx.search.browse({ limit: 50 });
  assert.equal(result.success, true);
  assert.equal(result.mode, 'browse');
  assert.ok(result.sessions.length > 0);
  assert.equal(result.sessions[0].id, 'ui-deploy');
  const firstCron = result.sessions.findIndex((session) => session.source === 'cron');
  const lastInteractive = result.sessions.reduce(
    (last, session, index) => (session.source !== 'cron' ? index : last),
    -1
  );
  assert.ok(firstCron === -1 || firstCron > lastInteractive);
  assert.ok(result.sessions[0].preview);
  assert.ok(result.sessions.some((session) => session.id === 'ui-many' && session.messageCount === 70));

  const clamped = fx.search.browse({ limit: 1000 });
  assert.equal(clamped.success, true);
  assert.ok(clamped.sessions.length <= 50);
});

test('compaction, context_edit, and pre-compaction history remain searchable', (t) => {
  const fx = makeFixture(t);
  fx.search.indexAll();

  const waldo = fx.search.search({ query: 'waldo' });
  assert.equal(waldo.success, true);
  assert.equal(waldo.hits.length, 1);
  assert.equal(waldo.hits[0].sessionId, 'engine-1');
  assert.equal(waldo.hits[0].role, 'user');

  const summary = fx.search.search({ query: 'historical' });
  assert.equal(summary.success, true);
  assert.equal(summary.hits.length, 1);
  assert.equal(summary.hits[0].role, 'compaction');

  const edited = fx.search.search({ query: 'macguffin' });
  assert.equal(edited.success, true);
  assert.equal(edited.hits.length, 1);
  assert.ok(['compaction', 'context_edit'].includes(edited.hits[0].role));
});

test('system prompts are never indexed; tool output is searchable and read-capped', (t) => {
  const fx = makeFixture(t);
  fx.search.indexAll();
  assert.deepEqual(fx.search.search({ query: 'zanzibar' }).hits, []);

  const toolHits = fx.search.search({ query: 'toolblob' });
  assert.equal(toolHits.success, true);
  assert.equal(toolHits.hits.length, 1);
  assert.equal(toolHits.hits[0].role, 'toolResult');
  assert.equal(toolHits.hits[0].sessionId, 'engine-1');
});

test('special FTS characters and short/CJK queries are handled safely', (t) => {
  const fx = makeFixture(t);
  fx.search.indexAll();
  const queries = ['"deploy(', 'foo*bar', 'NEAR(', 'OR', '-', '"', '*', 'c++', '100%'];
  for (const query of queries) {
    const result = fx.search.search({ query });
    assert.equal(result.success, true, `query ${query} should not throw`);
    assert.ok(Array.isArray(result.hits), `query ${query} should return hits array`);
  }
  const deploy = fx.search.search({ query: '"deploy(' });
  assert.equal(deploy.hits.length, 1);
  assert.equal(deploy.hits[0].sessionId, 'ui-deploy');

  const cjkShort = fx.search.search({ query: '文件' });
  assert.equal(cjkShort.success, true);
  assert.equal(cjkShort.hits.length, 1);
  assert.equal(cjkShort.hits[0].sessionId, 'ui-cjk');
  assert.equal(cjkShort.hits[0].role, 'user');

  const cjkLong = fx.search.search({ query: '搜索测试' });
  assert.equal(cjkLong.success, true);
  assert.equal(cjkLong.hits.length, 1);
  assert.equal(cjkLong.hits[0].sessionId, 'ui-cjk');

  const empty = fx.search.search({ query: '   ' });
  assert.equal(empty.success, true);
  assert.equal(empty.mode, 'browse');
});

test('search supports before/after time bounds and session scoping', (t) => {
  const fx = makeFixture(t);
  fx.search.indexAll();
  const future = fx.search.search({ query: 'deploy', after: '2999-01-01' });
  assert.equal(future.success, true);
  assert.deepEqual(future.hits, []);

  const scoped = fx.search.search({ query: 'deploy', sessionId: 'ui-deploy' });
  assert.equal(scoped.success, true);
  assert.equal(scoped.hits.length, 1);

  const otherScope = fx.search.search({ query: 'deploy', sessionId: 'ui-interactive' });
  assert.equal(otherScope.success, true);
  assert.deepEqual(otherScope.hits, []);

  const invalid = fx.search.search({ query: 'deploy', after: 'not-a-date' });
  assertStructuredError(invalid, 'INVALID_ARGUMENT');
});

test('session-map links an engine JSONL to its UI session without duplicate hits', (t) => {
  const fx = makeFixture(t);
  fx.search.indexAll();
  const result = fx.search.search({ query: 'wombat' });
  assert.equal(result.success, true);
  assert.equal(result.hits.length, 1);
  assert.equal(result.hits[0].sessionId, 'ui-mapped');
  assert.equal(result.hits[0].title, 'Mapped session');
});

test('indexAll is idempotent and indexSession reindexes one session', (t) => {
  const fx = makeFixture(t);
  const first = fx.search.indexAll();
  const second = fx.search.indexAll();
  assert.equal(first.success, true);
  assert.equal(second.success, true);
  assert.equal(second.sessions, first.sessions);
  assert.equal(second.messages, first.messages);
  assert.equal(fx.search.search({ query: 'falcon' }).hits.length, 1);

  const reindexed = fx.search.indexSession('engine-1');
  assert.equal(reindexed.success, true);
  assert.equal(reindexed.messages, 6); // user, assistant, toolResult, compaction, context_edit, waldo
  assert.equal(fx.search.search({ query: 'waldo' }).hits.length, 1);

  const missing = fx.search.indexSession('does-not-exist');
  assertStructuredError(missing, 'NOT_FOUND');

  // Add a new conversation on disk and index just that session.
  const data = JSON.parse(fs.readFileSync(fx.conversationsPath, 'utf8'));
  data.sessions.push({
    id: 'ui-late',
    title: 'Late arrival',
    lastUpdatedAt: BASE + 9000,
    messages: [
      {
        id: 'late-1',
        role: 'user',
        content: 'latebreaking keyword appears now',
        timestamp: BASE + 9000,
      },
    ],
  });
  fs.writeFileSync(fx.conversationsPath, JSON.stringify(data));
  const late = fx.search.indexSession('ui-late');
  assert.equal(late.success, true);
  assert.equal(fx.search.search({ query: 'latebreaking' }).hits.length, 1);
  const full = fx.search.indexAll();
  assert.equal(full.success, true);
  assert.equal(fx.search.search({ query: 'latebreaking' }).hits.length, 1);
});

test('indexSession works before a full indexAll (header-only metadata path)', (t) => {
  const fx = makeFixture(t);

  const ui = fx.search.indexSession('ui-deploy');
  assert.equal(ui.success, true);
  assert.equal(ui.messages, 2);
  assert.equal(fx.search.search({ query: 'falcon' }).hits.length, 1);

  const engine = fx.search.indexSession('engine-1');
  assert.equal(engine.success, true);
  assert.equal(engine.messages, 6);
  assert.equal(fx.search.search({ query: 'waldo' }).hits.length, 1);
});

test('corrupt database returns structured errors instead of throwing', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-session-search-bad-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'session-search.db');
  fs.writeFileSync(dbPath, 'this is definitely not a sqlite database');
  const search = createSessionSearch({
    dbPath,
    conversationsPath: path.join(dir, 'conversations.json'),
    sessionsDir: path.join(dir, 'sessions'),
  });
  t.after(() => search.close());

  assertStructuredError(search.indexAll(), 'DB_UNAVAILABLE');
  assertStructuredError(search.search({ query: 'anything' }), 'DB_UNAVAILABLE');
  assertStructuredError(search.read({ sessionId: 'anything' }), 'DB_UNAVAILABLE');
  assertStructuredError(search.browse({}), 'DB_UNAVAILABLE');
  assert.equal(search.close().success, true);
  assertStructuredError(search.search({ query: 'anything' }), 'DB_UNAVAILABLE');
});

test('missing sources index cleanly; corrupt conversations.json is a non-fatal error', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-session-search-empty-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const search = createSessionSearch({
    dbPath: path.join(dir, 'session-search.db'),
    conversationsPath: path.join(dir, 'conversations.json'),
    sessionsDir: path.join(dir, 'sessions'),
  });
  t.after(() => search.close());
  const empty = search.indexAll();
  assert.equal(empty.success, true);
  assert.equal(empty.sessions, 0);
  assert.equal(empty.messages, 0);

  fs.writeFileSync(path.join(dir, 'conversations.json'), '{broken json');
  const broken = search.indexAll();
  assert.equal(broken.success, true);
  assert.ok(broken.errors.some((error) => error.source === 'conversations'));

  const noDbPath = createSessionSearch({});
  assertStructuredError(noDbPath.search({ query: 'x' }), 'INVALID_ARGUMENT');
  noDbPath.close();
});

test('session_search extension registers one read-only tool and reports a clear offline error', async (t) => {
  const module = await import('../server/extensions/cortex-session-search.js');
  assert.equal(typeof module.default, 'function');
  const tools = [];
  module.default({ registerTool: (definition) => tools.push(definition) });
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, 'session_search');
  assert.equal(tools[0].parameters.type, 'object');
  assert.ok(tools[0].parameters.properties.query);
  assert.ok(tools[0].parameters.properties.session_id);
  assert.ok(tools[0].parameters.properties.around_message_id);
  assert.ok(tools[0].parameters.properties.limit);

  const previous = process.env.CORTEX_SESSION_SEARCH_URL;
  process.env.CORTEX_SESSION_SEARCH_URL = 'http://127.0.0.1:1';
  t.after(() => {
    if (previous === undefined) delete process.env.CORTEX_SESSION_SEARCH_URL;
    else process.env.CORTEX_SESSION_SEARCH_URL = previous;
  });
  const result = await tools[0].execute('call-1', { query: 'deploy' });
  assert.equal(result.content[0].type, 'text');
  assert.match(result.content[0].text, /session_search failed/);
  assert.match(result.content[0].text, /cannot reach Cortex core/);
});

test('session_search extension forwards params to POST /api/sessions/search and formats the result', async (t) => {
  let received = null;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      received = { url: req.url, method: req.method, body: JSON.parse(body || '{}') };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          success: true,
          mode: 'discover',
          query: 'deploy',
          hits: [
            {
              sessionId: 'ui-deploy',
              title: 'Deploy notes',
              role: 'user',
              entryId: 'u1',
              messageId: 7,
              createdAt: BASE,
              createdAtIso: new Date(BASE).toISOString(),
              snippet: 'deploy the >>>falcon<<< service',
            },
          ],
          count: 1,
        })
      );
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const previous = process.env.CORTEX_SESSION_SEARCH_URL;
  process.env.CORTEX_SESSION_SEARCH_URL = `http://127.0.0.1:${server.address().port}`;
  t.after(() => {
    if (previous === undefined) delete process.env.CORTEX_SESSION_SEARCH_URL;
    else process.env.CORTEX_SESSION_SEARCH_URL = previous;
  });

  const module = await import('../server/extensions/cortex-session-search.js');
  const tools = [];
  module.default({ registerTool: (definition) => tools.push(definition) });
  const result = await tools[0].execute('call-2', { query: 'deploy', limit: 5 });
  assert.deepEqual(received, {
    url: '/api/sessions/search',
    method: 'POST',
    body: { query: 'deploy', limit: 5 },
  });
  assert.match(result.content[0].text, /Deploy notes/);
  assert.match(result.content[0].text, /ui-deploy/);
  assert.match(result.content[0].text, /message_id=7/);
  assert.equal(result.details.success, true);
  assert.equal(result.details.hits.length, 1);
});
