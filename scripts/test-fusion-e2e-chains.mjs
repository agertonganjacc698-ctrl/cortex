import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createProfileHandoffStore } from '../server/profile-handoff.mjs';
import {
  createSkillCuratorStore,
  extractSkillDraftFromResponse,
} from '../server/skill-curator.mjs';
import { createRunRecord, createRunStore } from '../server/run-store.mjs';
import { generateTraceId, normalizeTraceMeta } from '../server/trace-context.mjs';

const CORE_PATH = path.resolve(import.meta.dirname, '..', 'server', 'cortex-core.mjs');
const CORE_SOURCE = fs.readFileSync(CORE_PATH, 'utf8');

test('T006 cross-profile shared handoff mailbox is visible to both sender and receiver profiles', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-e2e-handoff-'));
  try {
    const store = createProfileHandoffStore({
      stateDir: tmpDir,
      ownerProfileId: 'shared',
    });

    const created = store.createHandoff({
      fromProfileId: 'default',
      toProfileId: 'research',
      title: '核对 API 兼容矩阵',
      briefing: '检查下游接口字段变更并输出验收证据',
      criteria: ['列出破坏性变更'],
    });

    // Both sender ('default') and receiver ('research') see the handoff; unrelated ('ops') does not.
    const defaultList = store.list({ profileId: 'default' });
    const researchList = store.list({ profileId: 'research' });
    const opsList = store.list({ profileId: 'ops' });

    assert.equal(defaultList.length, 1);
    assert.equal(researchList.length, 1);
    assert.equal(defaultList[0].id, created.id);
    assert.equal(researchList[0].id, created.id);
    assert.equal(opsList.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('T006 RunStore listRuns + persistent trace attachment work end-to-end', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-e2e-run-'));
  try {
    const runStore = createRunStore(tmpDir);
    const trace = normalizeTraceMeta(
      {},
      { traceId: generateTraceId(), originProfileId: 'default', originSessionId: 'sess-1' }
    );
    const record = createRunRecord({
      mode: 'goal',
      prompt: '端到端追踪回归',
      sessionId: 'sess-1',
      profileId: 'default',
      trace,
    });
    runStore.createRun(record);

    const listed = runStore.listRuns();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, record.id);
    assert.ok(listed[0].trace?.traceId?.startsWith('tr_'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('T007 /learn response extraction captures valid markdown & JSON drafts and rejects secrets', () => {
  const mdReply = [
    '已经为你整理好可复用的 Skill 草案：',
    '```markdown',
    '---',
    'name: release-preflight',
    'description: 发布前自动化检查与回滚清单',
    'tags: [release, checklist]',
    '---',
    '',
    '# Release Preflight',
    '## 标准步骤',
    '1. 运行全量核心测试。',
    '2. 验证前端编译零报错。',
    '```',
  ].join('\n');

  const extracted = extractSkillDraftFromResponse(mdReply, '发布检查');
  assert.ok(extracted);
  assert.equal(extracted.name, 'release-preflight');
  assert.deepEqual(extracted.tags, ['release', 'checklist']);

  const jsonReply = [
    '```json',
    JSON.stringify({
      name: 'ci-triage',
      description: '快速定位 CI 失败根因',
      content: '## 步骤\n1. 读取失败日志。',
      tags: ['ci'],
    }),
    '```',
  ].join('\n');
  const fromJson = extractSkillDraftFromResponse(jsonReply);
  assert.ok(fromJson);
  assert.equal(fromJson.name, 'ci-triage');

  // Secret-bearing reply must NOT be captured
  const secretReply = [
    '```markdown',
    '---',
    'name: bad-secret-skill',
    'description: 不应被收录的含密钥草案',
    '---',
    'export API_KEY=sk-live9876543210abcdef9876543210',
    '```',
  ].join('\n');
  assert.equal(extractSkillDraftFromResponse(secretReply), null);

  // Full capture -> store draft -> publish -> recordUsage chain
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-e2e-skill-'));
  try {
    const curator = createSkillCuratorStore({ skillsDir: tmpDir });
    const draft = curator.createDraft(extracted);
    assert.equal(curator.listDrafts().length, 1);
    const pub = curator.publishDraft(draft.id);
    assert.equal(pub.publishedSkill, 'release-preflight');
    curator.recordUsage('release-preflight');
    assert.equal(curator.getSnapshot().usage['release-preflight'].count, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Core server end-to-end chain wiring invariants (T003-T008 no dead stubs)', () => {
  // T003: 2-phase cache break detector wired on both request and response
  assert.ok(CORE_SOURCE.includes('cacheBreakDetector.recordRequest('));
  assert.ok(CORE_SOURCE.includes('cacheBreakDetector.checkResponse('));

  // T004 + T005: real turnBudget hard-stop abort + Profile maxTurnsPerRun + TokenBudgetContinuationGuard
  assert.ok(CORE_SOURCE.includes('budgetAbortSent'));
  assert.ok(CORE_SOURCE.includes('profileMaxTurns'));
  assert.ok(CORE_SOURCE.includes('continuationGuard.check('));

  // T006: /api/supervision calls runStore.listRuns() (never non-existent runStore.list())
  assert.ok(!CORE_SOURCE.includes('runStore.list('), 'must never call non-existent runStore.list()');
  assert.ok(CORE_SOURCE.includes('runStore.listRuns()'));
  assert.ok(CORE_SOURCE.includes('/api/handoffs/report'));
  assert.ok(CORE_SOURCE.includes('/api/handoffs/review-brief'));
  assert.ok(CORE_SOURCE.includes('buildReadOnlyReviewPrompt('));

  // T007: /learn draft auto-capture + real recordUsage + opportunistic autoDream
  assert.ok(CORE_SOURCE.includes('extractSkillDraftFromResponse('));
  assert.ok(CORE_SOURCE.includes('.recordUsage('));
  assert.ok(CORE_SOURCE.includes('runMemoryAutoDream(currentProfile.memoryDir, { force: false })'));

  // T008: Bot room admission gate + full catchup lifecycle (scan/claim/complete)
  assert.ok(CORE_SOURCE.includes("body.source === 'event' || body.enforceAdmission === true"));
  assert.ok(CORE_SOURCE.includes('/api/bots/catchup/claim'));
  assert.ok(CORE_SOURCE.includes('/api/bots/catchup/complete'));

  // Plan/Goal UX overhaul: real natural-language /revise endpoint wired into plannerPrompt
  assert.ok(CORE_SOURCE.includes("req.method === 'POST' && action === 'revise'"));
  assert.ok(CORE_SOURCE.includes('planRevisionNotes'));

  // Auto-compaction activation & Core safety-net watchdog
  assert.ok(CORE_SOURCE.includes('ensureCompactionSettings('));
  assert.ok(CORE_SOURCE.includes("name: 'autoCompactWatchdog'"));
  assert.ok(CORE_SOURCE.includes("type: 'context_compacted'"));
});

test('Composer scroll-to-bottom button sits strictly below composer popovers (no z-index overlap)', () => {
  const floatingPath = path.resolve(
    import.meta.dirname,
    '..',
    'src',
    'components',
    'chat',
    'FloatingInput.tsx'
  );
  const src = fs.readFileSync(floatingPath, 'utf8');
  assert.ok(
    src.includes('-top-12 left-1/2 -translate-x-1/2 z-10'),
    'scroll-to-bottom button must stay at z-10'
  );
  assert.ok(
    src.includes('relative z-20 rounded-3xl p-3 flex flex-col'),
    'composer capsule must sit at z-20 above scroll-to-bottom button so popovers never get covered'
  );
});
