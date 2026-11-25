import test from 'node:test';
import assert from 'node:assert/strict';
import { loadRuntime } from './live-transport-harness.mjs';

await loadRuntime();
const React = await import('react');
const { renderToStaticMarkup } = await import('react-dom/server');
const { GoalReview, needsGoalReview } = await import('../src/components/chat/GoalReview.tsx');

const checks = [
  { id: 'file', description: '文件存在', status: 'passed', actual: '找到文件' },
  { id: 'manual', description: '内容符合要求', status: 'manual', expected: '可读', evidence: '交付摘要' },
];

test('only a goal awaiting actual manual checks offers review', () => {
  const run = { mode: 'goal', autoStart: true, status: 'awaiting_review', verification: { checks } };
  assert.equal(needsGoalReview(run), true);
  for (const variant of [
    { ...run, mode: 'plan' },
    { ...run, status: 'completed' },
    { ...run, status: 'blocked' },
    { ...run, autoStart: false },
    { ...run, verification: { checks: checks.slice(0, 1) } },
    { ...run, verification: null },
  ]) assert.equal(needsGoalReview(variant), false);
});

test('review renders criteria and evidence with explicit actions and required approval note', () => {
  const html = renderToStaticMarkup(React.createElement(GoalReview, {
    checks, busy: false, error: null, onReview() {},
  }));
  for (const text of ['文件存在', '找到文件', '内容符合要求', '可读', '交付摘要', '待人工判断', '验收通过', '驳回']) {
    assert.ok(html.includes(text), text);
  }
  assert.match(html, /<button[^>]*disabled=""[^>]*>验收通过/);
  assert.match(html, /<button(?![^>]*\sdisabled=)[^>]*>驳回/);
});

test('review clients carry displayed versions and the exact verification snapshot', async () => {
  const fs = await import('node:fs');
  const chatSource = fs.readFileSync(new URL('../src/components/chat/RunPanel.tsx', import.meta.url), 'utf8');
  const drawerSource = fs.readFileSync(new URL('../src/components/kanban/KanbanCardDrawer.tsx', import.meta.url), 'utf8');
  assert.match(chatSource, /goalVersion: subject\.goal\?\.version,\s*planVersion: subject\.plan\?\.version,\s*verification: subject\.verification/);
  assert.match(drawerSource, /goalVersion: runDetail\?\.goalVersion \?\? null,\s*planVersion: runDetail\?\.plan\?\.version \?\? null,\s*verification: runDetail\?\.verificationSnapshot/);
  const { normalizeGoalRun, reviewRun } = await import('../src/lib/kanban.ts');
  const snapshot = { at: 'same-time', checks: [{ id: 'one', status: 'manual', extra: 'preserved' }] };
  const run = normalizeGoalRun({ id: 'run', status: 'awaiting_review', goal: { version: 2 }, plan: { version: 3 }, verification: snapshot });
  assert.deepEqual(run.verificationSnapshot, snapshot);
  const originalFetch = globalThis.fetch;
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url, body: JSON.parse(init.body) };
    return new Response(JSON.stringify({ run: { id: 'run', status: 'completed' } }), { status: 200 });
  };
  try {
    await reviewRun('run', { approved: true, note: 'checked', goalVersion: run.goalVersion, planVersion: run.plan.version, verification: run.verificationSnapshot, criterionIds: ['one'] }, 'default');
    assert.match(captured.url, /\/api\/runs\/run\/review\?profile=default/);
    assert.deepEqual(captured.body, { approved: true, note: 'checked', goalVersion: 2, planVersion: 3, verification: snapshot, criterionIds: ['one'] });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
