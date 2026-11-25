#!/usr/bin/env node
/**
 * dsh #39 适配：把 dsh 的会话记录导入 Cortex。
 *
 * dsh 侧 patch #39 是让 v0 会话的插件摘要挂到 instructions/recall 上，属于格式迁移。
 * Cortex 用的是自己的 conversations.json，从不产生 v0，所以对应能力是「能读旧会话」。
 * 这里把 dsh 的 session jsonl（v1–v3 的 message 记录）转成 Cortex 会话条目。
 *
 * 用法：
 *   node scripts/import-dsh-session.mjs <session.jsonl> [--out <file.json>] [--merge]
 *
 *   默认只写出 JSON，不动 ~/.cortex/conversations.json。
 *   --merge 会先备份 conversations.json，再追加会话。
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const HOME = os.homedir();
const CONVERSATIONS = path.join(HOME, '.cortex/conversations.json');

const args = process.argv.slice(2);
const input = args.find((arg) => !arg.startsWith('-'));
const outIndex = args.indexOf('--out');
const outFile = outIndex >= 0 ? args[outIndex + 1] : null;
const merge = args.includes('--merge');

if (!input) {
  console.error('用法: node scripts/import-dsh-session.mjs <session.jsonl> [--out file.json] [--merge]');
  process.exit(2);
}

/** Pull readable text out of a dsh content block list. */
function blockText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

const rows = fs
  .readFileSync(input, 'utf8')
  .split('\n')
  .filter((line) => line.trim())
  .map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  })
  .filter(Boolean);

const header = rows.find((row) => row.type === 'session') ?? {};
const messages = [];
let model = null;

for (const row of rows) {
  if (row.type === 'model_change' && row.modelId) model = row.modelId;
  if (row.type !== 'message') continue;
  const message = row.message;
  if (!message || (message.role !== 'user' && message.role !== 'assistant')) continue;
  const text = blockText(message.content).trim();
  if (!text) continue;
  messages.push({ role: message.role, content: text });
}

if (messages.length === 0) {
  console.error('没有可导入的对话消息。');
  process.exit(1);
}

const now = Date.now();
const session = {
  id: `session-import-${(header.id || now).toString().replace(/[^0-9a-z-]/gi, '').slice(0, 18)}`,
  title: `[dsh] ${messages[0].content.replace(/\s+/g, ' ').slice(0, 40)}`,
  messages,
  lastUpdated: '刚刚',
  lastUpdatedAt: now,
  isPinned: false,
  isUnread: false,
  importedFrom: { source: 'dsh', sessionId: header.id ?? null, model, cwd: header.cwd ?? null },
};

const payload = { sessions: [session], activeSessionId: session.id, deletedSessions: [], deletedProjects: [], updatedAt: now };

if (outFile) {
  fs.writeFileSync(outFile, JSON.stringify(payload, null, 2) + '\n');
  console.log(`写出 ${messages.length} 条消息 → ${outFile}`);
  process.exit(0);
}

if (!merge) {
  console.log(JSON.stringify(payload, null, 2));
  console.error(`\n共 ${messages.length} 条消息。加 --out <file> 落盘，或 --merge 追加到 Cortex。`);
  process.exit(0);
}

const existing = fs.existsSync(CONVERSATIONS)
  ? JSON.parse(fs.readFileSync(CONVERSATIONS, 'utf8'))
  : { sessions: [], activeSessionId: null, deletedSessions: [], deletedProjects: [], updatedAt: now };

const backup = `${CONVERSATIONS}.bak-${now}`;
if (fs.existsSync(CONVERSATIONS)) fs.copyFileSync(CONVERSATIONS, backup);

existing.sessions = Array.isArray(existing.sessions) ? existing.sessions : [];
if (existing.sessions.some((item) => item.id === session.id)) {
  session.id = `${session.id}-${now}`;
}
existing.sessions.push(session);
existing.updatedAt = now;
fs.writeFileSync(CONVERSATIONS, JSON.stringify(existing) + '\n');
console.log(`已追加会话 ${session.id}（${messages.length} 条消息）。备份: ${backup}`);
console.log('重启 Cortex 后可在会话列表看到。');
