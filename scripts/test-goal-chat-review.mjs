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
