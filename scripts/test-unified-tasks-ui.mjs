import assert from 'node:assert/strict';
import { registerTestCore, testCoreFetch as fetch } from './test-support/core-auth.mjs';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createProfileRegistry } from '../server/profiles.mjs';
import { createRunRecord, createRunStore } from '../server/run-store.mjs';
import {
  buildUnifiedTasksUrl,
  classifyUnifiedViewState,
  createUnifiedTasksController,
  formatExecutionStatus,
  formatSourceErrorHint,
  formatSourceLabel,
  formatVerificationStatus,
  resolveCoreHttpBase,
  resolveVerifiedLinks,
} from '../src/lib/unifiedTasks.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', reject);
  });
}

function makeSources(overrides = {}) {
  return {
    kanban: { status: 'ok', count: 0, truncated: false, error: null },
    runs: { status: 'ok', count: 0, truncated: false, error: null },
    stagedWorkflows: { status: 'ok', count: 0, truncated: false, partial: false, failedFiles: 0, error: null },
    subagents: { status: 'ok', count: 0, truncated: false, partial: false, failedFiles: 0, error: null },
    handoffs: { status: 'ok', count: 0, truncated: false, error: null },
    ...overrides,
  };
}

function makeResponse(profileScope, records = [], opts = {}) {
  return {
    schemaVersion: 1,
    readOnly: true,
    snapshotSemantics: 'best_effort_non_atomic',
    profileScope,
    generatedAt: '2026-11-24T08:00:00.000Z',
    truncated: Boolean(opts.truncated),
    totalReturned: records.length,
    sources: makeSources(opts.sources),
    records,
  };
}

function makeRecord(overrides = {}) {
  return {
    recordKey: 'kanban:alpha:t_1',
    source: 'kanban',
    rawId: 't_1',
    profileScope: 'alpha',
    profileAttribution: 'physical_store',
    title: '示例任务',
    rawStatus: 'ready',
    verificationStatus: 'unknown',
    updatedAt: '2026-11-24T08:00:00.000Z',
    verifiedLinks: [],
    evidenceRefs: { assignment: null, report: null, review: null },
    meta: {},
    ...overrides,
  };
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('1. Normal load, manual refresh, URL scope, and detail selection by recordKey', async () => {
  assert.equal(resolveCoreHttpBase('ws://127.0.0.1:9999/agent'), 'http://127.0.0.1:9999');
  assert.equal(resolveCoreHttpBase('wss://core.example.com/agent/'), 'https://core.example.com');
  assert.equal(
    buildUnifiedTasksUrl('alpha', { baseUrl: 'http://127.0.0.1:8765', includeArchived: true }),
    'http://127.0.0.1:8765/api/tasks/unified?profile=alpha&includeArchived=1'
  );

  const calls = [];
  const recA = makeRecord({
    recordKey: 'kanban:alpha:t_1',
    rawId: 't_1',
    title: '目标卡',
    verifiedLinks: [
      { relation: 'drives_goal_run', targetRecordKey: 'run:alpha:r_1', evidenceField: 'tasks.goal_run_id' },
      { relation: 'parent_of_kanban_card', targetRecordKey: 'kanban:alpha:t_missing', evidenceField: 'task_links.child_id' },
    ],
  });
  const recB = makeRecord({
    recordKey: 'run:alpha:r_1',
    source: 'run',
    rawId: 'r_1',
    title: '目标运行',
  });

  const controller = createUnifiedTasksController({
    initialProfileId: 'alpha',
    fetchImpl: async (url) => {
      calls.push(String(url));
      return jsonResponse(makeResponse('alpha', [recA, recB]));
    },
  });

  const ok = await controller.refresh();
  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /profile=alpha/);

  controller.selectRecord('kanban:alpha:t_1');
  assert.equal(controller.getState().selectedRecordKey, 'kanban:alpha:t_1');

  const resolved = resolveVerifiedLinks(recA, controller.getState().data.records);
  assert.equal(resolved.length, 2);
  assert.equal(resolved[0].available, true);
  assert.equal(resolved[0].targetRecord.recordKey, 'run:alpha:r_1');
  assert.equal(resolved[1].available, false);
  assert.match(resolved[1].unavailableReason, /未在当前返回结果中/);

  // Refresh preserves selection if still returned
  await controller.refresh();
  assert.equal(calls.length, 2);
  assert.equal(controller.getState().selectedRecordKey, 'kanban:alpha:t_1');
  controller.dispose();
});

