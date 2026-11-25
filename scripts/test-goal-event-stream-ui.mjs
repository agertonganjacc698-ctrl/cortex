import test from 'node:test';
import assert from 'node:assert/strict';
import { loadRuntime, waitFor } from './live-transport-harness.mjs';

await loadRuntime();

const { useChatStore } = await import('../src/store/useChatStore.ts');
const { useProfileStore } = await import('../src/store/useProfileStore.ts');
const {
  useGoalRunStore,
  setGoalRunScope,
  releaseGoalRunScope,
} = await import('../src/store/useGoalRunStore.ts');
const { applyGoalRunEvent, clearGoalStreamTracking, subscribeGoalEventStream } = await import(
  '../src/lib/goalEventStream.ts'
);

test('Goal stream uses authenticated fetch and resumes its cursor after reconnect', async () => {
  const previousFetch = globalThis.fetch;
  const requests = [];
  const sessionId = 'f01-stream-auth';
  const event = { seq: 17, id: 'f01-stream-auth:17', ts: Date.now(), runId: 'f01-run', profileId: 'default', sessionId, type: 'text_delta', text: 'fixture' };
  globalThis.fetch = async (input, init) => {
    requests.push({ url: new URL(String(input)), headers: new Headers(init.headers), signal: init.signal });
    const first = requests.length === 1;
    return new Response(new ReadableStream({
      start(controller) {
        if (first) {
          const text = `event: run_event\ndata: ${JSON.stringify(event)}\n\n`;
          controller.enqueue(new TextEncoder().encode(text.slice(0, 13)));
          controller.enqueue(new TextEncoder().encode(text.slice(13)));
          controller.close();
        } else init.signal.addEventListener('abort', () => controller.close(), { once: true });
      },
    }), { status: 200 });
  };
  let stop;
  try {
    stop = subscribeGoalEventStream({ profileId: 'default', sessionId });
    await waitFor(() => requests.length === 2, 'SSE reconnect', 3000);
    assert.equal(requests[0].headers.get('X-Cortex-UI-Secret'), 'a'.repeat(64));
    assert.equal(requests[1].headers.get('X-Cortex-UI-Secret'), 'a'.repeat(64));
    assert.equal(requests[0].url.searchParams.get('afterSeq'), '0');
    assert.equal(requests[1].url.searchParams.get('afterSeq'), '17');
    assert.equal(requests[1].url.searchParams.get('profile'), 'default');
    assert.ok(!requests[1].url.href.includes('a'.repeat(64)), 'credential is not in the URL');
  } finally {
    stop?.();
    globalThis.fetch = previousFetch;
  }
  assert.equal(requests[1].signal.aborted, true, 'disposing aborts the active stream');
});

