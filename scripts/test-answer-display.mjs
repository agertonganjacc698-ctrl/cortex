/**
 * Synthetic tests for message-scoped answer presentation.
 *
 * Run: node --test scripts/test-answer-display.mjs
 *
 * All fixtures are benign fiction samples (《潮汐邮局》 / 海边生活) plus
 * ordinary engineering prompts. No network, no Core, no app state.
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
const {
  AnswerDisplayContext,
  DEFAULT_ANSWER_DISPLAY,
  PROSE_ANSWER_DISPLAY,
  answerDisplayPreference,
  detectAnswerDisplay,
  mermaidFlowToText,
  resolveAnswerDisplayPreferences,
  shouldPreferProse,
} = await import('../src/components/chat/answerDisplay.ts');
const { RichBlock } = await import('../src/components/chat/RichBlock.tsx');
const { MarkdownContent } = await import('../src/components/chat/ChatContainer.tsx');

const FICTION = '写一篇关于《潮汐邮局》的小说，写海边生活的日常。';

function renderMarkdown(content, preferProse = false, isStreaming = false) {
  return renderToStaticMarkup(
    React.createElement(MarkdownContent, { content, preferProse, isStreaming })
  );
}

function renderRich(raw, { plain = false, isStreaming = false } = {}) {
  const block = React.createElement(RichBlock, { raw, isStreaming, keyHint: 1 });
  return renderToStaticMarkup(
    plain
      ? React.createElement(
          AnswerDisplayContext.Provider,
          { value: PROSE_ANSWER_DISPLAY },
          block
        )
      : block
  );
}

function fence(language, body) {
  return '```' + language + '\n' + body + '\n```';
}

const PLAN = {
  type: 'plan',
  title: '《潮汐邮局》第五章提纲',
  outcome: '写完海边生活的日常段落',
  steps: [
    { title: '清晨的邮局', body: '描写海风与**信件**', verify: '段落自然，不用卡片' },
    { title: '寄信的人', body: '保留人物对白', verify: '标题使用《潮汐邮局》' },
  ],
};

const DECISION = {
  type: 'decision',
  title: '《潮汐邮局》的叙事视角',
  recommendation: '用第一人称',
  options: [
    { title: '第一人称', benefit: '贴近海边生活', tradeoff: '视角受限' },
    { title: '第三人称', benefit: '人物更全面', tradeoff: '距离感更强' },
  ],
};

const CARD = {
  type: 'card',
  title: '《潮汐邮局》',
  body: '海边生活的**日常**片段',
};

const GROUP = {
  type: 'group',
  title: '《潮汐邮局》人物',
  items: [
    { id: 'post', title: '邮局', body: '海边的旧邮局' },
    { id: 'sea', title: '海边生活' },
  ],
  edges: [{ from: 'post', to: 'sea', label: '寄信' }],
};

// ---------------------------------------------------------------------------
// Detection (conservative)
// ---------------------------------------------------------------------------

test('fiction mentions without a writing request keep the current default', () => {
  for (const prompt of [
    '《潮汐邮局》是一本关于海边生活的小说',
    '介绍一下海边生活',
    '分析《潮汐邮局》的人物关系',
    '帮我把这段代码重构一下',
    '继续写代码',
    '写一段代码',
    '',
    null,
    undefined,
  ]) {
    const decision = detectAnswerDisplay(prompt);
    assert.equal(decision.preferProse, false, String(prompt));
    assert.equal(decision.reason, 'default', String(prompt));
  }
});

test('unambiguous fiction and continuation requests prefer prose', () => {
  for (const prompt of [
    FICTION,
    '续写《潮汐邮局》第五章',
    '继续写下一章',
    '接着写《潮汐邮局》',
    '围绕海边生活写一段散文',
    '用第一人称写海边生活',
    '翻译这段话',
    '把这段话润色一下',
    '改写《潮汐邮局》的开头',
    'translate this passage into Chinese',
    'continue the chapter',
  ]) {
    assert.equal(shouldPreferProse(prompt), true, prompt);
  }
  assert.equal(detectAnswerDisplay('写一段散文').reason, 'creative-writing');
});

test('fenced code is ignored during detection', () => {
  const prompt = '检查这个文件：\n```\nconst story = "小说";\n```\n然后告诉我结果。';
  assert.equal(shouldPreferProse(prompt), false);
});

test('explicit plain-only requests win, including over a negated rich keyword', () => {
  assert.equal(detectAnswerDisplay('只输出纯文本').reason, 'plain-only');
  assert.equal(detectAnswerDisplay('不要任何格式，直接说结论').reason, 'plain-only');
  assert.equal(shouldPreferProse('只输出纯文本'), true);

  // "不要纯文本" is a negation of the plain request, not a plain request.
  const overridden = detectAnswerDisplay('不要纯文本，画一张思维导图');
  assert.equal(overridden.preferProse, false);
  assert.equal(overridden.reason, 'explicit-rich');
});

test('explicit diagram/table requests beat fiction, even for a novel cast', () => {
  for (const prompt of [
    '给《潮汐邮局》的人物画一张思维导图',
    '把《潮汐邮局》的人物关系整理成表格',
    '用思维导图梳理海边生活的人物关系',
    '续写第五章，并把人物关系整理成表格',
    'make a mind map of the cast',
  ]) {
    const decision = detectAnswerDisplay(prompt);
    assert.equal(decision.preferProse, false, prompt);
    assert.equal(decision.reason, 'explicit-rich', prompt);
  }
});

test('negative rich requests are respected instead of matching bare keywords', () => {
  for (const prompt of [
    '不要导图',
    '不要用思维导图',
    '不用画流程图',
    '写一段海边生活，不要思维导图',
    '续写《潮汐邮局》，别用表格',
    "don't make a mind map, just write the chapter",
  ]) {
    const decision = detectAnswerDisplay(prompt);
    assert.equal(decision.preferProse, true, prompt);
    assert.equal(decision.reason, 'negative-rich', prompt);
  }

  // A different, positive rich request still wins over the negative one.
  const mixed = detectAnswerDisplay('不要导图，用表格对比人物');
  assert.equal(mixed.preferProse, false);
  assert.equal(mixed.reason, 'explicit-rich');
});

test('mixed turns keep explicit rich requests but prose when only negatives remain', () => {
  assert.equal(
    detectAnswerDisplay('续写《潮汐邮局》第五章，最后把人物关系做成表格').preferProse,
    false
  );
  assert.equal(
    detectAnswerDisplay('写一段《潮汐邮局》的海边生活，也不要表格和导图').preferProse,
    true
  );
});

// ---------------------------------------------------------------------------
// Message pairing / stable context
// ---------------------------------------------------------------------------

test('preferences pair each assistant turn with its own latest user turn', () => {
  const messages = Object.freeze(
    [
      { id: 'a0', role: 'assistant', content: 'seeded greeting' },
      { id: 'u1', role: 'user', content: FICTION },
      { id: 'a1', role: 'assistant', content: 'candidate 1' },
      { id: 'u2', role: 'user', content: '给人物画一张思维导图' },
      { id: 'a2', role: 'assistant', content: 'candidate 2' },
      { id: 'u3', role: 'user', content: '谢谢' },
      { id: 'a3', role: 'assistant', content: 'candidate 3' },
    ].map((message) => Object.freeze(message))
  );

  const preferences = resolveAnswerDisplayPreferences(messages);

  // Unpaired messages are not guessed; the caller keeps its default.
  assert.equal(preferences.has('a0'), false);
  assert.equal(preferences.get('a1')?.preferProse, true);
  assert.equal(preferences.get('a2')?.preferProse, false);
  // The last prompt is not applied retroactively to older turns.
  assert.equal(preferences.get('a3')?.preferProse, false);
  // Input text is not mutated by detection.
  assert.equal(messages[1].content, FICTION);
});

test('preset preferences are referentially stable frozen singletons', () => {
  assert.equal(answerDisplayPreference(true), PROSE_ANSWER_DISPLAY);
  assert.equal(answerDisplayPreference(false), DEFAULT_ANSWER_DISPLAY);
  assert.equal(answerDisplayPreference(true), answerDisplayPreference(true));
  assert.equal(Object.isFrozen(PROSE_ANSWER_DISPLAY), true);
  assert.equal(Object.isFrozen(DEFAULT_ANSWER_DISPLAY), true);
});

// ---------------------------------------------------------------------------
// Prose rendering of accidental rich fences
// ---------------------------------------------------------------------------

test('a fictional turn renders an accidental plan fence as semantic prose', () => {
  const html = renderMarkdown(fence('cortex-block', JSON.stringify(PLAN)), true);

  assert.match(html, /cortex-answer-plain-plan/);
  assert.match(html, /<ol\b/);
  assert.ok(html.includes('《潮汐邮局》第五章提纲'));
  assert.ok(html.includes('写完海边生活的日常段落'));
  assert.ok(html.includes('清晨的邮局'));
  assert.ok(html.includes('描写海风与'));
  assert.ok(html.includes('<strong>信件</strong>'), 'standard Markdown emphasis stays');
  assert.doesNotMatch(html, />验收</);
  assert.ok(html.includes('段落自然，不用卡片'));

  assert.ok(!html.includes('cortex-rich-plan'));
  assert.ok(!html.includes('cortex-rich-card'));
  assert.ok(!html.includes('<details'));
  assert.ok(!html.includes('<button'));
  assert.ok(!html.includes('&quot;type&quot;'));
  assert.ok(!html.includes('"type":"plan"'));
});

test('the same fence keeps the existing rich plan without a prose preference', () => {
  const html = renderMarkdown(fence('cortex-block', JSON.stringify(PLAN)), false);
  assert.match(html, /cortex-rich-plan/);
  assert.ok(!html.includes('cortex-answer-plain-plan'));
});

test('cards, groups, decisions, and flow fallback are plain but preserve content', () => {
  const card = renderRich(JSON.stringify(CARD), { plain: true });
  assert.match(card, /cortex-answer-plain-card/);
  assert.ok(card.includes('《潮汐邮局》'));
  assert.ok(card.includes('海边生活的'));
  assert.ok(card.includes('<strong>日常</strong>'));
  assert.ok(!card.includes('cortex-rich-card'));
  assert.ok(!card.includes('material-symbols-outlined'));
  assert.ok(!card.includes('&quot;type&quot;'));

  const group = renderRich(JSON.stringify(GROUP), { plain: true });
  assert.match(group, /cortex-answer-plain-group/);
  assert.ok(group.includes('《潮汐邮局》人物'));
  assert.ok(group.includes('海边的旧邮局'));
  assert.ok(group.includes('邮局 → 海边生活（寄信）'), 'relation refs survive');
  assert.ok(!group.includes('cortex-rich-group'));
  assert.ok(!group.includes('<svg'));
  assert.ok(!group.includes('<button'));

  const decision = renderRich(JSON.stringify(DECISION), { plain: true });
  assert.match(decision, /cortex-answer-plain-decision/);
  assert.ok(decision.includes('《潮汐邮局》的叙事视角'));
  assert.ok(decision.includes('用第一人称'));
  assert.ok(decision.includes('贴近海边生活'));
  assert.ok(decision.includes('视角受限'));
  assert.ok(decision.includes('收益'));
  assert.ok(decision.includes('代价'));
  assert.ok(!decision.includes('cortex-rich-decision'));
  assert.ok(!decision.includes('<details'));

  const flow = renderRich(
    JSON.stringify({
      type: 'flow',
      title: '寄信路线',
      mermaid: 'flowchart LR\n  sea[海边] --> post[邮局]',
    }),
    { plain: true }
  );
  assert.match(flow, /cortex-answer-plain-flow/);
  assert.ok(flow.includes('海边 → 邮局'));
  assert.ok(!flow.includes('cortex-rich-flow'));
  assert.ok(!flow.includes('cortex-mermaid-card'));
  assert.ok(!flow.includes('<svg'));
});

test('plain mode never leaks raw JSON for malformed or unknown blocks', () => {
  const partial = renderRich('{"type":"plan","title":"《潮汐邮局》"}', { plain: true });
  assert.ok(partial.includes('计划内容不完整'));
  assert.ok(!partial.includes('{'));
  assert.ok(!partial.includes('&quot;'));

  const broken = renderRich('{not json', { plain: true });
  assert.ok(broken.includes('格式不完整'));
  assert.ok(!broken.includes('{not json'));
  assert.ok(!broken.includes('<details'));

  const unknown = renderRich(
    JSON.stringify({ type: 'experimental', title: '海边生活', payload: 'synthetic' }),
    { plain: true }
  );
  assert.ok(unknown.includes('暂不支持'));
  assert.ok(!unknown.includes('experimental'));
  assert.ok(!unknown.includes('synthetic'));
  assert.ok(!unknown.includes('<details'));
});

test('incidental mind maps use the shared plain MindmapLite presentation', () => {
  const mindmap = 'mindmap\n  root((《潮汐邮局》))\n    海边生活\n    寄信';
  const prose = renderMarkdown(fence('mermaid', mindmap), true);
  assert.match(prose, /mindmap-plain/);
  assert.match(prose, /data-plain="true"/);
  assert.ok(prose.includes('《潮汐邮局》'));
  assert.ok(prose.includes('海边生活'));
  assert.ok(!prose.includes('mindmap-view-switch'));
  assert.ok(!prose.includes('mindmap-lite-toolbar'));

  const plainFlow = renderRich(
    JSON.stringify({ type: 'flow', title: '人物', mermaid: mindmap }),
    { plain: true }
  );
  assert.match(plainFlow, /mindmap-plain/);
  assert.ok(!plainFlow.includes('cortex-rich-flow'));
  assert.ok(!plainFlow.includes('mindmap-view-switch'));

  // Default mode still uses the real map surface.
  const rich = renderMarkdown(fence('mermaid', mindmap), false);
  assert.ok(!rich.includes('mindmap-plain'));
  assert.match(rich, /mindmap-lite/);
});

test('prose mode preserves command fences and standard Markdown', () => {
  const html = renderMarkdown(
    '**海边生活**\n\n```bash\nnpm test\n```\n\n还有 `inline` 文本。',
    true
  );
  assert.ok(html.includes('<strong>海边生活</strong>'));
  assert.ok(html.includes('查看命令'));
  assert.ok(html.includes('<code'));
  assert.ok(!html.includes('cortex-rich-'));
});

test('streaming plain plans stay plain without controls or raw JSON', () => {
  const partial =
    '{"type":"plan","title":"《潮汐邮局》第五章","outcome":"海边生活","steps":[{"title":"清晨","body":"海风';
  const html = renderMarkdown(fence('cortex-block', partial), true, true);
  assert.match(html, /cortex-answer-plain-plan/);
  assert.ok(html.includes('《潮汐邮局》第五章'));
  assert.ok(html.includes('清晨'));
  assert.ok(!html.includes('cortex-rich-plan'));
  assert.ok(!html.includes('<button'));
  assert.ok(!html.includes('<details'));
  assert.ok(!html.includes('&quot;'));
});

test('mermaid flow text fallback keeps readable transitions only', () => {
  assert.deepEqual(mermaidFlowToText('flowchart LR\n A[海边] --> B[邮局]'), [
    '海边 → 邮局',
  ]);
  assert.deepEqual(mermaidFlowToText('A -- 寄信 --> B'), ['A → B（寄信）']);
  assert.deepEqual(mermaidFlowToText('graph TD\n A --> B --> C'), ['A → B', 'B → C']);
  assert.deepEqual(mermaidFlowToText('sequenceDiagram\n A->>B: 寄信'), [
    'A → B：寄信',
  ]);
  assert.deepEqual(mermaidFlowToText('flowchart TD'), []);
});


test('mentions inside a story are not requests for a diagram and negatives are repeatable', () => {
  assert.equal(shouldPreferProse('用第三人称写一篇关于导图的小说'), true);
  assert.equal(shouldPreferProse('Write a story about a diagram on the wall'), true);
  assert.equal(shouldPreferProse('给《潮汐邮局》的人物画一张思维导图'), false);
  assert.equal(shouldPreferProse('Turn the cast into a mind map'), false);
  for (let index = 0; index < 3; index += 1) {
    assert.equal(shouldPreferProse('关系图取消'), true);
  }
});

test('bare continuation keeps the preceding prose preference until a new request', () => {
  const preferences = resolveAnswerDisplayPreferences([
    { id: 'user-a', role: 'user', content: '写一个故事' },
    { id: 'reply-a', role: 'assistant' },
    { id: 'user-b', role: 'user', content: '继续' },
    { id: 'reply-b', role: 'assistant' },
    { id: 'user-c', role: 'user', content: '给人物画个关系图' },
    { id: 'reply-c', role: 'assistant' },
    { id: 'user-d', role: 'user', content: '继续' },
    { id: 'reply-d', role: 'assistant' },
  ]);
  assert.deepEqual([...preferences].map(([id, value]) => [id, value.preferProse]), [
    ['reply-a', true], ['reply-b', true], ['reply-c', false], ['reply-d', false],
  ]);
});

test('prose examples keep literal text and punctuation outside engineering disclosures', () => {
  const content = [
    '## 台词示例', '',
    '1. 邮差的第一句话', '',
    '   ```text', '   灯在防波堤上亮着。', '   ```', '',
    '① 这行是作者选择的符号。'
  ].join('\n');
  const html = renderMarkdown(content, true);
  assert.match(html, /灯在防波堤上亮着。/);
  assert.match(html, /① 这行是作者选择的符号。/);
  assert.doesNotMatch(html, /cortex-procedure|查看代码|查看命令/);
});
