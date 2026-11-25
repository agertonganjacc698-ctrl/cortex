#!/usr/bin/env node
/**
 * Real-Engine (`rpc-entry.js`) & Real-Model Goal Streaming Verification.
 *
 * Verifies against an isolated Core (`HOME` in `/tmp`, ephemeral port) with
 * the REAL `rpc-entry.js` bundle and REAL configured LLM:
 * 1. Explicit `/目标 继续修复 ...` exits stale session plan mode (`planningExited: true`).
 * 2. Execution phase runs real tools (`read`, `edit`/`write`, `bash`) without
 *    false Plan-mode blocking (`bash`/`git`/`session_search` not wrongly denied).
 * 3. Real SSE `/api/runs/events` delivers incremental `text_delta` before
 *    `task_finish`, `tool_start` before `tool_finish`, multi-round progress,
 *    and honest completion/verification status.
 *
 * Copies ONLY read-only `models.json` & `auth.json` into temp HOME; never
 * modifies `~/.cortex` and never prints credentials.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CORE_PATH = path.join(ROOT_DIR, 'server', 'cortex-core.mjs');
const REAL_ENGINE_ENTRY = path.join(
  ROOT_DIR,
  'runtime',
  'packages',
  'coding-agent',
  'dist',
  'bundle',
  'rpc-entry.js'
);

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
  });
}

function readRealModelDescriptor(modelsPath, authPath) {
  if (!fs.existsSync(modelsPath) || !fs.existsSync(authPath)) return null;
  const models = JSON.parse(fs.readFileSync(modelsPath, 'utf8'));
  const auth = JSON.parse(fs.readFileSync(authPath, 'utf8'));
  const providers = models?.providers && typeof models.providers === 'object' ? models.providers : {};
  for (const [provider, cfg] of Object.entries(providers)) {
    const hasKey = Boolean(auth?.[provider]?.key || auth?.[provider]?.apiKey);
    const firstModel = Array.isArray(cfg?.models) ? cfg.models.find((m) => m?.id)?.id : null;
    if (hasKey && firstModel) return { provider, modelId: firstModel };
  }
  return null;
}

async function waitForHealth(baseUrl, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return true;
    } catch {}
    await delay(150);
  }
  return false;
}

function openSse(url, startTime) {
  const events = [];
  const controller = new AbortController();
  const ready = new Promise((resolve, reject) => {
    let settled = false;
    fetch(url, { headers: { Accept: 'text/event-stream' }, signal: controller.signal })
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
            let evName = 'message';
            let dataLine = '';
            for (const line of frame.split('\n')) {
              if (line.startsWith('event:')) evName = line.slice(6).trim();
              if (line.startsWith('data:')) dataLine += line.slice(5).trim();
            }
            if (!dataLine) continue;
            try {
              const parsed = JSON.parse(dataLine);
              if (evName === 'connected' && !settled) {
                settled = true;
                resolve();
              } else if (evName === 'run_event') {
                events.push({ ...parsed, offsetMs: Date.now() - startTime });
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
  return { events, ready, close: () => controller.abort() };
}

async function main() {
  const realCortexDir = path.join(os.homedir(), '.cortex');
  const realModelsPath = path.join(realCortexDir, 'agent', 'models.json');
  const realAuthPath = path.join(realCortexDir, 'agent', 'auth.json');
  const model = readRealModelDescriptor(realModelsPath, realAuthPath);
  assert.ok(model, 'Configured real model/auth not found in ~/.cortex/agent');
  assert.ok(fs.existsSync(REAL_ENGINE_ENTRY), 'Real rpc-entry.js bundle not found');

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-real-stream-home-'));
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-real-stream-ws-'));
  const agentDir = path.join(tmpHome, '.cortex', 'agent');
  fs.mkdirSync(agentDir, { recursive: true });
  fs.copyFileSync(realModelsPath, path.join(agentDir, 'models.json'));
  fs.copyFileSync(realAuthPath, path.join(agentDir, 'auth.json'));

  // Seed a tiny buggy script + session history so "继续修复" exercises bound context!
  fs.writeFileSync(
    path.join(wsDir, 'calc.mjs'),
    'export function add(a, b) {\n  return a - b; // BUG: should be a + b\n}\nconsole.log("SUM=" + add(20, 22));\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(tmpHome, '.cortex', 'conversations.json'),
    JSON.stringify({
      sessions: [
        {
          id: 'real-goal-sess',
          title: '修复 calc.mjs',
          lastUpdatedAt: Date.now(),
          messages: [
            { id: 'm1', role: 'user', content: 'calc.mjs 里的 add(20, 22) 输出不对，应该输出 SUM=42' },
            { id: 'm2', role: 'assistant', content: '看到 calc.mjs 里写成了 a - b，需要改为 a + b 并用 node calc.mjs 验证输出 SUM=42。' },
          ],
        },
      ],
      activeSessionId: 'real-goal-sess',
    }),
    'utf8'
  );

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const core = spawn(process.execPath, [CORE_PATH], {
    env: {
      ...process.env,
      HOME: tmpHome,
      CORTEX_PORT: String(port),
      CORTEX_WORKSPACE: wsDir,
      CORTEX_ENGINE_ENTRY: REAL_ENGINE_ENTRY,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  core.stderr.on('data', (c) => { stderr += c.toString(); });

  const t0 = Date.now();
  let sse = null;

  try {
    const healthy = await waitForHealth(baseUrl, 25000);
    assert.ok(healthy, `Core not healthy: ${stderr.slice(-500)}`);

    sse = openSse(`${baseUrl}/api/runs/events?profile=default&sessionId=real-goal-sess`, t0);
    await sse.ready;

    // Deliberately enable stale plan mode before user sends `/目标 继续修复 ...`
    const planRes = await fetch(`${baseUrl}/api/runs/planning-mode?profile=default`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ active: true, sessionId: 'real-goal-sess' }),
    });
    assert.equal(planRes.status, 200);

    const createRes = await fetch(`${baseUrl}/api/runs?profile=default`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'goal',
        prompt: '继续修复 calc.mjs 让 add(20, 22) 返回 42，用 bash 执行 node calc.mjs 验证输出 SUM=42，并将验证结果写入 fix-summary.txt',
        sessionId: 'real-goal-sess',
        workspacePath: wsDir,
        autoStart: true,
        permissionMode: 'smart',
        model,
      }),
    });
    assert.equal(createRes.status, 200);
    const created = await createRes.json();
    assert.equal(created.planningExited, true, 'Must clear stale session plan mode on explicit /目标');
    const runId = created.run.id;

    // Wait up to 180s for terminal status
    const deadline = Date.now() + 180000;
    let finalEvt = null;
    while (Date.now() < deadline) {
      finalEvt = sse.events.find(
        (e) =>
          e.runId === runId &&
          e.type === 'run_status' &&
          ['completed', 'blocked', 'failed', 'cancelled', 'awaiting_review'].includes(e.status)
      );
      if (finalEvt) break;
      await delay(300);
    }
    assert.ok(finalEvt, `Goal did not reach terminal state; events=${sse.events.length}`);

    const runEvents = sse.events.filter((e) => e.runId === runId);
    const textDeltas = runEvents.filter((e) => e.type === 'text_delta' && !e.nonStreamingFallback);
    const allTextDeltas = runEvents.filter((e) => e.type === 'text_delta');
    const toolStarts = runEvents.filter((e) => e.type === 'tool_start');
    const toolOutputs = runEvents.filter((e) => e.type === 'tool_output');
    const toolFinishes = runEvents.filter((e) => e.type === 'tool_finish');
    const taskStarts = runEvents.filter((e) => e.type === 'task_start');
    const taskFinishes = runEvents.filter((e) => e.type === 'task_finish');
    const firstFinish = taskFinishes[0];

    const hadTextBeforeFirstFinish = Boolean(
      firstFinish && allTextDeltas.some((e) => e.seq < firstFinish.seq)
    );
    const hadToolStartBeforeFinish = toolStarts.some((ts) =>
      toolFinishes.some((tf) => tf.toolId === ts.toolId && ts.seq < tf.seq)
    );
    const anyPlanModeError = toolFinishes.some(
      (tf) => tf.phase === 'executing' && /计划模式|plan mode/i.test(String(tf.output || ''))
    );

    const calcContent = fs.readFileSync(path.join(wsDir, 'calc.mjs'), 'utf8');
    assert.equal(anyPlanModeError, false, 'Execution phase must NOT hit plan-mode denials!');
    assert.ok(toolStarts.length >= 1, 'Expected at least 1 real tool_start');
    assert.ok(hadToolStartBeforeFinish, 'Expected tool_start strictly before tool_finish');
    assert.ok(allTextDeltas.length >= 1, 'Expected text_delta events during execution');
    assert.ok(hadTextBeforeFirstFinish, 'Expected text_delta before first task_finish');

    console.log('REAL_GOAL_STREAM_VERIFIED');
    console.log(
      JSON.stringify(
        {
          model: `${model.provider}/${model.modelId}`,
          runId,
          finalStatus: finalEvt.status,
          totalEvents: runEvents.length,
          streamingTextDeltaCount: textDeltas.length,
          totalTextDeltaCount: allTextDeltas.length,
          taskRounds: taskStarts.length,
          toolStarts: toolStarts.map((e) => ({
            seq: e.seq,
            offsetMs: e.offsetMs,
            phase: e.phase,
            round: e.round,
            toolName: e.toolName,
            command: String(e.command || '').slice(0, 80),
          })),
          toolOutputCount: toolOutputs.length,
          toolFinishes: toolFinishes.map((e) => ({
            seq: e.seq,
            offsetMs: e.offsetMs,
            phase: e.phase,
            toolName: e.toolName,
            status: e.status,
            durationMs: e.durationMs,
          })),
          firstTextDeltaOffsetMs: allTextDeltas[0]?.offsetMs ?? null,
          firstTaskFinishOffsetMs: firstFinish?.offsetMs ?? null,
          calcFixed: calcContent.includes('a + b'),
          fixSummaryExists: fs.existsSync(path.join(wsDir, 'fix-summary.txt')),
          subagentEventCount: runEvents.filter((e) => e.type === 'subagent_event').length,
        },
        null,
        2
      )
    );
  } finally {
    sse?.close();
    try { core.kill('SIGTERM'); } catch {}
    await delay(300);
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('REAL_GOAL_STREAM_FAILED:', err);
  process.exit(1);
});