test('2. Fast Profile switching aborts/drops slow old Profile response and prevents stale overwrite', async () => {
  const resolvers = new Map();
  let abortedCount = 0;

  const fetchImpl = (url, init) => {
    const u = new URL(String(url));
    const profile = u.searchParams.get('profile');
    return new Promise((resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        abortedCount += 1;
        // Deliberately test late resolution even when abort fired in one case,
        // and real AbortError in another:
        if (profile === 'alpha') {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        }
      });
      resolvers.set(profile, { resolve, reject });
    });
  };

  const controller = createUnifiedTasksController({
    initialProfileId: 'alpha',
    fetchImpl,
  });

  // Start slow alpha fetch
  const pAlpha = controller.refresh();
  assert.equal(controller.getState().loading, true);

  // Switch rapidly to beta: must immediately clear alpha state and abort alpha request
  controller.setProfile('beta', { autoLoad: false });
  assert.equal(controller.getState().profileId, 'beta');
  assert.equal(controller.getState().data, null);
  assert.equal(controller.getState().selectedRecordKey, null);
  assert.equal(abortedCount, 1);

  const pBeta = controller.refresh();
  // Resolve beta first
  resolvers.get('beta').resolve(
    jsonResponse(
      makeResponse('beta', [makeRecord({ recordKey: 'run:beta:r_b', source: 'run', rawId: 'r_b', profileScope: 'beta', title: 'Beta 记录' })])
    )
  );
  await pBeta;
  await pAlpha;

  assert.equal(controller.getState().data.profileScope, 'beta');
  assert.equal(controller.getState().data.records[0].title, 'Beta 记录');

  // Now simulate slow non-aborting response for beta when switching to gamma (and gamma fails!)
  controller.setProfile('gamma', { autoLoad: false });
  // Even before gamma finishes, beta data must be gone
  assert.equal(controller.getState().data, null);

  let lateResolveBeta;
  const controller2 = createUnifiedTasksController({
    initialProfileId: 'beta',
    fetchImpl: (url) => {
      const profile = new URL(String(url)).searchParams.get('profile');
      if (profile === 'beta') {
        return new Promise((resolve) => {
          lateResolveBeta = resolve;
        });
      }
      return Promise.resolve(jsonResponse({ error: 'profile not found' }, 404));
    },
  });

  const slowBeta = controller2.refresh();
  controller2.setProfile('gamma', { autoLoad: false });
  const failedGamma = await controller2.refresh();
  assert.equal(failedGamma, false);
  assert.equal(controller2.getState().data, null);
  assert.match(controller2.getState().error, /profile not found/);

  // Late beta response arrives AFTER gamma failed — must NOT overwrite gamma's error state!
  lateResolveBeta(
    jsonResponse(
      makeResponse('beta', [makeRecord({ recordKey: 'run:beta:late', profileScope: 'beta', title: '迟到旧数据' })])
    )
  );
  await slowBeta;
  assert.equal(controller2.getState().profileId, 'gamma');
  assert.equal(controller2.getState().data, null);
  assert.match(controller2.getState().error, /profile not found/);

  controller.dispose();
  controller2.dispose();
});

