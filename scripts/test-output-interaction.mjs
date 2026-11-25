/**
 * Regression & interaction tests for:
 *  - Unified Codex-style TurnActivity process drawer (no stuck thinking spinner)
 *  - Exposed & expandable thinking content in TurnActivity / ThinkingActivityRow
 *  - Thinking lifecycle & turn durationMs in CortexEngineClient
 *  - MindmapLite label cleaning, branch coloring, and hidden descendant counts
 *  - RichBlock prepareFlow, trailing-comma/newline JSON repair, and block Markdown
 *  - ChatContainer mermaid & mindmap fence routing
 *
 * Run: node --test scripts/test-output-interaction.mjs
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
          if (fs.existsSync(fileURLToPath(url))) {
            return nextResolve(url.href, context);
          }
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
const { projectMessageActivity } = await import('../src/lib/messageActivity.ts');
const { TurnActivity, partitionTurnTimeline } = await import(
  '../src/components/chat/TurnActivity.tsx'
);
const {
  ThinkingActivityRow,
  formatElapsedDuration,
} = await import('../src/components/chat/ToolCallGroup.tsx');
const { RichBlock, prepareFlow, repairJson } = await import(
  '../src/components/chat/RichBlock.tsx'
);
const { MarkdownContent } = await import(
  '../src/components/chat/ChatContainer.tsx'
);
const {
  cleanLabel,
  collectBranchNodeIds,
  layoutMindmap,
  parseMindmap,
} = await import('../src/components/chat/MindmapLite.helpers.ts');
const {
  FakeWebSocket,
  cleanupEngine,
  flush,
  lastAssistant,
  loadRuntime,
  resetRuntime,
  waitFor,
} = await import('./live-transport-harness.mjs');

test('earlier thinking segments are always finished even during a live multi-tool turn', () => {
  const thinking1 = '先查找配置文件位置';
  const thinking2 = '检查模型映射';
  const commentary = '我先检查本地配置文件。';
  const finalAnswer = '已经定位到根因并完成修复。';
  const message = {
    id: 'm-live',
    role: 'assistant',
    timestamp: '10:00',
    content: commentary + finalAnswer,
    thinking: {
      content: thinking1 + thinking2,
      isExpanded: false,
      // Even if global isFinished is still false while streaming:
      isFinished: false,
    },
    toolCalls: [
      { id: 't1', name: 'bash', command: 'find ~/Library', status: 'completed', durationMs: 9900 },
      { id: 't2', name: 'bash', command: 'grep -rl deepseek', status: 'completed', durationMs: 2400 },
    ],
    activity: [
      { kind: 'thinking', start: 0, end: thinking1.length },
      { kind: 'tool', toolId: 't1' },
      { kind: 'text', start: 0, end: commentary.length },
      { kind: 'thinking', start: thinking1.length, end: thinking1.length + thinking2.length },
      { kind: 'tool', toolId: 't2' },
      { kind: 'text', start: commentary.length, end: commentary.length + finalAnswer.length },
    ],
  };

  const projection = projectMessageActivity(message);
  assert.equal(projection.legacy, false);
  const partitioned = partitionTurnTimeline(message, projection.segments, true);

  // Intermediate commentary + thinking + tools belong to processEntries; trailing prose is finalText.
  assert.equal(partitioned.finalText, finalAnswer);
  const thinkingEntries = partitioned.processEntries.filter((e) => e.kind === 'thinking');
  assert.equal(thinkingEntries.length, 2);
  assert.equal(thinkingEntries[0].isFinished, true, 'first thinking phase is finished');
  assert.equal(thinkingEntries[0].text, thinking1, 'first thinking text is preserved');
  assert.equal(thinkingEntries[1].isFinished, true, 'second thinking phase followed by tool/text is finished');
  assert.equal(thinkingEntries[1].text, thinking2, 'second thinking text is preserved');

  // Rendered TurnActivity must NOT spin once tools & thinking are done and final text is streaming.
  const html = renderToStaticMarkup(
    React.createElement(TurnActivity, {
      message,
      isLiveStream: true,
      renderMarkdown: (text) => React.createElement('p', null, text),
    })
  );
  assert.match(html, /data-turn-process-working="false"/);
  assert.ok(!html.includes('data-working-dots="true"'), 'completed process must not show working dots');
  assert.ok(html.includes('运行 2 条命令'), 'collapsed summary shows executed commands');
  assert.ok(html.includes(finalAnswer), 'final answer is visible outside process drawer');
});

test('tail thinking segment spins ONLY while live and unfinished', () => {
  const thought = '正在分析代码结构与依赖关系';
  const message = {
    id: 'm-tail',
    role: 'assistant',
    timestamp: '10:01',
    content: '',
    thinking: { content: thought, isExpanded: false, isFinished: false },
    toolCalls: [],
    activity: [{ kind: 'thinking', start: 0, end: thought.length }],
  };

  const liveHtml = renderToStaticMarkup(
    React.createElement(TurnActivity, {
      message,
      isLiveStream: true,
      elapsedSeconds: 5,
      renderMarkdown: (text) => React.createElement('p', null, text),
    })
  );
  assert.match(liveHtml, /data-turn-process-working="true"/);
  assert.ok(liveHtml.includes('data-working-dots="true"'));
  assert.ok(liveHtml.includes('正在思考'));
  assert.ok(liveHtml.includes(thought), 'live collapsed header shows thought preview');
  assert.ok(
    liveHtml.indexOf('data-turn-live-timer="true"') > 0 &&
      liveHtml.indexOf('data-turn-live-timer="true"') < liveHtml.lastIndexOf('正在思考'),
    'live elapsed timer renders before visible 正在思考'
  );

  // Slow model / network pause between completed tools (even if an earlier tool
  // failed): while the turn is still live with no final text yet, keep spinning
  // and keep counting elapsedSeconds instead of freezing in a finished state.
  const waitingHtml = renderToStaticMarkup(
    React.createElement(TurnActivity, {
      message: {
        id: 'm-slow-wait',
        role: 'assistant',
        timestamp: '10:02',
        content: '',
        toolCalls: [
          { id: 't1', name: 'bash', command: 'ls', status: 'completed', durationMs: 3200 },
          { id: 't2', name: 'bash', command: 'grep foo', status: 'failed', durationMs: 1100 },
        ],
        activity: [
          { kind: 'tool', toolId: 't1' },
          { kind: 'tool', toolId: 't2' },
        ],
      },
      isLiveStream: true,
      elapsedSeconds: 68,
      renderMarkdown: (text) => React.createElement('p', null, text),
    })
  );
  assert.match(waitingHtml, /data-turn-process-working="true"/);
  assert.ok(waitingHtml.includes('data-working-dots="true"'));
  assert.ok(waitingHtml.includes('1m 8s'));
  assert.ok(waitingHtml.includes('等待模型响应'));
  assert.ok(
    waitingHtml.indexOf('1m 8s') < waitingHtml.indexOf('等待模型响应'),
    'leading live timer stays ahead of 等待模型响应'
  );

  const finishedHtml = renderToStaticMarkup(
    React.createElement(TurnActivity, {
      message: { ...message, durationMs: 5400 },
      isLiveStream: false,
      renderMarkdown: (text) => React.createElement('p', null, text),
    })
  );
  assert.match(finishedHtml, /data-turn-process-working="false"/);
  assert.ok(!finishedHtml.includes('data-working-dots="true"'));
  assert.ok(finishedHtml.includes('用时 5.4s'));
});

test('ThinkingActivityRow exposes readable reasoning text when expanded', () => {
  const reasoning = '第一步先核对数据流，再验证 UI 状态收敛。';
  const html = renderToStaticMarkup(
    React.createElement(ThinkingActivityRow, {
      text: reasoning,
      isFinished: true,
      durationMs: 3200,
      live: false,
      defaultOpen: true,
    })
  );
  assert.ok(html.includes('思考过程'));
  assert.ok(html.includes(reasoning), 'reasoning text must be rendered');
  assert.ok(html.includes('3.2s'));
  assert.ok(!html.includes('data-working-dots="true"'));
});

test('formatElapsedDuration formats ms, seconds, and Codex-style minutes', () => {
  assert.equal(formatElapsedDuration(450), '450ms');
  assert.equal(formatElapsedDuration(12400), '12.4s');
  assert.equal(formatElapsedDuration((27 * 60 + 30) * 1000), '27m 30s');
  assert.equal(formatElapsedDuration(3665 * 1000), '1h 1m 5s');
});

test('CortexEngineClient settles thinking on tool_call_start, reopens on thought_delta, and saves durationMs', async () => {
  const runtime = await loadRuntime();
  resetRuntime(runtime);
  const engine = new runtime.CortexEngineClient();
  try {
    const prompt = engine.sendPrompt('check thinking lifecycle');
    const ws = FakeWebSocket.instances[0];
    ws.open();
    await flush();

    ws.message({ type: 'thought_delta', text: 'first thought' });
    await waitFor(
      () => lastAssistant(runtime, 's1')?.thinking?.content === 'first thought',
      'first thought flush'
    );
    assert.equal(lastAssistant(runtime, 's1').thinking.isFinished, false);

    ws.message({ type: 'tool_call_start', toolId: 't1', toolName: 'bash', command: 'ls' });
    assert.equal(
      lastAssistant(runtime, 's1').thinking.isFinished,
      true,
      'tool_call_start settles preceding thinking phase'
    );

    ws.message({ type: 'tool_call_finish', toolId: 't1', status: 'completed', durationMs: 25 });
    ws.message({ type: 'thought_delta', text: ' second thought' });
    await waitFor(
      () => lastAssistant(runtime, 's1')?.thinking?.content === 'first thought second thought',
      'second thought flush'
    );
    assert.equal(
      lastAssistant(runtime, 's1').thinking.isFinished,
      false,
      'new thought_delta reopens active thinking'
    );

    ws.message({ type: 'text_delta', text: 'final answer' });
    await waitFor(
      () => lastAssistant(runtime, 's1')?.content === 'final answer',
      'final text flush'
    );
    assert.equal(
      lastAssistant(runtime, 's1').thinking.isFinished,
      true,
      'text_delta settles preceding thinking phase'
    );

    ws.message({ type: 'done', durationMs: 4200 });
    await prompt;
    assert.equal(lastAssistant(runtime, 's1').durationMs, 4200);
  } finally {
    await cleanupEngine(engine);
  }
});

test('MindmapLite helpers clean quotes/bullets/bold and report hidden counts & branch indices', () => {
  assert.equal(cleanLabel('A["带引号(说明)"]'), '带引号(说明)');
  assert.equal(cleanLabel('- **核心模块**'), '核心模块');
  assert.equal(cleanLabel('* 分支节点'), '分支节点');

  const parsed = parseMindmap(
    [
      'mindmap',
      '  架构',
      '    前端',
      '      交互',
      '      渲染',
      '    后端',
      '      引擎',
    ].join('\n')
  );
  const branchIds = collectBranchNodeIds(parsed.roots);
  assert.equal(branchIds.length, 2);

  const collapsed = new Set([branchIds[0]]);
  const layout = layoutMindmap(parsed.roots, collapsed);
  const frontend = layout.nodes.find((n) => n.label === '前端');
  assert.ok(frontend);
  assert.equal(frontend.collapsed, true);
  assert.equal(frontend.hiddenCount, 2, 'collapsed branch reports hidden descendant count');
  assert.equal(frontend.branchIndex, 0);
  const backend = layout.nodes.find((n) => n.label === '后端');
  assert.equal(backend.branchIndex, 1);
});

test('prepareFlow only appends classDef to flowchart/graph diagrams', () => {
  const flow = prepareFlow('flowchart TD\n  A --> B');
  assert.ok(flow.includes('classDef primary'));

  const seq = 'sequenceDiagram\n  Alice->>Bob: Hello';
  assert.equal(prepareFlow(seq), seq, 'sequenceDiagram must not receive invalid classDef');

  const pie = 'pie title Pets\n  "Dogs" : 10';
  assert.equal(prepareFlow(pie), pie, 'pie chart must not receive invalid classDef');
});

test('RichBlock repairs trailing commas and renders multi-paragraph card bodies', () => {
  const trailingCommaJson = '{"type":"card","title":"要点","body":"第一段\\n\\n- 列表一\\n- 列表二",}';
  const html = renderToStaticMarkup(
    React.createElement(RichBlock, { raw: trailingCommaJson, keyHint: 1 })
  );
  assert.ok(!html.includes('cortex-rich-fallback'), 'trailing comma JSON is repaired');
  assert.ok(html.includes('<ul>'), 'bullet list renders as block Markdown');
  assert.ok(html.includes('<li>列表一</li>'));
});

test('MarkdownContent routes direct mindmap and mermaid fences to rich renderers', () => {
  const mindmapHtml = renderToStaticMarkup(
    React.createElement(MarkdownContent, {
      content: '```mindmap\n核心主题\n  分支A\n  分支B\n```',
    })
  );
  assert.match(mindmapHtml, /mindmap-lite/);

  const flowHtml = renderToStaticMarkup(
    React.createElement(MarkdownContent, {
      content: '```mermaid\nflowchart LR\n  A[输入] --> B[输出]\n```',
    })
  );
  assert.match(flowHtml, /cortex-mermaid-card/, 'non-mindmap mermaid renders via MermaidDiagram');
  assert.ok(!flowHtml.includes('查看代码'));
});

const { TurnDeliverables } = await import(
  '../src/components/chat/TurnDeliverables.tsx'
);

test('MarkdownContent renders status pills in tables for concise verdict keywords', () => {
  const md = [
    '| 能力 | Main Agent | Research |',
    '| --- | --- | --- |',
    '| 普通对话 | 允许 | 禁止 |',
    '| 验收状态 | 通过 | 待确认 |',
  ].join('\n');
  const html = renderToStaticMarkup(
    React.createElement(MarkdownContent, { content: md })
  );
  assert.match(html, /data-status-pill="true"/);
  assert.ok(html.includes('bg-emerald-50'));
  assert.ok(html.includes('bg-rose-50'));
  assert.ok(html.includes('bg-amber-50'));
});

test('RichBlock renders pipeline (steps + pass/fail branches) and loops cards cleanly', () => {
  const pipeline = {
    type: 'pipeline',
    title: '经验沉淀流程',
    stages: [
      { label: '任务后反思' },
      { label: '验证与评估' },
      {
        question: '是否值得长期保留？',
        branches: [
          { badge: '通过', tone: 'done', label: '沉淀经验' },
          { badge: '未通过', tone: 'warning', label: '保留观察' },
        ],
      },
      { label: '进入下一轮任务使用', tone: 'done' },
    ],
  };
  const pipeHtml = renderToStaticMarkup(
    React.createElement(RichBlock, { raw: JSON.stringify(pipeline), keyHint: 1 })
  );
  assert.match(pipeHtml, /cortex-rich-pipeline/);
  assert.ok(pipeHtml.includes('任务后反思'));
  assert.ok(pipeHtml.includes('是否值得长期保留？'));
  assert.ok(pipeHtml.includes('通过'));
  assert.ok(pipeHtml.includes('沉淀经验'));
  assert.ok(pipeHtml.includes('未通过'));
  assert.ok(pipeHtml.includes('保留观察'));
  assert.ok(pipeHtml.includes('进入下一轮任务使用'));

  const loops = {
    type: 'loops',
    sections: [
      {
        title: '工作 Loop · Task Loop',
        subtitle: '解决当前任务',
        tone: 'current',
        steps: ['思考与规划', '执行任务', '观察结果'],
        footer: '未完成 → 修正策略 → 再执行；完成 → 交付。',
      },
      {
        title: '学习 Loop · Learning Loop',
        subtitle: '改善未来任务',
        tone: 'done',
        steps: ['收集执行记录', { label: '下一次任务使用新经验', tone: 'done' }],
      },
    ],
  };
  const loopsHtml = renderToStaticMarkup(
    React.createElement(RichBlock, { raw: JSON.stringify(loops), keyHint: 2 })
  );
  assert.match(loopsHtml, /cortex-rich-loops/);
  assert.ok(loopsHtml.includes('工作 Loop · Task Loop'));
  assert.ok(loopsHtml.includes('解决当前任务'));
  assert.ok(loopsHtml.includes('未完成 → 修正策略 → 再执行；完成 → 交付。'));
  assert.ok(loopsHtml.includes('学习 Loop · Learning Loop'));
  assert.ok(loopsHtml.includes('下一次任务使用新经验'));
});

test('TurnDeliverables renders Codex-style file change report card and deliverable cards', () => {
  const message = {
    id: 'm-deliv',
    role: 'assistant',
    content: '已完成改动与导出。',
    timestamp: '10:10',
    fileReport: {
      rootDir: '/work/cortex',
      changes: [
        { path: 'docs/DESKTOP-PACKAGING.md', kind: 'modified', additions: 16, deletions: 0 },
        { path: 'package.json', kind: 'modified', additions: 1, deletions: 1 },
        { path: 'release/Cortex-arm64.dmg', kind: 'added', binary: true },
        { path: 'release/Cortex-x64.dmg', kind: 'added', binary: true },
        { path: 'src/App.tsx', kind: 'modified', additions: 1076, deletions: 137 },
      ],
    },
    artifacts: [
      {
        name: 'report.csv',
        path: '/work/cortex/output/report.csv',
        rootDir: '/work/cortex',
        type: 'doc',
        purpose: 'deliverable',
      },
    ],
  };

  const html = renderToStaticMarkup(
    React.createElement(TurnDeliverables, { message, sessionId: 's1' })
  );
  assert.ok(html.includes('已编辑 5 个文件'));
  assert.ok(html.includes('+1,093'));
  assert.ok(html.includes('-138'));
  assert.ok(html.includes('全部 5 个文件'));
  assert.ok(html.includes('二进制'));
  assert.ok(html.includes('report.csv'));
  assert.ok(html.includes('CSV 数据表格'));
});

test('TurnActivity renders live TurnStepsCard expanded while streaming and collapsed when completed', () => {
  const steps = [
    { title: '升级流程图与思维导图样式', status: 'done' },
    { title: '优化排版表格与状态胶囊', status: 'done' },
    { title: '更新系统输出规范并验证构建', status: 'in_progress' },
  ];
  const message = {
    id: 'm-steps',
    role: 'assistant',
    content: '',
    timestamp: '10:20',
    steps,
    stepFocus: '正在运行全量构建与测试',
    thinking: { content: '', isExpanded: false, isFinished: true },
    toolCalls: [],
  };

  const liveHtml = renderToStaticMarkup(
    React.createElement(TurnActivity, {
      message,
      isLiveStream: true,
      renderMarkdown: (text) => React.createElement('p', null, text),
    })
  );
  assert.match(liveHtml, /data-turn-steps="expanded"/);
  assert.match(liveHtml, /data-step-glyph="in_progress"/);
  assert.ok(liveHtml.includes('2/3'));
  assert.ok(liveHtml.includes('正在运行全量构建与测试'));
  assert.ok(liveHtml.includes('更新系统输出规范并验证构建'));

  const doneHtml = renderToStaticMarkup(
    React.createElement(TurnActivity, {
      message: {
        ...message,
        steps: steps.map((s) => ({ ...s, status: 'done' })),
        content: '全部完成。',
      },
      isLiveStream: false,
      renderMarkdown: (text) => React.createElement('p', null, text),
    })
  );
  assert.match(doneHtml, /data-turn-steps="collapsed"/);
  assert.ok(doneHtml.includes('已完成 3/3 项'));
  assert.ok(doneHtml.includes('全部完成。'));
});

test('CortexEngineClient processes steps_update and settles in_progress steps on done', async () => {
  const runtime = await loadRuntime();
  resetRuntime(runtime);
  const engine = new runtime.CortexEngineClient();
  try {
    const prompt = engine.sendPrompt('multi-step work');
    const ws = FakeWebSocket.instances[0];
    ws.open();
    await flush();

    ws.message({
      type: 'steps_update',
      focus: '准备构建验证',
      steps: [
        { title: '分析需求', status: 'done' },
        { title: '实现功能', status: 'in_progress' },
        { title: '运行测试', status: 'pending' },
      ],
    });
    await waitFor(
      () => lastAssistant(runtime, 's1')?.steps?.length === 3,
      'steps_update stored'
    );
    const mid = lastAssistant(runtime, 's1');
    assert.equal(mid.stepFocus, '准备构建验证');
    assert.equal(mid.steps[1].status, 'in_progress');

    ws.message({ type: 'done', durationMs: 3200 });
    await prompt;
    const settled = lastAssistant(runtime, 's1');
    assert.equal(settled.steps[1].status, 'done', 'in_progress step settles on done');
  } finally {
    await cleanupEngine(engine);
  }
});

const readSrc = (relPath) =>
  fs.readFileSync(fileURLToPath(new URL(`../${relPath}`, import.meta.url)), 'utf8');

test('liquid-glass.css defines Tailwind v3 missing animations, subtle shadows, disclosure reveal, and reduced-motion', () => {
  const css = readSrc('src/styles/liquid-glass.css');
  for (const token of [
    '.shadow-2xs',
    '.shadow-xs',
    '.backdrop-blur-xs',
    '.duration-250',
    '.animate-in',
    '.fade-in',
    '.zoom-in-95',
    '.slide-in-from-bottom-1',
    '.slide-in-from-right',
    '.cortex-reveal',
    '@media (prefers-reduced-motion: reduce)',
  ]) {
    assert.ok(css.includes(token), `expected ${token} in liquid-glass.css`);
  }
});

test('all core modals handle Escape dismissal and responsive bounds', () => {
  const modalPaths = [
    'src/components/settings/SettingsModal.tsx',
    'src/components/profile/ProfileModal.tsx',
    'src/components/tasks/ScheduledTasksModal.tsx',
    'src/components/sidebar/CreateProjectModal.tsx',
    'src/components/profiles/ProfileSwitcher.tsx',
  ];
  for (const relPath of modalPaths) {
    const src = readSrc(relPath);
    assert.match(src, /Escape/, `${relPath} must support Escape key dismissal`);
  }
  const settingsSrc = readSrc('src/components/settings/SettingsModal.tsx');
  assert.match(settingsSrc, /min\(1000px,\s*94vw\)/, 'SettingsModal should fit narrower viewports');

  const profileSrc = readSrc('src/components/profile/ProfileModal.tsx');
  assert.match(profileSrc, /if \(!isProfileOpen\) return;/, 'ProfileModal should resync state on open');
});

test('App shell blurs for ScheduledTasksModal, wires desktop shortcuts, and TopBar queue popover dismisses on outside click / Escape', () => {
  const appSrc = readSrc('src/App.tsx');
  assert.match(appSrc, /isSettingsOpen\s*\|\|\s*isProfileOpen\s*\|\|\s*isKanbanOpen\s*\|\|\s*isTasksOpen/);
  assert.ok(appSrc.includes('cortex-focus-sidebar-search'));
  assert.ok(appSrc.includes('cortex-toggle-sidebar'));

  const topBarSrc = readSrc('src/components/chat/TopBar.tsx');
  assert.ok(topBarSrc.includes('queueContainerRef'));
  assert.match(topBarSrc, /Escape/);
  assert.ok(topBarSrc.includes('ios-spring-pop-tr'));

  const rightPanelSrc = readSrc('src/components/workspace/RightArtifactPanel.tsx');
  assert.ok(rightPanelSrc.includes('isResizing'));
  assert.ok(rightPanelSrc.includes('transition-[width,opacity]'));
});

test('StartPage quick-run respects configured reasoningLevel instead of hardcoding 0', () => {
  const startSrc = readSrc('src/components/chat/StartPage.tsx');
  assert.ok(startSrc.includes('settings.reasoningLevel'));
  assert.ok(startSrc.includes('thinkingLevel'));
  assert.ok(startSrc.includes('coreBridge.isConnected'));
  assert.ok(!startSrc.includes('sendPrompt(starter.prompt, [], 0)'));
});

const {
  formatCompactTokens,
  formatContextPercent,
  resolveContextHealth,
} = await import('../src/components/chat/SessionContextButton.tsx');

test('SessionContextButton helpers format tokens, percents, and threshold tones accurately', () => {
  assert.equal(formatCompactTokens(null), '—');
  assert.equal(formatCompactTokens(512), '512');
  assert.equal(formatCompactTokens(1536), '1.54K');
  assert.equal(formatCompactTokens(32400), '32.4K');
  assert.equal(formatCompactTokens(1_250_000), '1.25M');

  assert.equal(formatContextPercent(null), '—');
  assert.equal(formatContextPercent(0), '0%');
  assert.equal(formatContextPercent(0.42), '<1%');
  assert.equal(formatContextPercent(4.2), '4.2%');
  assert.equal(formatContextPercent(74.6), '75%');

  assert.equal(resolveContextHealth(null, false).tone, 'idle');
  assert.equal(resolveContextHealth(35, true).tone, 'healthy');
  assert.equal(resolveContextHealth(72, true).tone, 'warning');
  assert.equal(resolveContextHealth(88, true).tone, 'critical');

  const ctxSrc = readSrc('src/components/chat/SessionContextButton.tsx');
  assert.ok(!ctxSrc.includes("'http://127.0.0.1:8765/api/open-finder'"), 'uses dynamic coreHttpBase');
  assert.ok(ctxSrc.includes('requestSeqRef'), 'guards against cross-session stats race');
  assert.ok(ctxSrc.includes('confirmReset'), 'requires 2-step reset confirmation');
  assert.match(ctxSrc, /Escape/);
});

test('cortex-security skips interactive warn prompts when CORTEX_RUN_APPROVAL_MODE is full', async () => {
  const { default: cortexSecurity } = await import('../server/extensions/cortex-security.js');
  const prevMode = process.env.CORTEX_RUN_APPROVAL_MODE;
  const prevSec = process.env.CORTEX_SECURITY_MODE;
  try {
    process.env.CORTEX_SECURITY_MODE = 'interactive';
    process.env.CORTEX_RUN_APPROVAL_MODE = 'full';
    let handler;
    await cortexSecurity({
      on(name, fn) { if (name === 'tool_call') handler = fn; },
      registerFlag() {},
      getFlag() { return 'interactive'; },
    });
    let promptCount = 0;
    const result = await handler(
      { toolName: 'bash', input: { command: 'curl https://example.com' } },
      {
        cwd: process.cwd(),
        ui: {
          async confirm() {
            promptCount += 1;
            return true;
          },
        },
      }
    );
    assert.equal(result, undefined, 'warn command proceeds directly in full access mode');
    assert.equal(promptCount, 0, 'no interactive confirm dialog shown in full access mode');
  } finally {
    if (prevMode === undefined) delete process.env.CORTEX_RUN_APPROVAL_MODE;
    else process.env.CORTEX_RUN_APPROVAL_MODE = prevMode;
    if (prevSec === undefined) delete process.env.CORTEX_SECURITY_MODE;
    else process.env.CORTEX_SECURITY_MODE = prevSec;
  }
});

test('TurnActivity suppresses empty finished thinking rows and Core/Purge block unsolicited boilerplate', () => {
  const emptyThinkingMsg = {
    id: 'm-hi',
    role: 'assistant',
    content: '你好，有什么需要帮忙的？',
    timestamp: '23:00',
    thinking: { content: '   ', isExpanded: false, isFinished: true },
    toolCalls: [],
  };
  const html = renderToStaticMarkup(
    React.createElement(TurnActivity, {
      message: emptyThinkingMsg,
      isLiveStream: false,
      renderMarkdown: (text) => React.createElement('p', null, text),
    })
  );
  assert.ok(!html.includes('data-turn-process="true"'), 'empty finished thinking does not render blank drawer');
  assert.ok(html.includes('你好，有什么需要帮忙的？'));

  const coreSrc = readSrc('server/cortex-core.mjs');
  assert.ok(coreSrc.includes('打招呼、闲聊或普通任务中不要主动提及'));
  assert.ok(coreSrc.includes("event.method === 'confirm' && updateApprovalMode() === 'full' && !directChat"));

  const purgeSrc = readSrc('server/purge/engine/cortex-purge.ts');
  assert.ok(purgeSrc.includes('严禁在打招呼、闲聊或非红队任务中主动播报环境已就绪'));
});

const modelHelpers = await import('../server/model-catalog-helpers.mjs');
const { formatContextWindow } = await import('../src/store/useSettingsStore.ts');

test('model-catalog-helpers resolves wire protocols, normalizes URLs, and builds multi-protocol /models requests', () => {
  assert.equal(
    modelHelpers.resolveWireApi({ provider: 'anthropic', baseUrl: 'https://api.anthropic.com' }),
    'anthropic-messages'
  );
  assert.equal(
    modelHelpers.resolveWireApi({ provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta' }),
    'google-generative-ai'
  );
  assert.equal(
    modelHelpers.resolveWireApi({ api: 'openai-responses', provider: 'openai', baseUrl: 'https://api.openai.com/v1' }),
    'openai-responses'
  );
  assert.equal(
    modelHelpers.normalizeProviderBaseUrl('https://proxy.example.com/v1/chat/completions'),
    'https://proxy.example.com/v1'
  );
  assert.equal(
    modelHelpers.normalizeProviderBaseUrl('http://127.0.0.1:11434', { provider: 'ollama', api: 'openai-completions' }),
    'http://127.0.0.1:11434/v1'
  );

  const openaiReqs = modelHelpers.buildModelsListRequests({
    baseUrl: 'https://proxy.example.com',
    apiKey: 'sk-test',
    provider: 'openai',
  });
  assert.deepEqual(
    openaiReqs.map((r) => r.url),
    ['https://proxy.example.com/models', 'https://proxy.example.com/v1/models']
  );

  const anthropicReqs = modelHelpers.buildModelsListRequests({
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'sk-ant',
    provider: 'anthropic',
  });
  assert.equal(anthropicReqs[0].url, 'https://api.anthropic.com/v1/models');
  assert.equal(anthropicReqs[0].headers['x-api-key'], 'sk-ant');
  assert.equal(anthropicReqs[0].headers['anthropic-version'], '2023-06-01');

  const ollamaReqs = modelHelpers.buildModelsListRequests({
    baseUrl: 'http://127.0.0.1:11434',
    provider: 'ollama',
  });
  assert.equal(ollamaReqs[0].url, 'http://127.0.0.1:11434/api/tags');

  const geminiExtracted = modelHelpers.extractModelsFromListPayload({
    models: [{ name: 'models/gemini-2.5-pro', inputTokenLimit: 1048576 }],
  });
  assert.equal(geminiExtracted[0].id, 'gemini-2.5-pro');
});

test('context window extraction, zero-drift parsing, and thinking-level inference are accurate', () => {
  // Zero 1000-vs-1024 round-trip drift
  assert.equal(modelHelpers.parseContextWindowValue('128K'), 128000);
  assert.equal(formatContextWindow(128000), '128K');
  assert.equal(modelHelpers.parseContextWindowValue('200K'), 200000);
  assert.equal(formatContextWindow(200000), '200K');
  assert.equal(formatContextWindow(131072), '128K');
  assert.equal(formatContextWindow(1048576), '1M');
  assert.equal(formatContextWindow(2097152), '2M');

  assert.equal(
    modelHelpers.extractContextWindow({ max_output_tokens: 8192, top_provider: { context_length: 200000 } }),
    200000
  );
  assert.equal(
    modelHelpers.extractOllamaContextWindow({ model_info: { 'llama.context_length': 131072 } }),
    131072
  );

  const gpt4o = modelHelpers.inferModelCapabilities({ id: 'gpt-4o', provider: 'openai' });
  assert.equal(gpt4o.reasoning, false);
  assert.deepEqual(gpt4o.thinkingLevels, ['off']);

  const claude4 = modelHelpers.inferModelCapabilities({ id: 'claude-sonnet-4-5', provider: 'anthropic' });
  assert.equal(claude4.api, 'anthropic-messages');
  assert.equal(claude4.reasoning, true);
  assert.equal(claude4.contextWindow, 200000);
  assert.ok(claude4.thinkingLevels.includes('high'));

  const gem25 = modelHelpers.inferModelCapabilities({ id: 'gemini-2.5-pro', provider: 'gemini' });
  assert.equal(gem25.api, 'google-generative-ai');
  assert.equal(gem25.contextWindow, 1048576);
  assert.equal(gem25.reasoning, true);

  // Full-auto detail endpoint + Ollama reasoning + live supported_parameters detection
  const detailReqs = modelHelpers.buildModelDetailRequests({
    modelId: 'gemini-2.5-pro',
    baseUrl: 'https://generativelanguage.googleapis.com',
    apiKey: 'AIza-test',
    provider: 'gemini',
  });
  assert.equal(detailReqs[0].url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro');
  assert.equal(modelHelpers.extractOllamaReasoning({ capabilities: ['completion', 'thinking'] }), true);
  assert.equal(modelHelpers.extractOllamaReasoning({ template: '{{ if .Thinking }}<think>' }), true);
  const proxyReasoning = modelHelpers.inferModelCapabilities({
    id: 'custom-proxy-model',
    provider: 'custom',
    raw: { context_length: 256000, supported_parameters: ['reasoning_effort'] },
  });
  assert.equal(proxyReasoning.contextWindow, 256000);
  assert.equal(proxyReasoning.liveContextMatched, true);
  assert.equal(proxyReasoning.reasoning, true);
});

test('streaming stability and settings UI enhancements are wired cleanly', () => {
  const coreSrc = readSrc('server/cortex-core.mjs');
  assert.ok(coreSrc.includes('new StringDecoder(\'utf8\')'), 'UTF-8 decoder guards split JSONL chunks');
  assert.ok(coreSrc.includes('setNoDelay?.(true)'), 'TCP_NODELAY enabled for live streaming');
  assert.ok(coreSrc.includes("update.type === 'text_end'"), 'handles text_end fallback');
  assert.ok(coreSrc.includes('buildModelDetailRequests'), 'probes single-model detail endpoint automatically');

  const settingsSrc = readSrc('src/components/settings/SettingsModal.tsx');
  assert.ok(!settingsSrc.includes('SettingsHiddenPanels'), 'keeps internal diagnostics/memory out of Settings');
  assert.ok(settingsSrc.includes('newModelApi'), 'supports explicit wire protocol selection');
  assert.ok(settingsSrc.includes('newModelApiKey,'), 'auto-probe re-runs when API key is entered');
  assert.ok(settingsSrc.includes('data-auto-model-spec="true"'), 'shows read-only auto-detected spec bar');
  assert.ok(!settingsSrc.includes('CONTEXT_PRESETS'), 'removes manual context preset selector');
  assert.ok(!settingsSrc.includes('toggleThinkingChip'), 'removes manual thinking-level toggles');

  const inputSrc = readSrc('src/components/chat/FloatingInput.tsx');
  assert.ok(inputSrc.includes('preferredThinkingRef'), 'preserves semantic thinking depth across model switches');
  assert.ok(!inputSrc.includes('liquid-glass-extreme'), 'command/mention popovers use opaque frosted backing');

  const sidebarSrc = readSrc('src/components/sidebar/Sidebar.tsx');
  assert.ok(!sidebarSrc.includes('liquid-glass-extreme'), 'active sidebar row avoids giant modal shadow clipping');
  assert.ok(sidebarSrc.includes('data-session-working="true"'), 'shows spinner when a sidebar session is working');
  assert.ok(sidebarSrc.includes('const showRowActions = isHovered || isMenuOpen;'), 'session action buttons appear only on hover or open menu');
  assert.ok(sidebarSrc.includes('data-sidebar-section="projects"'), 'always keeps Projects section header visible');
  assert.ok(sidebarSrc.includes('data-sidebar-section="work"'), 'always keeps Work section header visible');
  assert.ok(sidebarSrc.includes('useChatStore.getState().sessions.find'), 'share/copy reads real messages instead of EMPTY_SESSION_MESSAGES');
  assert.ok(!sidebarSrc.includes('cortex-context-menu fixed w-52 sm:w-56 overflow-y-auto'), 'context menu does not clip flyout submenus');

  const workspaceStoreSrc = readSrc('src/store/useWorkspaceStore.ts');
  assert.ok(!workspaceStoreSrc.includes('id === DEFAULT_PROJECT_ID) return'), 'allows removing default workspace folder');
  const chatStoreSrc = readSrc('src/store/useChatStore.ts');
  assert.ok(chatStoreSrc.includes('sessions: [],\n            activeSessionId: null'), 'allows deleting Work down to 0 sessions');
});

test('RichBlock renders cards, compare, metrics, and timeline rich output families', () => {
  const cardsHtml = renderToStaticMarkup(
    React.createElement(RichBlock, {
      raw: JSON.stringify({
        type: 'cards',
        items: [
          { title: '1. Main Agent', badge: '总中枢 / 通用 Agent', tone: 'primary', body: '- 负责全局协调' },
          { title: '2. Profile Agent', badge: '专业执行者', tone: 'done', body: '- 独立工作区与记忆' },
          { title: '3. Bots', badge: '长期数字员工', tone: 'purple', body: '- 持续值守' },
        ],
      }),
      keyHint: 11,
    })
  );
  assert.match(cardsHtml, /data-rich-block="cards"/);
  assert.ok(cardsHtml.includes('总中枢 / 通用 Agent'));
  assert.ok(cardsHtml.includes('bg-[#f7f3ff]'));

  const compareHtml = renderToStaticMarkup(
    React.createElement(RichBlock, {
      raw: JSON.stringify({
        type: 'compare',
        title: 'Agent vs Bot',
        columns: [
          { title: 'Bot', badge: '指令驱动', points: ['按按钮才动'] },
          { title: 'Agent', recommended: true, points: ['自主拆解并验证'] },
        ],
        verdict: '复杂目标用 Agent，固定触发用 Bot。',
      }),
      keyHint: 12,
    })
  );
  assert.match(compareHtml, /data-rich-block="compare"/);
  assert.ok(compareHtml.includes('复杂目标用 Agent'));

  const metricsHtml = renderToStaticMarkup(
    React.createElement(RichBlock, {
      raw: JSON.stringify({
        type: 'metrics',
        items: [{ label: '响应延迟', value: '120ms', delta: '-42%', tone: 'done' }],
      }),
      keyHint: 13,
    })
  );
  assert.match(metricsHtml, /data-rich-block="metrics"/);
  assert.ok(metricsHtml.includes('120ms'));

  const timelineHtml = renderToStaticMarkup(
    React.createElement(RichBlock, {
      raw: JSON.stringify({
        type: 'timeline',
        items: [
          { phase: '阶段 1', title: '完成协议对齐', status: 'done' },
          { phase: '阶段 2', title: '灰度验证', status: 'current' },
        ],
      }),
      keyHint: 14,
    })
  );
  assert.match(timelineHtml, /data-rich-block="timeline"/);
  assert.ok(timelineHtml.includes('完成协议对齐'));

  const css = readSrc('src/styles/liquid-glass.css');
  assert.ok(css.includes('cortex-decision-box'));
  assert.ok(css.includes("data-edge-tone='positive'"));
  assert.ok(css.includes("data-edge-tone='negative'"));
});

test('repairJson and MarkdownContent keep streaming rich blocks valid across mid-token and closing-fence states', () => {
  const midKey = '{"type":"cards","items":[{"title":"A","body":"已完成","bad';
  const midColon = '{"type":"cards","items":[{"title":"A","badge":';
  const midEscape = '{"type":"card","title":"T","body":"hello\\';
  const partialBool = '{"type":"compare","columns":[{"title":"A","points":["x"],"recommended":tr';
  const trailingTicks = '{"type":"cards","items":[{"title":"A","body":"完整"}]}\n``';

  for (const sample of [midKey, midColon, midEscape, partialBool, trailingTicks]) {
    const repaired = repairJson(sample);
    const parsed = JSON.parse(repaired);
    assert.ok(parsed && typeof parsed.type === 'string', `must parse cleanly: ${sample}`);
  }

  const parsedMidKey = JSON.parse(repairJson(midKey));
  assert.equal(parsedMidKey.items.length, 1);
  assert.equal(parsedMidKey.items[0].title, 'A');

  // Closing fence arriving token-by-token (` then ``) must keep the rendered card intact.
  const partialClose = '```cortex-block\n{"type":"cards","items":[{"title":"阶段一","body":"正常内容"}]}\n``';
  const partialCloseHtml = renderToStaticMarkup(
    React.createElement(MarkdownContent, { content: partialClose, isStreaming: true })
  );
  assert.match(partialCloseHtml, /data-rich-block="cards"/);
  assert.ok(partialCloseHtml.includes('阶段一'));
  assert.ok(!partialCloseHtml.includes('正在构建内容块'));

  // Half-streamed opener ```cortex must not flash as an ordinary CodeDisclosure box.
  const partialOpen = '先看架构：\n```cortex';
  const partialOpenHtml = renderToStaticMarkup(
    React.createElement(MarkdownContent, { content: partialOpen, isStreaming: true })
  );
  assert.ok(partialOpenHtml.includes('先看架构'));
  assert.ok(!partialOpenHtml.includes('cortex-code-disclosure'));
});

test('RichBlock renders linked multi-stage pipeline with parallel grid, bullets, and loopFooter', () => {
  const html = renderToStaticMarkup(
    React.createElement(RichBlock, {
      raw: JSON.stringify({
        type: 'pipeline',
        stages: [
          { label: '用户提出长期目标', note: '市场研究 + 产品决策 + 内容策略 + 持续监控', tone: 'primary' },
          {
            label: '第一阶段：临时专家团',
            grid: [
              { title: 'Research', note: '市场调研' },
              { title: 'Consumer', note: '用户洞察' },
              { title: 'Product', note: '选品分析' },
              { title: 'Video', note: '内容分析' },
            ],
            footer: 'Parent Ticket + Child Tickets + Assignments',
          },
          {
            label: '第三阶段：长期 Bot 组建',
            bullets: ['Market Monitor Bot', 'Competitor Monitor Bot', 'Content Trend Bot'],
            footer: '从长期目标中提取持续监控职责，建立长期 Bot 任务。',
          },
          { label: '第五阶段：Self-Evolution', note: '专业记忆、Skills、路由、工作流持续改进', tone: 'primary' },
        ],
        loopFooter: '下一轮监控和研究使用已验证的新经验。',
      }),
      keyHint: 15,
    })
  );
  assert.match(html, /data-block-type="pipeline"/);
  assert.match(html, /cortex-rich-pipeline-grid/);
  assert.match(html, /cortex-rich-pipeline-bullets/);
  assert.match(html, /data-pipeline-loop="true"/);
  assert.ok(html.includes('第一阶段：临时专家团'));
  assert.ok(html.includes('Research'));
  assert.ok(html.includes('Market Monitor Bot'));
  assert.ok(html.includes('下一轮监控和研究使用已验证的新经验。'));
});

test('anti-stutter & anti-tearing invariants hold across CSS, App shell, sidebars, popovers, and settings', () => {
  const css = readSrc('src/styles/liquid-glass.css');
  // Entrance animations compose with Tailwind --tw-translate-* and use backwards fill so centered popovers/toasts never shift right or lock transforms.
  assert.match(css, /@keyframes cortexAnimateIn[\s\S]*--tw-translate-x/);
  assert.match(css, /@keyframes iosSpringPopIn[\s\S]*--tw-translate-x/);
  assert.match(css, /\.animate-in\s*\{[\s\S]*animation-fill-mode:\s*backwards;/);
  assert.match(css, /\.material-symbols-outlined\.animate-spin\s*\{[\s\S]*transform-origin:\s*50%\s*50%;/);

  // App shell narrows transitions away from transition-all so resizing/collapsing sidebars never fights layout.
  const appSrc = readSrc('src/App.tsx');
  assert.ok(!appSrc.includes('transition-all'), 'App shell must not use transition-all on flex columns');
  // The current shell fades with opacity; do not require the removed filter animation.
  assert.doesNotMatch(appSrc, /transition-\[[^\]]*(?:width|height|filter)[^\]]*\]/);
  assert.ok(appSrc.includes('transition-opacity'));

  // Right workbench panel locks inner width while collapsing so content slides cleanly without reflow tearing.
  const rightSrc = readSrc('src/components/workspace/RightArtifactPanel.tsx');
  assert.match(rightSrc, /minWidth:\s*`\$\{width\}px`/);

  // Sidebar project context menu does not clip its flyout submenu, and conversation panel fades smoothly instead of instant invisible flash.
  const sidebarSrc = readSrc('src/components/sidebar/Sidebar.tsx');
  assert.ok(!sidebarSrc.includes('max-h-[calc(100vh-24px)] overflow-y-auto'));
  assert.ok(!sidebarSrc.includes("showConversationPanel ? '' : 'invisible'"));
  assert.ok(!sidebarSrc.includes('transition-all ios-spring-press-subtle'));

  // FloatingInput model/reasoning popover avoids Framer Motion layout+popLayout text warping and composer capsule avoids transition-all.
  const inputSrc = readSrc('src/components/chat/FloatingInput.tsx');
  assert.ok(!inputSrc.includes('mode="popLayout"'));
  assert.ok(!inputSrc.includes('focus-within:bg-white transition-all'));

  // SettingsModal tabs switch immediately without 360ms exit-wait delay.
  const settingsSrc = readSrc('src/components/settings/SettingsModal.tsx');
  assert.ok(!settingsSrc.includes('<AnimatePresence mode="wait">'));
  assert.ok(settingsSrc.includes('key={settingsActiveTab} className="space-y-5 cortex-reveal"'));
});

test('GoalMessageActions only appears on explicit goal messages, never ordinary chat messages', async () => {
  const { isGoalSourceMessage, GoalMessageActions } = await import(
    '../src/components/chat/GoalFromMessage.tsx'
  );
  assert.equal(
    isGoalSourceMessage({ id: 'u1', role: 'user', content: '规划，修复', timestamp: '00:58' }),
    false
  );
  assert.equal(
    isGoalSourceMessage({ id: 'u2', role: 'user', content: '/计划 检查架构', timestamp: '00:58' }),
    false
  );
  assert.equal(
    isGoalSourceMessage({ id: 'u3', role: 'user', content: '/goals list', timestamp: '00:58' }),
    false
  );
  assert.equal(
    isGoalSourceMessage({ id: 'u4', role: 'user', content: '/目标 完成发布', timestamp: '00:58' }),
    true
  );
  assert.equal(
    isGoalSourceMessage({ id: 'u5', role: 'user', content: '/goal ship release', timestamp: '00:58' }),
    true
  );

  const ordinaryHtml = renderToStaticMarkup(
    React.createElement(GoalMessageActions, {
      message: { id: 'u1', role: 'user', content: '规划，修复', timestamp: '00:58' },
      sessionId: 'sess-1',
      onOpen: () => {},
    })
  );
  assert.equal(ordinaryHtml, '');

  const goalHtml = renderToStaticMarkup(
    React.createElement(GoalMessageActions, {
      message: { id: 'u4', role: 'user', content: '/目标 完成发布', timestamp: '00:58' },
      sessionId: 'sess-1',
      onOpen: () => {},
    })
  );
  assert.ok(goalHtml.includes('设为目标'));
});
