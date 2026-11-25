#!/usr/bin/env node
/**
 * End-to-end verification for Goal Run mode consistency, real-time SSE event
 * streaming (text_delta, tool_start, tool_output, tool_finish, subagent_event,
 * multi-round, pause/resume/block/edit, reconnect & cross-session/profile
 * isolation) against the real `server/cortex-core.mjs` process.
 */
import assert from 'node:assert/strict';
import { registerTestCore, testCoreFetch as fetch } from './test-support/core-auth.mjs';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CORE_PATH = path.join(ROOT_DIR, 'server', 'cortex-core.mjs');

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

async function waitForHealth(baseUrl, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error('cortex-core did not become healthy in time');
}

function openSseCollector(url) {
  const events = [];
  const controller = new AbortController();
  const ready = new Promise((resolve, reject) => {
    let settled = false;
    fetch(url, {
      headers: { Accept: 'text/event-stream' },
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) {
          if (!settled) {
            settled = true;
            reject(new Error(`SSE HTTP ${res.status}`));
          }
          return;
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const frames = buf.split('\n\n');
          buf = frames.pop() || '';
          for (const frame of frames) {
            const lines = frame.split('\n');
            let eventName = 'message';
            let dataLine = '';
            for (const line of lines) {
              if (line.startsWith('event:')) eventName = line.slice(6).trim();
              if (line.startsWith('data:')) dataLine += line.slice(5).trim();
            }
            if (!dataLine) continue;
            try {
              const parsed = JSON.parse(dataLine);
              if (eventName === 'connected' && !settled) {
                settled = true;
                resolve();
              } else if (eventName === 'run_event') {
                events.push({ ...parsed, receivedAt: Date.now() });
              }
            } catch {}
          }
        }
      })
      .catch((err) => {
        if (!settled && err?.name !== 'AbortError') {
          settled = true;
          reject(err);
        }
      });
  });
  return {
    events,
    ready,
    close: () => controller.abort(),
  };
}

