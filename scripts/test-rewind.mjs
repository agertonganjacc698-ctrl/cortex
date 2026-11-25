#!/usr/bin/env node
/** 真回滚验收：fork 之后，模型不应还记得被回滚掉的那条信息。 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.REWIND_PORT || 8401);
const KEY = process.env.E2E_API_KEY || '';
// Isolate sessions/models from the user's real ~/.cortex. The agent directory
// (auth/models) is copied because this test needs a real provider.
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-rewind-home-'));
const TEST_WORKSPACE = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-rewind-workspace-'));
try {
  fs.mkdirSync(path.join(TEST_HOME, '.cortex'), { recursive: true });
  const realAgent = path.join(os.homedir(), '.cortex', 'agent');
  if (fs.existsSync(realAgent)) {
    fs.cpSync(realAgent, path.join(TEST_HOME, '.cortex', 'agent'), {
      recursive: true,
    });
  }
} catch {}
const core = spawn(process.execPath, [path.join(ROOT, 'server/cortex-core.mjs')], {
  cwd: ROOT,
  env: {
    ...process.env,
    HOME: TEST_HOME,
    CORTEX_PORT: String(PORT),
    CORTEX_WORKSPACE: TEST_WORKSPACE,
    CORTEX_ENGINE_ENTRY: path.join(ROOT, 'runtime/packages/coding-agent/dist/bundle/rpc-entry.js'),
    CORTEX_ALLOW_MULTI: '1',
    CORTEX_DASHBOARD: '0',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
core.stdout.on('data', () => {});
core.stderr.on('data', () => {});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitHealth() {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${PORT}/health`)).ok) return true;
    } catch {}
    await sleep(300);
  }
  return false;
}

function client() {
  const SID = `rewind-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/agent`);
  const pending = new Map();
  let text = '';
  let currentPromptResolve = null;
  ws.on('message', (raw) => {
    let e;
    try { e = JSON.parse(raw.toString()); } catch { return; }
    if (e.type === 'rpc_response' && pending.has(e.rpcId)) {
      const p = pending.get(e.rpcId); pending.delete(e.rpcId);
      clearTimeout(p.timer);
      e.success ? p.resolve(e.data) : p.reject(new Error(e.error));
      return;
    }
    if (e.type === 'text_delta') text += e.text || '';
    if (e.type === 'done' && currentPromptResolve) {
      const resolve = currentPromptResolve; currentPromptResolve = null;
      resolve(text); text = '';
    }
  });
  const ready = new Promise((resolve, reject) => {
    ws.once('open', resolve); ws.once('error', reject);
  });
  const rpc = (command, params = {}) => new Promise((resolve, reject) => {
    const id = `rpc-${Date.now()}-${Math.random().toString(36).slice(2,6)}`;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('RPC timeout: ' + command)); }, 30000);
    pending.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify({ type: 'rpc', id, command, params }));
  });
  const warmup = () => ws.send(JSON.stringify({
    type: 'warmup', windowId: 'rewind', sessionId: 'rewind-test',
    workspacePath: ROOT, projectKind: 'work', approvalMode: 'full', projectMemoryEnabled: false, sessionId: SID,
  }));
  const prompt = (message) => new Promise((resolve) => {
    currentPromptResolve = resolve;
    ws.send(JSON.stringify({
      type: 'prompt', runId: `rw-${Date.now()}`, sessionId: SID, sessionTitle: 'rewind',
      windowId: 'rewind', workspacePath: ROOT, projectKind: 'work', mentions: [], prompt: message,
      reasoningLevel: 1, thinkingLevel: 'low', approvalMode: 'full', cavemanMode: false,
      projectMemoryEnabled: false, autoThinking: false,
      model: { name: 'rewind', provider: 'openai__deepseek-v4-pro', modelId: 'deepseek-v4-pro',
        ...(KEY ? { apiKey: KEY } : {}), baseUrl: 'https://api.deepseek.com' },
      attachments: [],
    }));
  });
  return { ws, ready, warmup, rpc, prompt };
}

let code = 0;
try {
  if (!(await waitHealth())) throw new Error('core 未启动');
  const c = client();
  await c.ready;
  c.warmup();
  await sleep(800);

  await c.prompt('记住这个口令：ALPHA-7749。只回复"记住了"。');

  const info = await c.rpc('get_entries');
  const entries = info?.entries || [];
  const userPositions = entries
    .map((e, i) => (e.type === 'message' && e.message?.role === 'user' ? i : -1))
    .filter((i) => i >= 0);
  if (userPositions.length === 0) throw new Error('get_entries 里没有 user 条目');
  const forkTarget = entries[userPositions[userPositions.length - 1]];
  if (!forkTarget?.id || forkTarget.message?.role !== 'user') {
    throw new Error('fork 目标必须是 user message entry');
  }

  const fork = await c.rpc('fork', { entryId: forkTarget.id });
  console.log('fork:', fork?.cancelled === false ? 'ok' : JSON.stringify(fork).slice(0, 100));
  const afterEntries = (await c.rpc('get_entries'))?.entries || [];
  const userTexts = afterEntries
    .filter((e) => e.type === 'message' && e.message?.role === 'user')
    .map((e) => JSON.stringify(e.message.content));
  console.log('fork 后 user 条目:', userTexts.length, '| 含口令:', userTexts.some((s) => s.includes('ALPHA-7749')));
  console.log('  texts:', userTexts.map((s) => s.slice(-80)));

  await c.prompt('刚才我说的口令是什么？只回复口令本身，不记得就说不记得。');
  await sleep(300);
  c.ws.close();

  // 等待最后一条回复落定（简化：从 sessions 文件读最后 assistant 文本）
  const sessions = path.join(os.homedir(), '.cortex', 'sessions');
  const latest = fs.readdirSync(sessions).sort().pop();
  const file = path.join(sessions, latest);
  let lastText = '';
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    try {
      const e = JSON.parse(line);
      const m = e.message;
      if (m?.role === 'assistant') {
        const parts = Array.isArray(m.content) ? m.content.filter((p) => p?.type === 'text').map((p) => p.text) : [m.content];
        lastText = parts.join('');
      }
    } catch {}
  }
  console.log('回滚后回答:', lastText.slice(0, 120));
  if (lastText.includes('ALPHA-7749')) {
    console.error('❌ 回滚失败：模型仍记得已回滚的口令');
    code = 1;
  } else {
    console.log('✅ 回滚生效：模型已不记得被回滚的口令');
  }
} catch (error) {
  console.error('❌', error.message);
  code = 1;
} finally {
  try { core.kill('SIGTERM'); } catch {}
  try { fs.rmSync(TEST_HOME, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(TEST_WORKSPACE, { recursive: true, force: true }); } catch {}
}
process.exit(code);
