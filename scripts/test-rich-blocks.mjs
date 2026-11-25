/**
 * Synthetic render tests for the plan/decision rich-block views and the Bot
 * group-chat reply path.
 *
 * Run: node --test scripts/test-rich-blocks.mjs
 *
 * TSX is transpiled in-process through a Node loader hook, exactly like the
 * existing store tests, so no build step or Cortex Core is involved. All
 * content below is synthetic project-planning text.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && context.parentURL) {
      const direct = new URL(specifier, context.parentURL);
      if (!fs.existsSync(fileURLToPath(direct))) {
        for (const suffix of ['.ts', '.tsx', '/index.ts', '/index.tsx']) {
          const url = new URL(specifier + suffix, context.parentURL);
          if (fs.existsSync(fileURLToPath(url))) return nextResolve(url.href, context);
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith('file:') && new URL(url).pathname.endsWith('.css')) {
      return { format: 'module', source: 'export default {};', shortCircuit: true };
    }
    if (url.startsWith('file:') && /\.tsx?$/.test(new URL(url).pathname)) {
      const file = fileURLToPath(url);
      const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
        fileName: file,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
          esModuleInterop: true,
        },
      });
      return { format: 'module', source: outputText, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const React = await import('react');
const { renderToStaticMarkup } = await import('react-dom/server');
const { RichBlock } = await import('../src/components/chat/RichBlock.tsx');
const { MessageBubble } = await import('../src/components/bots/GroupChat.tsx');

function renderRich(raw, isStreaming = false) {
  return renderToStaticMarkup(
    React.createElement(RichBlock, { raw, isStreaming, keyHint: 1 })
  );
}

function renderBubble(message, names) {
  return renderToStaticMarkup(
    React.createElement(MessageBubble, {
      message,
      room: { members: ['bot-1', 'bot-2'] },
      names,
    })
  );
}

function outsideDetails(html) {
  return html.replace(/<details\b[\s\S]*?<\/details>/g, '');
}

const PLAN = {
  type: 'plan',
  title: '发布计划',
  outcome: '验收交付物',
  steps: [
    {
      title: '确认测试',
      body: '运行项目现有测试',
      verify: '测试通过，留存结果',
    },
    {
      title: '准备发布',
      body: '更新 **版本说明**',
      verify: 'README 链接可用',
    },
  ],
};

const DECISION = {
  type: 'decision',
  title: '发布方案',
  recommendation: '先发布测试版',
  options: [
    { title: '测试版', benefit: '尽早验证', tradeoff: '还需要一次正式发布' },
    { title: '正式版', benefit: '一步到位', tradeoff: '风险更高' },
  ],
};

test('plan renders outcome first, steps in order, and verify beside its step', () => {
  const html = renderRich(JSON.stringify(PLAN));

  assert.match(html, /cortex-rich-plan/);
  assert.match(html, /cortex-rich-plan-outcome/);
  assert.match(html, /cortex-rich-plan-step-verify/);
  assert.ok(html.includes('验收交付物'));
  assert.ok(html.includes('确认测试'));
  assert.ok(html.includes('运行项目现有测试'));
  assert.ok(html.includes('测试通过，留存结果'));
  assert.ok(html.includes('<strong>版本说明</strong>'), 'step body keeps Markdown rendering');

  // Outcome up front, then actions in contract order, each verify at its step.
  assert.ok(html.indexOf('验收交付物') < html.indexOf('确认测试'));
  assert.ok(html.indexOf('确认测试') < html.indexOf('测试通过，留存结果'));
  assert.ok(html.indexOf('测试通过，留存结果') < html.indexOf('准备发布'));
  assert.ok(html.indexOf('准备发布') < html.indexOf('README 链接可用'));

  assert.ok(!html.includes('cortex-rich-fallback'));
  assert.ok(!html.includes('check_circle'));
  assert.ok(!html.includes('已完成'));
  assert.ok(!html.includes('&quot;type&quot;'));
  assert.ok(!html.includes('"type":"plan"'));
});

test('plan with optional outcome/verify omitted still renders supplied fields only', () => {
  const html = renderRich(
    JSON.stringify({ type: 'plan', title: '最小计划', steps: [{ title: '检查 README', body: '核对公开链接' }] })
  );

  assert.match(html, /cortex-rich-plan/);
  assert.ok(html.includes('最小计划'));
  assert.ok(html.includes('检查 README'));
  assert.ok(html.includes('核对公开链接'));
  assert.ok(!html.includes('预期结果'));
  assert.ok(!html.includes('cortex-rich-plan-step-verify'));
});

test('decision shows recommendation before real option tradeoffs', () => {
  const html = renderRich(JSON.stringify(DECISION));

  assert.match(html, /cortex-rich-decision/);
  assert.match(html, /cortex-rich-decision-recommendation/);
  assert.ok(html.includes('先发布测试版'));
  assert.ok(html.includes('测试版'));
  assert.ok(html.includes('尽早验证'));
  assert.ok(html.includes('还需要一次正式发布'));
  assert.ok(html.includes('正式版'));
  assert.ok(html.includes('一步到位'));
  assert.ok(html.includes('风险更高'));
  assert.ok(html.includes('收益'));
  assert.ok(html.includes('代价'));

  assert.ok(html.indexOf('先发布测试版') < html.indexOf('尽早验证'));
  assert.ok(html.indexOf('尽早验证') < html.indexOf('风险更高'));
  assert.ok(!html.includes('cortex-rich-fallback'));
  assert.ok(!html.includes('&quot;type&quot;'));
  assert.ok(!html.includes('"type":"decision"'));
});

test('decision with a single real option and no recommendation is not invented', () => {
  const html = renderRich(
    JSON.stringify({
      type: 'decision',
      title: '方案对比',
      options: [{ title: '方案 A', tradeoff: '需要更多评审' }],
    })
  );

  assert.match(html, /cortex-rich-decision/);
  assert.ok(html.includes('方案 A'));
  assert.ok(html.includes('需要更多评审'));
  assert.ok(!html.includes('建议'));
});

test('invalid complete JSON uses a bounded fallback with raw source collapsed', () => {
  const raw = '{not json';
  const html = renderRich(raw);

  assert.match(html, /cortex-rich-fallback/);
  assert.ok(html.includes('无法解析的内容块'));
  assert.ok(html.includes('查看原始内容'));
  assert.match(html, /<details\b/);
  assert.doesNotMatch(html, /<details\b[^>]*\bopen\b/);
  assert.ok(html.includes('{not json'));

  const longRaw = `{"type":"plan","title":"${'x'.repeat(9000)}`;
  const longHtml = renderRich(longRaw);
  assert.ok(longHtml.includes('原始内容已截断'));
  assert.ok(!longHtml.includes('x'.repeat(4500)), 'raw source is capped');
  assert.ok(html.includes('查看原始内容'));
});

test('unknown block types keep the raw source out of view until expanded', () => {
  const raw = JSON.stringify({ type: 'experimental', title: '未支持', payload: 'synthetic' });
  const html = renderRich(raw);

  assert.ok(html.includes('不支持的内容块类型'));
  assert.match(html, /<details\b/);
  assert.doesNotMatch(html, /<details\b[^>]*\bopen\b/);
  assert.ok(html.includes('查看原始内容'));
  assert.ok(!outsideDetails(html).includes('experimental'));
  assert.ok(!outsideDetails(html).includes('synthetic'));
});

test('streaming partial plan renders progressively without exposing raw JSON', () => {
  const partial =
    '{"type":"plan","title":"发布计划","outcome":"验收交付物","steps":[{"title":"确认测试","body":"运行项目现有测试"';
  const html = renderRich(partial, true);

  assert.ok(html.includes('发布计划'));
  assert.ok(html.includes('验收交付物'));
  assert.ok(html.includes('确认测试'));
  assert.ok(html.includes('运行项目现有测试'));
  assert.ok(!html.includes('cortex-rich-fallback'));
  assert.ok(!html.includes('{'));
  assert.ok(!html.includes('&quot;'));
});

test('streaming malformed input and partial decision never throw or show raw JSON', () => {
  const broken = renderRich('{"type":', true);
  assert.ok(broken.includes('正在构建内容块'));
  assert.ok(!broken.includes('cortex-rich-fallback'));
  assert.ok(!broken.includes('{'));

  const partialDecision = renderRich(
    '{"type":"decision","title":"发布方案","recommendation":"先发布测试版","options":[{"title":"测试版","benefit":"尽',
    true
  );
  assert.ok(partialDecision.includes('先发布测试版'));
  assert.ok(partialDecision.includes('测试版'));
  assert.ok(!partialDecision.includes('cortex-rich-fallback'));
  assert.ok(!partialDecision.includes('{'));
});

test('incomplete complete blocks fall back to a collapsed raw source', () => {
  const planHtml = renderRich('{"type":"plan","title":"发布计划","steps":[]}');
  assert.ok(planHtml.includes('内容块数据不完整'));
  assert.match(planHtml, /<details\b/);
  assert.doesNotMatch(planHtml, /<details\b[^>]*\bopen\b/);
  assert.ok(!planHtml.includes('cortex-rich-plan'));

  const decisionHtml = renderRich('{"type":"decision","recommendation":"先做测试版"}');
  assert.ok(decisionHtml.includes('内容块数据不完整'));
  assert.ok(!decisionHtml.includes('cortex-rich-decision'));
});

test('legacy card, group, and flow blocks remain readable', () => {
  const card = renderRich(JSON.stringify({ type: 'card', title: '现状', body: '历史卡片' }));
  assert.match(card, /cortex-rich-card/);
  assert.ok(card.includes('现状'));
  assert.ok(card.includes('历史卡片'));

  const group = renderRich(
    JSON.stringify({
      type: 'group',
      title: '项目分组',
      items: [{ title: '文档', body: 'README 核对' }],
    })
  );
  assert.match(group, /cortex-rich-group/);
  assert.ok(group.includes('项目分组'));
  assert.ok(group.includes('文档'));
  assert.ok(group.includes('README 核对'));

  const flow = renderRich(
    JSON.stringify({ type: 'flow', title: '发布流程', mermaid: 'flowchart LR\n  A --> B' })
  );
  assert.match(flow, /cortex-rich-flow/);
  assert.ok(flow.includes('发布流程'));
});

test('Markdown HTML is escaped and links go through the shared chat-link path', () => {
  const html = renderRich(
    JSON.stringify({
      type: 'plan',
      title: '安全示例',
      outcome: '<img src=x onerror="alert(1)"> [公开链接](https://example.com/release)',
      steps: [{ title: '检查', body: '`npm test`' }],
    })
  );

  assert.ok(!html.includes('<img'));
  assert.ok(!html.includes('onerror="alert(1)"'));
  assert.ok(html.includes('公开链接'));
  assert.ok(html.includes('role="link"'));
  assert.ok(!html.includes('href="https://example.com/release"'), 'web links use the shared manual handoff');
  assert.ok(html.includes('npm test'), 'inline code text is preserved');
});

test('group chat renders bot plan replies through shared MarkdownContent', () => {
  const names = new Map([
    ['bot-1', 'Alpha'],
    ['bot-2', 'Beta'],
  ]);
  const fence = '```cortex-block\n' + JSON.stringify(PLAN) + '\n```';
  const html = renderBubble(
    {
      id: 'm1',
      author: 'bot-1',
      role: 'assistant',
      text: fence,
      createdAt: '2026-01-01T00:00:10.000Z',
    },
    names
  );

  assert.ok(html.includes('Alpha'), 'member name is kept');
  assert.match(html, /cortex-answer/);
  assert.match(html, /cortex-rich-plan/);
  assert.ok(html.includes('确认测试'));
  assert.ok(html.includes('测试通过，留存结果'));
  assert.ok(!html.includes('&quot;type&quot;'));
  assert.ok(!html.includes('"type":"plan"'));
});

test('group chat keeps user and system text plain and never rich-renders user replies', () => {
  const names = new Map([['bot-1', 'Alpha']]);
  const fence = '```cortex-block\n' + JSON.stringify(DECISION) + '\n```';

  const userHtml = renderBubble(
    {
      id: 'm2',
      author: 'user',
      role: 'user',
      text: fence,
      createdAt: '2026-01-01T00:00:20.000Z',
    },
    names
  );
  assert.ok(userHtml.includes('bg-blue-600'));
  assert.ok(userHtml.includes('cortex-block'));
  assert.ok(!userHtml.includes('cortex-answer'));
  assert.ok(!userHtml.includes('cortex-rich-decision'));

  const systemHtml = renderBubble(
    {
      id: 'm3',
      author: 'system',
      role: 'system',
      text: '系统提示：合成测试消息',
      createdAt: '2026-01-01T00:00:30.000Z',
    },
    names
  );
  assert.ok(systemHtml.includes('系统提示：合成测试消息'));
  assert.ok(!systemHtml.includes('cortex-answer'));
  assert.ok(!systemHtml.includes('cortex-rich-decision'));
});

test('group bot replies keep fenced commands readable but collapsed', () => {
  const names = new Map([['bot-1', 'Alpha']]);
  const html = renderBubble(
    {
      id: 'm4',
      author: 'bot-1',
      role: 'assistant',
      text: '运行检查：\n\n```bash\nnpm test\n```\n',
      createdAt: '2026-01-01T00:00:40.000Z',
    },
    names
  );

  assert.match(html, /cortex-answer/);
  assert.ok(html.includes('查看命令'));
  assert.ok(!html.includes('onerror'));
});