test('3. View state classification: empty, not_initialized, partial_error (incl. WAL_COMPANION_MISSING), request_error', () => {
  // Overall request error
  const reqErr = classifyUnifiedViewState({ loading: false, error: '无法连接 Cortex Core', data: null });
  assert.equal(reqErr.kind, 'request_error');

  // All 5 sources not_initialized
  const allUninit = classifyUnifiedViewState({
    loading: false,
    error: null,
    data: makeResponse('fresh', [], {
      sources: {
        kanban: { status: 'not_initialized', count: 0, truncated: false, error: null },
        runs: { status: 'not_initialized', count: 0, truncated: false, error: null },
        stagedWorkflows: { status: 'not_initialized', count: 0, truncated: false, partial: false, failedFiles: 0, error: null },
        subagents: { status: 'not_initialized', count: 0, truncated: false, partial: false, failedFiles: 0, error: null },
        handoffs: { status: 'not_initialized', count: 0, truncated: false, error: null },
      },
    }),
  });
  assert.equal(allUninit.kind, 'not_initialized');

  // Legitimate empty list (at least one source ok, 0 records, 0 errors)
  const empty = classifyUnifiedViewState({
    loading: false,
    error: null,
    data: makeResponse('default', []),
  });
  assert.equal(empty.kind, 'empty');

  // Partial source error: Kanban WAL_COMPANION_MISSING while Runs is healthy
  const walMeta = {
    status: 'error',
    count: 0,
    truncated: false,
    error: { code: 'WAL_COMPANION_MISSING', message: 'Kanban WAL 数据库缺少伴随文件' },
  };
  const partial = classifyUnifiedViewState({
    loading: false,
    error: null,
    data: makeResponse(
      'default',
      [makeRecord({ recordKey: 'run:default:r1', source: 'run', rawId: 'r1', profileScope: 'default' })],
      { sources: { kanban: walMeta } }
    ),
  });
  assert.equal(partial.kind, 'partial_error');
  assert.equal(partial.erroredSources.length, 1);
  assert.match(formatSourceErrorHint('kanban', walMeta), /只读受限/);
  assert.match(formatSourceErrorHint('kanban', walMeta), /不.*自动建库|避免写入/);
});

test('4. Status honesty: completed/done NEVER renders as 已验收通过', () => {
  for (const raw of ['completed', 'done', 'COMPLETED', 'DONE']) {
    const exec = formatExecutionStatus(raw);
    assert.equal(exec.label, '执行已完成');
    assert.equal(exec.label.includes('验收通过'), false);
  }

  const unknownVerify = formatVerificationStatus('unknown');
  assert.equal(unknownVerify.label, '未知');
  assert.equal(unknownVerify.label.includes('通过'), false);

  assert.equal(formatVerificationStatus('passed').label, '验收通过');
  assert.equal(formatVerificationStatus('partial').label, '验收部分通过');
  assert.equal(formatVerificationStatus('not_reviewed').label, '未验收');
  assert.equal(formatVerificationStatus('stale_review').label, '验收属于过期尝试');
  assert.equal(formatVerificationStatus('automated_passed').label, '自动验证通过');
  assert.equal(formatVerificationStatus('manual_passed').label, '人工验收通过');
  assert.equal(formatSourceLabel('kanban'), '看板卡片');
  assert.equal(formatSourceLabel('handoff'), '跨 Profile 交接');
});

test('5. Same rawId across distinct sources never overwrites, and truncation is preserved', async () => {
  const sharedRawId = 'same-id-1';
  const records = [
    makeRecord({ recordKey: 'kanban:alpha:same-id-1', source: 'kanban', rawId: sharedRawId, title: '看板版本' }),
    makeRecord({ recordKey: 'run:alpha:same-id-1', source: 'run', rawId: sharedRawId, title: 'Run 版本' }),
    makeRecord({ recordKey: 'subagent:alpha:s1:same-id-1', source: 'subagent', rawId: sharedRawId, title: 'Subagent 版本' }),
  ];

  const controller = createUnifiedTasksController({
    initialProfileId: 'alpha',
    fetchImpl: async () =>
      jsonResponse(
        makeResponse('alpha', records, {
          truncated: true,
          sources: {
            kanban: { status: 'ok', count: 1, truncated: false, error: null },
            runs: { status: 'ok', count: 1, truncated: true, error: null },
          },
        })
      ),
  });

  await controller.refresh();
  const state = controller.getState();
  assert.equal(state.data.records.length, 3);
  assert.deepEqual(
    state.data.records.map((r) => r.recordKey),
    ['kanban:alpha:same-id-1', 'run:alpha:same-id-1', 'subagent:alpha:s1:same-id-1']
  );

  const cls = classifyUnifiedViewState(state);
  assert.equal(cls.isTruncated, true);
  assert.deepEqual(cls.truncatedSources, ['runs']);

  // Selecting by recordKey distinguishes same rawId cleanly
  controller.selectRecord('run:alpha:same-id-1');
  const selected = state.data.records.find(
    (r) => r.recordKey === controller.getState().selectedRecordKey
  );
  assert.equal(selected.title, 'Run 版本');
  controller.dispose();
});