test('applyGoalRunEvent streams text, tools, incremental output, subagents, delegations, and enforces scope/dedupe/version guards', () => {
  useProfileStore.setState({ currentProfileId: 'default' });
  const sessionId = 'sess-ui-stream';
  useChatStore.setState({
    sessions: [
      {
        id: sessionId,
        title: 'Goal Live UI Test',
        lastUpdated: '刚刚',
        lastUpdatedAt: Date.now(),
        messages: [],
      },
    ],
    activeSessionId: sessionId,
  });
  const token = setGoalRunScope({ profileId: 'default', sessionId });
  const runId = 'run-ui-1';
  clearGoalStreamTracking(runId);

  try {
    const scope = { profileId: 'default', sessionId };

    // 1. Cross-session / cross-profile events are strictly rejected
    assert.equal(
      applyGoalRunEvent(
        {
          seq: 1,
          id: 'cross-1',
          ts: Date.now(),
          runId: 'run-other',
          profileId: 'default',
          sessionId: 'sess-other',
          type: 'text_delta',
          text: 'leak',
        },
        scope
      ),
      false
    );
    assert.equal(
      applyGoalRunEvent(
        {
          seq: 2,
          id: 'cross-2',
          ts: Date.now(),
          runId: 'run-other-p',
          profileId: 'other-profile',
          sessionId,
          type: 'text_delta',
          text: 'leak',
        },
        scope
      ),
      false
    );

    // 2. Lifecycle + Round 1 streaming text_delta + tool_start + tool_output + tool_finish
    assert.equal(
      applyGoalRunEvent(
        {
          seq: 3,
          id: `${runId}:3`,
          ts: Date.now(),
          runId,
          profileId: 'default',
          sessionId,
          goalVersion: 1,
          type: 'run_status',
          status: 'running',
          title: '继续修复',
        },
        scope
      ),
      true
    );
    assert.equal(
      applyGoalRunEvent(
        {
          seq: 4,
          id: `${runId}:4`,
          ts: Date.now(),
          runId,
          profileId: 'default',
          sessionId,
          goalVersion: 1,
          round: 1,
          taskId: 't1',
          taskTitle: '检查并运行测试',
          type: 'task_start',
          steps: [
            { id: 't1', title: '检查并运行测试', status: 'running' },
            { id: 't2', title: '修复并验证', status: 'pending' },
          ],
        },
        scope
      ),
      true
    );
    applyGoalRunEvent(
      {
        seq: 5,
        id: `${runId}:5`,
        ts: Date.now(),
        runId,
        profileId: 'default',
        sessionId,
        goalVersion: 1,
        type: 'text_delta',
        text: '正在检查',
      },
      scope
    );
    // Duplicate event ID must be ignored (no duplicate text!)
    assert.equal(
      applyGoalRunEvent(
        {
          seq: 5,
          id: `${runId}:5`,
          ts: Date.now(),
          runId,
          profileId: 'default',
          sessionId,
          goalVersion: 1,
          type: 'text_delta',
          text: '正在检查',
        },
        scope
      ),
      false
    );
    applyGoalRunEvent(
      {
        seq: 6,
        id: `${runId}:6`,
        ts: Date.now(),
        runId,
        profileId: 'default',
        sessionId,
        goalVersion: 1,
        type: 'text_delta',
        text: '测试输出。',
      },
      scope
    );

    applyGoalRunEvent(
      {
        seq: 7,
        id: `${runId}:7`,
        ts: Date.now(),
        runId,
        profileId: 'default',
        sessionId,
        goalVersion: 1,
        type: 'tool_start',
        toolId: 'bash-1',
        toolName: 'bash',
        command: 'npm test',
      },
      scope
    );

    let msg = useChatStore
      .getState()
      .sessions.find((s) => s.id === sessionId)
      ?.messages.find((m) => m.id === `goal-run-${runId}`);
    assert.ok(msg);
    assert.equal(msg.content, '正在检查测试输出。');
    assert.equal(msg.toolCalls?.length, 1);
    assert.equal(msg.toolCalls?.[0].status, 'running');

    // Incremental tool output before finish
    applyGoalRunEvent(
      {
        seq: 8,
        id: `${runId}:8`,
        ts: Date.now(),
        runId,
        profileId: 'default',
        sessionId,
        goalVersion: 1,
        type: 'tool_output',
        toolId: 'bash-1',
        toolName: 'bash',
        output: 'chunk 1',
        replace: true,
      },
      scope
    );
    msg = useChatStore
      .getState()
      .sessions.find((s) => s.id === sessionId)
      ?.messages.find((m) => m.id === `goal-run-${runId}`);
    assert.equal(msg?.toolCalls?.[0].status, 'running');
    assert.equal(msg?.toolCalls?.[0].output, 'chunk 1');

    // Tool finish
    applyGoalRunEvent(
      {
        seq: 9,
        id: `${runId}:9`,
        ts: Date.now(),
        runId,
        profileId: 'default',
        sessionId,
        goalVersion: 1,
        type: 'tool_finish',
        toolId: 'bash-1',
        toolName: 'bash',
        status: 'completed',
        durationMs: 320,
        output: 'chunk 1\nall passed',
        exitCode: 0,
      },
      scope
    );

    // Real internal subagent running -> completed + separate cross-Profile delegation
    applyGoalRunEvent(
      {
        seq: 10,
        id: `${runId}:10`,
        ts: Date.now(),
        runId,
        profileId: 'default',
        sessionId,
        goalVersion: 1,
        type: 'subagent_event',
        subagentId: 'sub-1',
        role: 'scout',
        task: '检查模块依赖',
        status: 'running',
      },
      scope
    );
    assert.equal(useGoalRunStore.getState().goal?.subagentRunningCount, 1);
    assert.equal(useGoalRunStore.getState().goal?.subagentFinishedCount, 0);

    applyGoalRunEvent(
      {
        seq: 11,
        id: `${runId}:11`,
        ts: Date.now(),
        runId,
        profileId: 'default',
        sessionId,
        goalVersion: 1,
        type: 'subagent_event',
        subagentId: 'sub-1',
        role: 'scout',
        task: '检查模块依赖',
        status: 'completed',
        note: '无异常',
      },
      scope
    );
    assert.equal(useGoalRunStore.getState().goal?.subagentRunningCount, 0);
    assert.equal(useGoalRunStore.getState().goal?.subagentFinishedCount, 1);

    applyGoalRunEvent(
      {
        seq: 12,
        id: `${runId}:12`,
        ts: Date.now(),
        runId,
        profileId: 'default',
        sessionId,
        goalVersion: 1,
        type: 'delegation_event',
        handoffId: 'ho-1',
        fromProfileId: 'default',
        toProfileId: 'research',
        task: '核查外部资料',
        status: 'in_review',
      },
      scope
    );

    // Goal edited to v2 -> stale v1 event MUST be rejected!
    applyGoalRunEvent(
      {
        seq: 13,
        id: `${runId}:13`,
        ts: Date.now(),
        runId,
        profileId: 'default',
        sessionId,
        goalVersion: 2,
        type: 'run_status',
        status: 'running',
        title: '修改后的 v2 目标',
      },
      scope
    );
    assert.equal(
      applyGoalRunEvent(
        {
          seq: 14,
          id: `${runId}:14`,
          ts: Date.now(),
          runId,
          profileId: 'default',
          sessionId,
          goalVersion: 1,
          type: 'run_status',
          status: 'blocked',
          reason: 'stale v1 failure',
        },
        scope
      ),
      false
    );
    assert.equal(useGoalRunStore.getState().goal?.status, 'running');
    assert.equal(useGoalRunStore.getState().goal?.title, '修改后的 v2 目标');

    msg = useChatStore
      .getState()
      .sessions.find((s) => s.id === sessionId)
      ?.messages.find((m) => m.id === `goal-run-${runId}`);
    assert.equal(msg?.subagents?.length, 1);
    assert.equal(msg?.delegations?.length, 1);
    assert.equal(msg?.toolCalls?.[0].status, 'completed');
    assert.equal(msg?.toolCalls?.[0].exitCode, 0);
  } finally {
    releaseGoalRunScope(token);
  }
});
