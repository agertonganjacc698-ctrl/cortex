import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { build } = require(require.resolve('esbuild', { paths: [path.dirname(require.resolve('vite'))] }));
const compiled = await build({ stdin: { resolveDir: process.cwd(), loader: 'jsx', contents: `
  import React from 'react';
  import { renderToStaticMarkup } from 'react-dom/server';
  import { RunEffectReview } from './src/components/chat/RunEffectReview.tsx';
  export function render(run) { return renderToStaticMarkup(<RunEffectReview run={run} onReview={async () => {}} />); }
` }, bundle: true, platform: 'node', format: 'cjs', write: false });
const module = { exports: {} };
new Function('module', 'exports', 'require', compiled.outputFiles[0].text)(module, module.exports, createRequire(import.meta.url));
const render = module.exports.render;
test('unknown step presents the three explicit review options', () => {
  const run = { id: 'run', sessionId: 'chat', status: 'blocked', goal: { version: 1 },
    plan: { version: 1, tasks: [{ id: 'task', title: '实际写入', action: { id: 'action', attempt: 1, effect: 'unknown' } }] } };
  const html = render(run);
  assert.match(html, /执行结果未知/);
  assert.match(html, /这一步已完成/);
  assert.match(html, /确认没有执行，允许重试/);
  assert.match(html, /仍不确定，保持暂停/);
  assert.equal(render({ ...run, status: 'running' }), '');
});
test('command completion asks for manual review and never labels it passed', () => {
  const run = { id: 'run', sessionId: 'chat', status: 'paused', goal: { version: 1 }, plan: { version: 1, tasks: [] },
    verificationActions: [{ id: 'v1', criterionId: 'c1', attempt: 1, effect: 'unknown', command: 'test -f output' }] };
  const html = render(run);
  assert.match(html, /命令已执行，转人工验收/);
  assert.doesNotMatch(html, /验收通过/);
});