test('6. Frontend controller end-to-end against isolated workspace cortex-core.mjs HTTP', async () => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-utv-ui-http-'));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-utv-ui-ws-'));
  const cortexDir = path.join(tempHome, '.cortex');
  fs.mkdirSync(cortexDir, { recursive: true });

  const reg = createProfileRegistry({ rootDir: cortexDir });
  reg.create({ id: 'alpha' });
  reg.create({ id: 'fresh' });
  const fresh = reg.resolve('fresh');

  const runStore = createRunStore(cortexDir);
  runStore.createRun({
    ...createRunRecord({ id: 'r-ui-1', mode: 'goal', prompt: '真实 Core 联调记录', profileId: 'alpha' }),
    status: 'completed',
    verification: null,
    review: null,
  });

  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  registerTestCore(baseUrl, tempHome);
  const child = spawn(process.execPath, ['server/cortex-core.mjs'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      HOME: tempHome,
      CORTEX_PORT: String(port),
      CORTEX_WORKSPACE: workspace,
      CORTEX_DASHBOARD: '0',
      CORTEX_ALLOW_MULTI: '1',
      CORTEX_KANBAN_AUTOSTART: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let logs = '';
  child.stdout.on('data', (chunk) => { logs += chunk.toString(); });
  child.stderr.on('data', (chunk) => { logs += chunk.toString(); });

  try {
    const start = Date.now();
    while (Date.now() - start < 10_000) {
      try {
        const probe = await fetch(`${baseUrl}/api/profiles`);
        if (probe.ok) break;
      } catch {
        // wait
      }
      await new Promise((r) => setTimeout(r, 120));
    }

    const controller = createUnifiedTasksController({
      initialProfileId: 'alpha',
      getBaseUrl: () => baseUrl,
      fetchImpl: fetch,
    });

    // 1) alpha loads real completed-but-unverified run
    const loadedAlpha = await controller.refresh();
    assert.equal(loadedAlpha, true, `expected alpha load ok, logs: ${logs}`);
    const alphaState = controller.getState();
    assert.equal(alphaState.data.profileScope, 'alpha');
    assert.equal(alphaState.data.records.length, 1);
    assert.equal(alphaState.data.records[0].recordKey, 'run:alpha:r-ui-1');
    assert.equal(formatExecutionStatus(alphaState.data.records[0].rawStatus).label, '执行已完成');
    assert.equal(formatVerificationStatus(alphaState.data.records[0].verificationStatus).label, '未知');

    // 2) switch to fresh -> clears alpha, loads empty (runs.json exists) without creating fresh kanban.db
    controller.setProfile('fresh', { autoLoad: false });
    assert.equal(controller.getState().data, null);
    const loadedFresh = await controller.refresh();
    assert.equal(loadedFresh, true);
    assert.equal(controller.getState().data.records.length, 0);
    assert.equal(controller.getState().data.sources.kanban.status, 'not_initialized');
    assert.equal(fs.existsSync(path.join(fresh.stateDir, 'kanban.db')), false);

    // 3) switch to nonexistent profile -> real HTTP 404, no stale records kept
    controller.setProfile('__nonexistent__', { autoLoad: false });
    const loadedMissing = await controller.refresh();
    assert.equal(loadedMissing, false);
    assert.equal(controller.getState().data, null);
    assert.ok(controller.getState().error);

    controller.dispose();
  } finally {
    try { child.kill('SIGTERM'); } catch {}
    await new Promise((r) => setTimeout(r, 150));
    fs.rmSync(tempHome, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