async function waitUntil(fn, label, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

/**
 * Controlled streaming engine that mimics rpc-entry.js JSONL protocol:
 * - Emits real incremental text_delta chunks separated in time
 * - Emits tool_execution_start -> tool_execution_update (incremental) -> tool_execution_end
 * - Optionally posts real internal subagent lifecycle updates to /api/subagents/status
 * - Records env & prompt diagnostics to a JSONL file so tests verify mode/session binding
 */
const MOCK_STREAMING_ENGINE = `
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const diagPath = process.env.CORTEX_TEST_DIAG_FILE || '';

function recordDiag(entry) {
  if (!diagPath) return;
  fs.appendFileSync(diagPath, JSON.stringify(entry) + '\\n', 'utf8');
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  let req;
  try { req = JSON.parse(line); } catch { return; }
  if (req.type !== 'prompt') return;
  const prompt = String(req.message || '');
  const isPlanner = prompt.includes('只输出一个合法 JSON 对象') || prompt.includes('执行步骤规划器');
  const planModeFile = process.env.CORTEX_PLAN_MODE_FILE || '';
  const planModeActive = Boolean(planModeFile && fs.existsSync(planModeFile));

  recordDiag({
    at: Date.now(),
    isPlanner,
    planModeFile,
    planModeActive,
    sessionId: process.env.CORTEX_SESSION_ID || '',
    runId: process.env.CORTEX_RUN_ID || '',
    bridgeUrl: process.env.CORTEX_BRIDGE_URL || '',
    approvalMode: process.env.CORTEX_RUN_APPROVAL_MODE || '',
    hasSessionHistory: prompt.includes('当前绑定会话的最近对话上下文'),
    promptSnippet: prompt.slice(0, 400),
  });

  if (isPlanner) {
    // Emit a read-only investigation tool event during planning
    emit({ type: 'tool_execution_start', toolCallId: 'plan-read-1', toolName: 'read', args: { path: 'README.md' } });
    await sleep(60);
    emit({ type: 'tool_execution_end', toolCallId: 'plan-read-1', toolName: 'read', isError: false, result: { content: [{ type: 'text', text: 'README content' }] } });
    await sleep(40);
    const tag = prompt.includes('SPAWN_REAL_SUBAGENT')
      ? ' SPAWN_REAL_SUBAGENT'
      : prompt.includes('PAUSE_TEST_SLOW')
        ? ' PAUSE_TEST_SLOW'
        : '';
    const plan = {
      summary: '两阶段流式修复并产出文件',
      objective: '完成两阶段流式修复并验证' + tag,
      openQuestions: [],
      acceptance: [
        { description: '生成交付文件 step2.txt', type: 'file_exists', path: 'step2.txt' },
        { description: '交付文件包含固定标记', type: 'file_contains', path: 'step2.txt', contains: 'ROUND2_DONE' },
      ],
      tasks: [
        { title: '阶段一：运行命令并流式输出', description: '执行命令并增量输出日志', priority: 'high', dependsOn: [] },
        { title: '阶段二：写入产物并完成修复', description: '写入 step2.txt 并汇报', priority: 'high', dependsOn: [0] },
      ],
    };
    if (String(process.env.CORTEX_SESSION_ID || '').startsWith('sess-r01-')) {
      plan.acceptance = process.env.CORTEX_SESSION_ID === 'sess-r01-weak'
        ? [{ description: '交付说明', type: 'deliverable_ready' }]
        : [];
      plan.tasks = [{ title: '交付报告', description: '生成 report.txt', dependsOn: [] }];
    }
    const json = JSON.stringify(plan);
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: json } });
    emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: json }] } });
    emit({ type: 'agent_settled' });
    return;
  }

  if (String(process.env.CORTEX_SESSION_ID || '').startsWith('sess-r01-')) {
    const text = '报告已经生成并确认内容正确。这是一段足够长的交付自述，用于验证不存在的文件不能自动通过验收。The report is supposedly complete and correct.';
    emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } });
    emit({ type: 'agent_settled' });
    return;
  }

  const isRound1 = /当前步骤[^\\n]*阶段一：运行命令并流式输出/.test(prompt);
  const isSlowPause = prompt.includes('PAUSE_TEST_SLOW');

  if (isSlowPause && isRound1) {
    emit({ type: 'tool_execution_start', toolCallId: 'slow-bash-1', toolName: 'bash', args: { command: 'sleep 10' } });
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '开始慢步骤...' } });
    await sleep(10000);
    emit({ type: 'agent_settled' });
    return;
  }

  if (isRound1) {
    // Emit real text deltas BEFORE tool finishes and BEFORE turn finishes
    emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '分析当前错误并准备执行验证命令。' } });
    await sleep(40);
    emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_end' } });
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '第一段流式文本：' } });
    await sleep(80);
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '准备调用 bash 检查状态。' } });
    await sleep(60);

    // Real tool start -> incremental partial output chunks -> tool end
    emit({ type: 'tool_execution_start', toolCallId: 'tool-r1-bash', toolName: 'bash', args: { command: 'echo line1 && echo line2' } });
    await sleep(90);
    emit({ type: 'tool_execution_update', toolCallId: 'tool-r1-bash', toolName: 'bash', partialResult: { content: [{ type: 'text', text: 'stream-chunk-1' }] } });
    await sleep(90);
    emit({ type: 'tool_execution_update', toolCallId: 'tool-r1-bash', toolName: 'bash', partialResult: { content: [{ type: 'text', text: 'stream-chunk-1\\nstream-chunk-2' }] } });
    await sleep(80);
    emit({
      type: 'tool_execution_end',
      toolCallId: 'tool-r1-bash',
      toolName: 'bash',
      isError: false,
      result: { content: [{ type: 'text', text: 'stream-chunk-1\\nstream-chunk-2\\ndone' }], details: { exitCode: 0 } },
    });

    // Optional real internal subagent lifecycle when requested in prompt
    if (prompt.includes('SPAWN_REAL_SUBAGENT') && process.env.CORTEX_BRIDGE_URL) {
      const postSub = (status, note = '') =>
        fetch(process.env.CORTEX_BRIDGE_URL + '/api/subagents/status', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Cortex-Tool-Token': process.env.CORTEX_INTERNAL_TOOL_TOKEN || '' },
          body: JSON.stringify({
            id: 'sub-real-1',
            role: 'scout',
            task: '检查仓库依赖状态',
            status,
            note,
            sessionId: process.env.CORTEX_SESSION_ID,
            profileId: process.env.CORTEX_PROFILE || 'default',
            runId: process.env.CORTEX_RUN_ID,
          }),
        }).catch(() => {});
      await postSub('running');
      await sleep(90);
      await postSub('completed', '依赖检查正常');
    }

    await sleep(60);
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: ' 阶段一完成。' } });
    emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '第一段流式文本：准备调用 bash 检查状态。 阶段一完成。' }] } });
    emit({ type: 'agent_settled' });
    return;
  }

  // Round 2: write deliverable and stream text + tool events
  emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '阶段二流式开始：' } });
  await sleep(60);
  emit({ type: 'tool_execution_start', toolCallId: 'tool-r2-write', toolName: 'write', args: { path: 'step2.txt' } });
  await sleep(70);
  fs.writeFileSync(path.join(process.cwd(), 'step2.txt'), 'ROUND2_DONE\\n', 'utf8');
  emit({ type: 'tool_execution_end', toolCallId: 'tool-r2-write', toolName: 'write', isError: false, result: { content: [{ type: 'text', text: 'Wrote step2.txt' }] } });
  await sleep(60);
  emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '已写入 step2.txt。' } });
  emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '阶段二流式开始：已写入 step2.txt。' }] } });
  emit({ type: 'agent_settled' });
});
`;

async function main() {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-goal-stream-home-'));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-goal-stream-ws-'));
  const mockEnginePath = path.join(tmpHome, 'mock-streaming-engine.mjs');
  const diagPath = path.join(tmpHome, 'diag.jsonl');
  fs.writeFileSync(mockEnginePath, MOCK_STREAMING_ENGINE, 'utf8');
  fs.writeFileSync(path.join(workspace, 'README.md'), '# Test Workspace\n', 'utf8');

  // Seed prior conversation history for sess-main to test bound-session context injection!
  const cortexDir = path.join(tmpHome, '.cortex');
  fs.mkdirSync(cortexDir, { recursive: true });
  fs.writeFileSync(
    path.join(cortexDir, 'conversations.json'),
    JSON.stringify({
      sessions: [
        {
          id: 'sess-main',
          title: '修复历史对话',
          lastUpdatedAt: Date.now(),
          messages: [
            { id: 'u1', role: 'user', content: '之前的 auth-token 刷新接口返回 500，帮我查一下' },
            { id: 'a1', role: 'assistant', content: '已定位到 token-refresh.ts 第 42 行空指针问题，待写入修复并验证。' },
          ],
        },
      ],
      activeSessionId: 'sess-main',
    }),
    'utf8'
  );

  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  registerTestCore(baseUrl, tmpHome);
  const core = spawn(process.execPath, [CORE_PATH], {
    env: {
      ...process.env,
      HOME: tmpHome,
      CORTEX_PORT: String(port),
      CORTEX_WORKSPACE: workspace,
      CORTEX_ENGINE_ENTRY: mockEnginePath,
      CORTEX_TEST_DIAG_FILE: diagPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let coreStderr = '';
  core.stderr.on('data', (c) => { coreStderr += c.toString(); });

  let sseMain = null;
  let sseOther = null;

  try {
    await waitForHealth(baseUrl);
    sseMain = openSseCollector(`${baseUrl}/api/runs/events?profile=default&sessionId=sess-main`);
    sseOther = openSseCollector(`${baseUrl}/api/runs/events?profile=default&sessionId=sess-other`);
    await Promise.all([sseMain.ready, sseOther.ready]);

    // -----------------------------------------------------------------------
    // 1. Mode inconsistency check: enter plan mode first, then explicitly start
    //    `/目标 继续修复 SPAWN_REAL_SUBAGENT` (autoStart: true) -> MUST exit
    //    stale session plan mode, inject session history, and execute without
    //    plan-mode blocking on execution tasks!
    // -----------------------------------------------------------------------
    const enterPlan = await fetch(`${baseUrl}/api/runs/planning-mode?profile=default`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ active: true, sessionId: 'sess-main' }),
    });
    assert.equal(enterPlan.status, 200);
    assert.equal((await enterPlan.json()).planning, true);

    const createRes = await fetch(`${baseUrl}/api/runs?profile=default`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'goal',
        prompt: '继续修复 SPAWN_REAL_SUBAGENT',
        sessionId: 'sess-main',
        workspacePath: workspace,
        autoStart: true,
        permissionMode: 'smart',
      }),
    });
    assert.equal(createRes.status, 200);
    const created = await createRes.json();
    assert.equal(created.planningExited, true, 'Explicit /目标 must exit stale session plan mode');
    const runId = created.run.id;

    // Wait for completion across Round 1 + Round 2 + Verification
    let completedEvt;
    try {
      completedEvt = await waitUntil(
        () => sseMain.events.find((e) => e.runId === runId && e.type === 'run_status' && e.status === 'completed'),
        'goal completion event',
        12000
      );
    } catch (err) {
      const latestRun = await (await fetch(`${baseUrl}/api/runs/${encodeURIComponent(runId)}?profile=default`)).json().catch(() => null);
      console.error('DEBUG latestRun:', JSON.stringify(latestRun, null, 2));
      console.error('DEBUG sseMain.events:', JSON.stringify(sseMain.events, null, 2));
      console.error('DEBUG coreStderr:', coreStderr);
      throw err;
    }
    assert.ok(completedEvt);

    const runEvents = sseMain.events.filter((e) => e.runId === runId);

    // Verify Criterion 1: real text deltas arrived incrementally BEFORE task_finish
    const r1TextDeltas = runEvents.filter((e) => e.type === 'text_delta' && e.round === 1);
    const r1Finish = runEvents.find((e) => e.type === 'task_finish' && e.round === 1);
    assert.ok(r1TextDeltas.length >= 3, `Expected >=3 real text_delta chunks in round 1, got ${r1TextDeltas.length}`);
    assert.ok(r1Finish, 'Expected round 1 task_finish');
    assert.ok(r1TextDeltas[0].seq < r1Finish.seq, 'First text delta must precede task_finish');
    assert.ok(r1TextDeltas[0].receivedAt < r1Finish.receivedAt, 'First text delta must arrive before task finishes');

    // Verify Criterion 2 & 3: tool_start -> incremental tool_output -> tool_finish order
    const toolStart = runEvents.find((e) => e.type === 'tool_start' && e.toolId === 'tool-r1-bash');
    const toolOutputs = runEvents.filter((e) => e.type === 'tool_output' && e.toolId === 'tool-r1-bash');
    const toolFinish = runEvents.find((e) => e.type === 'tool_finish' && e.toolId === 'tool-r1-bash');
    assert.ok(toolStart, 'Expected tool_start for bash');
    assert.ok(toolOutputs.length >= 2, `Expected >=2 incremental tool_output chunks, got ${toolOutputs.length}`);
    assert.ok(toolFinish, 'Expected tool_finish for bash');
    assert.ok(toolStart.seq < toolOutputs[0].seq, 'tool_start before first tool_output');
    assert.ok(toolOutputs[0].seq < toolOutputs[1].seq, 'incremental tool outputs in order');
    assert.ok(toolOutputs[1].seq < toolFinish.seq, 'tool_output before tool_finish');
    assert.equal(toolFinish.status, 'completed');
    assert.equal(toolFinish.exitCode, 0);

    // Verify Criterion 4: multi-round (Round 2 also streams text + tools on same channel)
    const r2Start = runEvents.find((e) => e.type === 'task_start' && e.round === 2);
    const r2Deltas = runEvents.filter((e) => e.type === 'text_delta' && e.round === 2);
    const r2ToolStart = runEvents.find((e) => e.type === 'tool_start' && e.toolId === 'tool-r2-write');
    const r2ToolFinish = runEvents.find((e) => e.type === 'tool_finish' && e.toolId === 'tool-r2-write');
    assert.ok(r2Start && r2Deltas.length >= 2 && r2ToolStart && r2ToolFinish, 'Round 2 must stream text and tool events');

    // Verify Criterion 5: real internal subagent lifecycle events + accurate counts
    const subEvents = runEvents.filter((e) => e.type === 'subagent_event' && e.subagentId === 'sub-real-1');
    assert.ok(subEvents.length >= 2, `Expected running + completed subagent_event, got ${subEvents.length}`);
    assert.equal(subEvents[0].status, 'running');
    assert.equal(subEvents[0].counts.running, 1);
    assert.equal(subEvents[0].counts.finished, 0);
    assert.equal(subEvents[subEvents.length - 1].status, 'completed');
    assert.equal(subEvents[subEvents.length - 1].counts.running, 0);
    assert.equal(subEvents[subEvents.length - 1].counts.finished, 1);

    // Verify Mode & Session Context Diagnostics from actual child processes
    const diags = fs.readFileSync(diagPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const plannerDiag = diags.find((d) => d.isPlanner);
    const execDiags = diags.filter((d) => !d.isPlanner);
    assert.ok(plannerDiag, 'Planner diagnostic expected');
    assert.equal(plannerDiag.hasSessionHistory, true, 'Planner must receive bound session history');
    assert.equal(plannerDiag.sessionId, 'sess-main', 'Planner must receive real sessionId');
    assert.ok(execDiags.length === 2, `Expected 2 execution rounds, got ${execDiags.length}`);
    for (const d of execDiags) {
      assert.equal(d.planModeActive, false, 'Execution round must NOT have plan mode active');
      assert.equal(d.planModeFile, '', 'Execution round must have empty CORTEX_PLAN_MODE_FILE');
      assert.equal(d.sessionId, 'sess-main', 'Execution round must receive real sessionId');
      assert.equal(d.runId, runId, 'Execution round must receive real runId');
      assert.equal(d.hasSessionHistory, true, 'Execution round must receive bound session history');
      assert.equal(d.approvalMode, 'smart', 'Execution round must keep real permission mode (not escalated to full)');
    }

    // Verify Criterion 7a: Session isolation (sess-other received ZERO events)
    assert.equal(sseOther.events.length, 0, 'Other session must receive zero cross-streamed events');

    // Verify Criterion 7b: Reconnect with afterSeq replays strictly newer events without re-running
    const midSeq = toolStart.seq;
    const sseReplay = openSseCollector(
      `${baseUrl}/api/runs/events?profile=default&sessionId=sess-main&afterSeq=${midSeq}`
    );
    await sseReplay.ready;
    await new Promise((r) => setTimeout(r, 200));
    sseReplay.close();
    assert.ok(sseReplay.events.length > 0, 'Reconnect with afterSeq must replay missed events');
    assert.ok(
      sseReplay.events.every((e) => e.seq > midSeq),
      'Replay must only contain events with seq > afterSeq'
    );
    const diagCountAfterReconnect = fs.readFileSync(diagPath, 'utf8').trim().split('\n').length;
    assert.equal(diagCountAfterReconnect, diags.length, 'Reconnect must NOT start a second execution loop');

    // -----------------------------------------------------------------------
    // 2. Verify NO fabricated subagents when none are spawned + Pause/Resume
    // -----------------------------------------------------------------------
    const ws2 = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-goal-stream-ws2-'));
    fs.writeFileSync(path.join(ws2, 'README.md'), '# WS2\n', 'utf8');
    const ssePause = openSseCollector(`${baseUrl}/api/runs/events?profile=default&sessionId=sess-pause`);
    await ssePause.ready;

    const pauseCreateRes = await fetch(`${baseUrl}/api/runs?profile=default`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'goal',
        prompt: 'PAUSE_TEST_SLOW 测试暂停恢复',
        sessionId: 'sess-pause',
        workspacePath: ws2,
        autoStart: true,
        permissionMode: 'smart',
      }),
    });
    const pauseRunId = (await pauseCreateRes.json()).run.id;
    await waitUntil(
      () => ssePause.events.find((e) => e.runId === pauseRunId && e.type === 'tool_start' && e.toolId === 'slow-bash-1'),
      'slow bash tool start'
    );

    const pauseRes = await fetch(`${baseUrl}/api/runs/${encodeURIComponent(pauseRunId)}/pause?profile=default`, {
      method: 'POST',
    });
    assert.equal(pauseRes.status, 200);
    const pausedEvt = await waitUntil(
      () => ssePause.events.find((e) => e.runId === pauseRunId && e.type === 'run_status' && e.status === 'paused'),
      'paused status event'
    );
    assert.ok(pausedEvt);

    // Check zero fabricated subagents
    assert.equal(
      ssePause.events.filter((e) => e.type === 'subagent_event').length,
      0,
      'Must emit zero subagent events when no subagent was spawned'
    );
    const listPauseRes = await fetch(`${baseUrl}/api/runs?profile=default&sessionId=sess-pause`);
    const pausedRunRow = (await listPauseRes.json()).runs.find((r) => r.id === pauseRunId);
    assert.equal(pausedRunRow.subagents, undefined, 'Must not attach fake subagents when none were created');

    // The fake slow tool only emits events and waits; it does not execute a shell
    // or write files. Blind resume and edits must first reject the unknown effect.
    const blindResume = await fetch(`${baseUrl}/api/runs/${encodeURIComponent(pauseRunId)}/resume?profile=default`, { method: 'POST' });
    assert.equal(blindResume.status, 409);
    const blockedEdit = await fetch(`${baseUrl}/api/runs/${encodeURIComponent(pauseRunId)}/goal?profile=default`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goalDescription: '正常完成修复（不含慢任务）', resumeAfterEdit: true }),
    });
    assert.equal(blockedEdit.status, 409);
    assert.deepEqual(fs.readdirSync(ws2), ['README.md']);
    const heldRes = await fetch(`${baseUrl}/api/runs/${encodeURIComponent(pauseRunId)}?profile=default`);
    const held = (await heldRes.json()).run;
    const unresolved = held.plan.tasks.find((task) => task.action?.effect === 'unknown');
    assert.ok(unresolved, 'interrupted task must remain unknown');
    const reviewed = await fetch(`${baseUrl}/api/runs/${encodeURIComponent(pauseRunId)}/effects/review?profile=default`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: 'sess-pause',
        taskId: unresolved.id, actionId: unresolved.action.id, attempt: unresolved.action.attempt,
        planVersion: held.plan.version, goalVersion: held.goal.version || 1, resolution: 'not_applied' }),
    });
    assert.equal(reviewed.status, 200, await reviewed.text());

    // Modify goal text (removing PAUSE_TEST_SLOW) and verify v2 executes cleanly without v1 clobber
    const editRes = await fetch(`${baseUrl}/api/runs/${encodeURIComponent(pauseRunId)}/goal?profile=default`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        goalDescription: '正常完成修复（不含慢任务）',
        resumeAfterEdit: false,
        permissionMode: 'smart',
      }),
    });
    assert.equal(editRes.status, 200);
    const explicitResume = await fetch(`${baseUrl}/api/runs/${encodeURIComponent(pauseRunId)}/resume?profile=default`, { method: 'POST' });
    assert.equal(explicitResume.status, 200, await explicitResume.text());
    const editDone = await waitUntil(
      () => ssePause.events.find((e) => e.runId === pauseRunId && e.type === 'run_status' && e.status === 'completed'),
      'edited v2 goal completion'
    );
    assert.ok(editDone.goalVersion >= 2, 'Edited goal must complete on v2');
    ssePause.close();

    // -----------------------------------------------------------------------
    // 3. Verify `ask` mode blocks cleanly without escalating to `full`
    // -----------------------------------------------------------------------
    const sseAsk = openSseCollector(`${baseUrl}/api/runs/events?profile=default&sessionId=sess-ask`);
    await sseAsk.ready;
    const askRes = await fetch(`${baseUrl}/api/runs?profile=default`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'goal',
        prompt: '在 ask 模式下创建目标',
        sessionId: 'sess-ask',
        workspacePath: ws2,
        autoStart: true,
        permissionMode: 'ask',
      }),
    });
    const askRunId = (await askRes.json()).run.id;
    const askBlocked = await waitUntil(
      () => sseAsk.events.find((e) => e.runId === askRunId && e.type === 'run_status' && e.status === 'blocked'),
      'ask mode blocked event'
    );
    assert.equal(askBlocked.stopReasonCode, 'interactive_approval_required');
    sseAsk.close();

    // Both a generated legacy weak criterion and the empty fallback must
    // execute autonomously, then await final review despite the absent file.
    for (const [sessionId, approved, expectedType, expectedStatus] of [
      ['sess-r01-weak', true, 'deliverable_ready', 'completed'],
      ['sess-r01-fallback', false, 'manual', 'blocked'],
      ['sess-r01-edit', null, 'manual', 'paused'],
      ['sess-r01-cancel', null, 'manual', 'cancelled'],
    ]) {
      const response = await fetch(`${baseUrl}/api/runs?profile=default`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'goal', prompt: '生成 report.txt', sessionId, workspacePath: workspace, autoStart: true, permissionMode: 'smart' }),
      });
      assert.equal(response.status, 200);
      const id = (await response.json()).run.id;
      const run = await waitUntil(async () => {
        const value = await fetch(`${baseUrl}/api/runs/${id}?profile=default`).then((r) => r.json());
        return value.run?.status === 'awaiting_review' ? value.run : null;
      }, `${sessionId} final review`);
      assert.equal(run.approvedPlanVersion, null);
      assert.equal(run.plan.tasks[0].status, 'completed');
      assert.equal(run.verification.status, 'manual');
      assert.equal(run.verification.checks[0].type, expectedType);
      assert.equal(fs.existsSync(path.join(workspace, 'report.txt')), false);
      if (approved === null) {
        const action = sessionId.endsWith('edit') ? 'goal' : 'cancel';
        const changed = await fetch(`${baseUrl}/api/runs/${id}/${action}?profile=default`, {
          method: action === 'goal' ? 'PATCH' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(action === 'goal' ? { goalDescription: '更新后的目标' } : {}),
        });
        assert.equal(changed.status, 200);
        const updated = (await changed.json()).run;
        assert.equal(updated.status, expectedStatus);
        if (action === 'goal') {
          assert.equal(updated.goal.version, run.goal.version + 1);
          assert.equal(updated.verification, null);
        }
        const late = await fetch(`${baseUrl}/api/runs/${id}/review?profile=default`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ approved: true, note: '过期确认' }),
        });
        assert.equal(late.status, 409);
        continue;
      }
      const review = await fetch(`${baseUrl}/api/runs/${id}/review?profile=default`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ approved, note: '受控测试确认', goalVersion: run.goal.version, planVersion: run.plan.version, verification: run.verification }),
      });
      assert.equal(review.status, 200);
      assert.equal((await review.json()).run.status, expectedStatus);
    }

    console.log('GOAL_LIVE_STREAM_E2E_PASSED');
    console.log(
      JSON.stringify(
        {
          runId,
          totalEvents: runEvents.length,
          keyEventOrder: runEvents
            .filter((e) => e.type !== 'thinking_delta')
            .map((e) => `${e.seq}:${e.type}${e.status ? `(${e.status})` : ''}${e.toolId ? `[${e.toolId}]` : ''}${e.round ? `#r${e.round}` : ''}`),
        },
        null,
        2
      )
    );
  } finally {
    sseMain?.close();
    sseOther?.close();
    try { core.kill('SIGTERM'); } catch {}
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('GOAL_LIVE_STREAM_E2E_FAILED:', err);
  process.exit(1);
});
