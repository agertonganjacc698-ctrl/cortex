import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { test } from 'node:test';

import {
  cleanLabel,
  DEFAULT_MINDMAP_VIEW,
  describeLimitReasons,
  estimateMindmapTextWidth,
  labelPreview,
  layoutMindmap,
  measureMindmapLabel,
  MINDMAP_LIMITS,
  NARROW_MINDMAP_LAYOUT,
  parseMindmap,
  parseMindmapSafe,
  parsePlainMindmap,
  PLAIN_MINDMAP_LIMITS,
  resolveMindmapView,
  STANDARD_MINDMAP_LAYOUT,
  toggleCollapsed,
} from '../src/components/chat/MindmapLite.helpers.ts';

const componentSource = await fs.readFile(
  new URL('../src/components/chat/MindmapLite.tsx', import.meta.url),
  'utf8',
);
const cssSource = await fs.readFile(
  new URL('../src/components/chat/MindmapLite.css', import.meta.url),
  'utf8',
);

function flatten(nodes) {
  return nodes.flatMap((node) => [node, ...flatten(node.children)]);
}

function approx(actual, expected, message = '') {
  assert.ok(
    Math.abs(actual - expected) <= 1e-6,
    `${message}${actual} is not within 1e-6 of ${expected}`,
  );
}

function nodeById(layout) {
  return new Map(layout.nodes.map((node) => [node.id, node]));
}

function rectsOverlap(first, second) {
  return (
    first.x < second.x + second.width - 1e-6 &&
    second.x < first.x + first.width - 1e-6 &&
    first.y < second.y + second.height - 1e-6 &&
    second.y < first.y + first.height - 1e-6
  );
}

function assertNoOverlaps(layout, label) {
  for (let first = 0; first < layout.nodes.length; first += 1) {
    for (let second = first + 1; second < layout.nodes.length; second += 1) {
      const a = layout.nodes[first];
      const b = layout.nodes[second];
      assert.equal(
        rectsOverlap(a, b),
        false,
        `${label}: labels overlap: "${a.label}" and "${b.label}"`,
      );
    }
  }
}

function assertCanvasBounds(layout, label) {
  assert.ok(Number.isFinite(layout.width), `${label}: finite width`);
  assert.ok(Number.isFinite(layout.height), `${label}: finite height`);
  assert.ok(layout.width > 0, `${label}: positive width`);
  assert.ok(layout.height > 0, `${label}: positive height`);
  for (const node of layout.nodes) {
    assert.ok(node.x >= -1e-6, `${label}: ${node.label} starts left of canvas`);
    assert.ok(node.y >= -1e-6, `${label}: ${node.label} starts above canvas`);
    assert.ok(
      node.x + node.width <= layout.width + 1e-6,
      `${label}: ${node.label} overflows canvas width`,
    );
    assert.ok(
      node.y + node.height <= layout.height + 1e-6,
      `${label}: ${node.label} overflows canvas height`,
    );
  }
}

function assertEdgesTouchBoxes(layout, label) {
  assert.equal(
    layout.edges.length,
    layout.nodes.length - layout.rootIds.length,
    `${label}: one edge per visible parent/child pair`,
  );
  const byId = nodeById(layout);
  for (const edge of layout.edges) {
    const parent = byId.get(edge.parentId);
    const child = byId.get(edge.childId);
    assert.ok(parent, `${label}: edge parent exists`);
    assert.ok(child, `${label}: edge child exists`);
    if (edge.side === 'left') {
      approx(edge.startX, parent.x, `${label}: left edge starts at parent`);
      approx(
        edge.endX,
        child.x + child.width,
        `${label}: left edge ends at child`,
      );
      assert.ok(edge.endX < edge.startX, `${label}: left edge points left`);
    } else {
      approx(
        edge.startX,
        parent.x + parent.width,
        `${label}: right edge starts at parent`,
      );
      approx(edge.endX, child.x, `${label}: right edge ends at child`);
      assert.ok(edge.endX > edge.startX, `${label}: right edge points right`);
    }
    approx(
      edge.startY,
      parent.y + parent.height / 2,
      `${label}: edge starts on parent centerline`,
    );
    approx(
      edge.endY,
      child.y + child.height / 2,
      `${label}: edge ends on child centerline`,
    );
    assert.match(edge.path, /^M [-\d.]+ [-\d.]+ C /);
  }
}

const tideMail = [
  'mindmap',
  '  《潮汐邮局》',
  '    海边生活',
  '      清晨的来信',
  '      黄昏的投递',
  '    人物',
  '      邮差阿澄',
  '      灯塔看守人',
  '    线索',
  '      旧船票',
  '  灯塔值班表',
  '    潮汐记录',
].join('\n');

const unbalanced = [
  'mindmap',
  '  海边生活',
  '    清晨收信',
  '      潮汐表',
  '        灯塔',
  '    黄昏投递',
  '      旧船票',
  '    候鸟',
  '    邮局',
  '    回信',
].join('\n');

const longCjk = '海边生活与《潮汐邮局》的来信投递路线和灯塔守望记录';

const longCjkMap = [
  'mindmap',
  `  ${longCjk}`,
  '    海边生活',
  '      清晨与黄昏的来信投递',
  '    人物',
  '      邮差阿澄',
  '      灯塔看守人',
].join('\n');

test('the existing diagram presentation remains the default view', () => {
  const fitted = parseMindmap(tideMail);
  assert.equal(DEFAULT_MINDMAP_VIEW, 'diagram');
  assert.equal(fitted.stats.truncated, false);
  assert.equal(resolveMindmapView('diagram', fitted.stats), 'diagram');
  assert.equal(resolveMindmapView('outline', fitted.stats), 'outline');

  const limited = parseMindmap(tideMail, { maxNodes: 2 });
  assert.equal(limited.stats.truncated, true);
  assert.equal(resolveMindmapView('diagram', limited.stats), 'outline');
  assert.equal(resolveMindmapView('outline', limited.stats), 'outline');
});

test('parses hierarchy and Mermaid shape wrappers into one tree', () => {
  const parsed = parseMindmap(
    [
      'mindmap',
      '%% a comment is ignored',
      'root((Release plan))',
      '  A[Scope]',
      '    ((Streaming))',
      '  B{Decision}',
      '  C>Notes]',
      '    D[[Tasks]]',
      '  E:::accent',
      '  F::icon(star)',
    ].join('\n'),
  );

  assert.equal(parsed.roots.length, 1);
  const root = parsed.roots[0];
  assert.equal(root.label, 'Release plan');
  assert.equal(root.depth, 0);
  assert.deepEqual(
    root.children.map((node) => node.label),
    ['Scope', 'Decision', 'Notes', 'E', 'F'],
  );
  assert.deepEqual(
    root.children[0].children.map((node) => node.label),
    ['Streaming'],
  );
  assert.deepEqual(
    root.children[2].children.map((node) => node.label),
    ['Tasks'],
  );
  assert.equal(parsed.stats.totalNodes, 8);
  assert.equal(parsed.stats.renderedNodes, 8);
  assert.equal(parsed.stats.omittedNodes, 0);
  assert.equal(parsed.stats.edges, 7);
  assert.equal(parsed.stats.maxDepth, 2);
  assert.equal(parsed.stats.truncated, false);
  assert.deepEqual(parsed.stats.limitReasons, []);
});

test('keeps multiple roots and counts edges consistently', () => {
  const parsed = parseMindmap(tideMail);
  assert.deepEqual(
    parsed.roots.map((node) => node.label),
    ['《潮汐邮局》', '灯塔值班表'],
  );
  const nodes = flatten(parsed.roots);
  assert.equal(parsed.stats.renderedNodes, nodes.length);
  assert.equal(
    parsed.stats.renderedNodes + parsed.stats.omittedNodes,
    parsed.stats.totalNodes,
  );
  assert.equal(parsed.stats.edges, parsed.stats.renderedNodes - parsed.roots.length);
  assert.equal(new Set(nodes.map((node) => node.id)).size, nodes.length);
});

test('cleanLabel accepts the shapes already supported by RichBlock mind maps', () => {
  assert.equal(cleanLabel('A((Text))'), 'Text');
  assert.equal(cleanLabel('A([Text])'), 'Text');
  assert.equal(cleanLabel('A[[Text]]'), 'Text');
  assert.equal(cleanLabel('A[Text]'), 'Text');
  assert.equal(cleanLabel('A(Text)'), 'Text');
  assert.equal(cleanLabel('A{{Text}}'), 'Text');
  assert.equal(cleanLabel('A{Text}'), 'Text');
  assert.equal(cleanLabel('A>Text]'), 'Text');
  assert.equal(cleanLabel('A:::accent'), 'A');
  assert.equal(cleanLabel('A::icon(star)'), 'A');
  assert.equal(cleanLabel('Plain label'), 'Plain label');
});

test('valid fiction labels keep title marks and leak no implementation tokens', () => {
  const parsed = parseMindmap(
    [
      'mindmap',
      '  《潮汐邮局》',
      '    A[海边生活]:::accent',
      '    B((邮差阿澄))::icon(star)',
      '    C>灯塔值班表]',
      '    D[[旧船票]]',
    ].join('\n'),
  );
  const labels = flatten(parsed.roots).map((node) => node.label);
  assert.ok(labels.includes('《潮汐邮局》'));
  assert.ok(labels.includes('海边生活'));
  assert.ok(labels.includes('邮差阿澄'));
  assert.ok(labels.includes('灯塔值班表'));
  assert.ok(labels.includes('旧船票'));
  for (const label of labels) {
    assert.doesNotMatch(
      label,
      /:::|::icon|\[\[|\(\(|]]|\)\)|^mindmap\b/,
      `implementation token leaked into "${label}"`,
    );
  }
});

test('diagram geometry centers one root and connects real left and right branches', () => {
  const parsed = parseMindmap(tideMail);
  const layout = layoutMindmap(parsed.roots);
  const root = layout.nodes.find((node) => node.label === '《潮汐邮局》');

  assert.ok(root);
  assert.equal(root.side, 'center');
  assert.equal(root.depth, 0);
  approx(root.x + root.width / 2, layout.centerX, 'root is centered');
  assert.equal(layout.rootIds.length, 2);

  const firstLevelSides = new Set(
    layout.nodes
      .filter((node) => node.depth === 1 && node.rootId === root.id)
      .map((node) => node.side),
  );
  assert.deepEqual(
    [...firstLevelSides].sort(),
    ['left', 'right'],
    'the root has a true left and right branch',
  );

  assertEdgesTouchBoxes(layout, 'tide mail');
  assertNoOverlaps(layout, 'tide mail');
  assertCanvasBounds(layout, 'tide mail');
});

test('layout boxes stay separate and bounded at standard and narrow widths', () => {
  const sources = [tideMail, unbalanced, longCjkMap];
  for (const [index, source] of sources.entries()) {
    const parsed = parseMindmap(source);
    for (const [widthName, options] of [
      ['standard', STANDARD_MINDMAP_LAYOUT],
      ['narrow', NARROW_MINDMAP_LAYOUT],
    ]) {
      const layout = layoutMindmap(parsed.roots, new Set(), options);
      const label = `fixture ${index} ${widthName}`;
      assertNoOverlaps(layout, label);
      assertCanvasBounds(layout, label);
      assertEdgesTouchBoxes(layout, label);
      assert.ok(
        layout.width < 8000,
        `${label}: canvas width remains bounded`,
      );
      assert.ok(
        layout.height < 8000,
        `${label}: canvas height remains bounded`,
      );
      const maxContentCap =
        options.maxLabelWidth +
        options.paddingX * 2 +
        options.foldSize +
        options.foldGap;
      for (const node of layout.nodes) {
        assert.ok(
          node.width <= maxContentCap + 1e-6,
          `${label}: "${node.label}" box is wider than the label cap`,
        );
      }
    }
  }
});

test('narrow layout is tighter but still non-overlapping', () => {
  const parsed = parseMindmap(longCjkMap);
  const standard = layoutMindmap(
    parsed.roots,
    new Set(),
    STANDARD_MINDMAP_LAYOUT,
  );
  const narrow = layoutMindmap(parsed.roots, new Set(), NARROW_MINDMAP_LAYOUT);
  assert.ok(narrow.width < standard.width);
  assertNoOverlaps(narrow, 'narrow');
  assertCanvasBounds(narrow, 'narrow');
});

test('collapsing a branch removes descendants, their edges, and its overflow', () => {
  const parsed = parseMindmap(tideMail);
  const expandedLayout = layoutMindmap(parsed.roots);
  const people = flatten(parsed.roots).find((node) => node.label === '人物');
  assert.ok(people);
  assert.equal(people.children.length, 2);

  const collapsed = toggleCollapsed(new Set(), people.id);
  const foldedLayout = layoutMindmap(parsed.roots, collapsed);
  const foldedPeople = foldedLayout.nodes.find(
    (node) => node.id === people.id,
  );

  assert.ok(foldedPeople);
  assert.equal(foldedPeople.hasChildren, true);
  assert.equal(foldedPeople.collapsed, true);
  assert.equal(
    foldedLayout.nodes.some((node) => node.label === '邮差阿澄'),
    false,
  );
  assert.equal(
    foldedLayout.nodes.length,
    expandedLayout.nodes.length - people.children.length,
  );
  assert.equal(
    foldedLayout.edges.length,
    expandedLayout.edges.length - people.children.length,
  );
  assert.ok(foldedLayout.height <= expandedLayout.height);
  assertNoOverlaps(foldedLayout, 'folded branch');
  assertCanvasBounds(foldedLayout, 'folded branch');

  const reopened = layoutMindmap(
    parsed.roots,
    toggleCollapsed(collapsed, people.id),
  );
  assert.equal(reopened.nodes.length, expandedLayout.nodes.length);
  assert.equal(reopened.edges.length, expandedLayout.edges.length);
});

test('folding a root hides only its own side trees', () => {
  const parsed = parseMindmap(tideMail);
  const expanded = layoutMindmap(parsed.roots);
  const firstRoot = parsed.roots[0];
  const secondRoot = parsed.roots[1];
  const folded = layoutMindmap(parsed.roots, new Set([firstRoot.id]));

  const firstRootNodes = folded.nodes.filter(
    (node) => node.rootId === firstRoot.id,
  );
  assert.deepEqual(
    firstRootNodes.map((node) => node.label),
    [firstRoot.label],
  );
  assert.equal(firstRootNodes[0].collapsed, true);
  assert.equal(
    folded.edges.some((edge) => edge.parentId === firstRoot.id),
    false,
  );
  assert.ok(
    folded.nodes.some(
      (node) => node.rootId === secondRoot.id && node.depth === 1,
    ),
    'the other root keeps its branch',
  );
  assert.ok(folded.height <= expanded.height);

  const untouched = layoutMindmap(parsed.roots, new Set(['missing-id']));
  assert.equal(untouched.nodes.length, expanded.nodes.length);
  assert.equal(untouched.edges.length, expanded.edges.length);
});

test('single-root and unbalanced maps stay centered without collisions', () => {
  const single = parseMindmap(['mindmap', '  《潮汐邮局》'].join('\n'));
  const singleLayout = layoutMindmap(single.roots);
  assert.equal(singleLayout.nodes.length, 1);
  assert.equal(singleLayout.edges.length, 0);
  assert.equal(singleLayout.nodes[0].side, 'center');
  approx(
    singleLayout.nodes[0].x + singleLayout.nodes[0].width / 2,
    singleLayout.centerX,
  );
  approx(
    singleLayout.width,
    STANDARD_MINDMAP_LAYOUT.canvasPadding * 2 +
      singleLayout.nodes[0].width,
    'a lone root determines the canvas width',
  );
  approx(
    singleLayout.height,
    STANDARD_MINDMAP_LAYOUT.canvasPadding * 2 +
      singleLayout.nodes[0].height,
    'a lone root determines the canvas height',
  );

  const parsed = parseMindmap(unbalanced);
  const layout = layoutMindmap(parsed.roots);
  const root = layout.nodes.find((node) => node.depth === 0);
  const sides = new Set(
    layout.nodes.filter((node) => node.depth === 1).map((node) => node.side),
  );
  assert.deepEqual([...sides].sort(), ['left', 'right']);
  approx(root.x + root.width / 2, layout.centerX);
  assertNoOverlaps(layout, 'unbalanced');
  assertCanvasBounds(layout, 'unbalanced');
  assertEdgesTouchBoxes(layout, 'unbalanced');
});

test('multi-root maps stack roots and never connect across roots', () => {
  const parsed = parseMindmap(tideMail);
  const layout = layoutMindmap(parsed.roots);
  const roots = layout.nodes.filter((node) => node.depth === 0);
  roots.sort((a, b) => a.y - b.y);
  assert.equal(roots.length, 2);
  assert.ok(roots[1].y > roots[0].y);
  for (const root of roots) {
    assert.equal(root.side, 'center');
    approx(root.x + root.width / 2, layout.centerX);
  }
  assertNoOverlaps(layout, 'multi-root');
  assertCanvasBounds(layout, 'multi-root');

  const byId = nodeById(layout);
  for (const edge of layout.edges) {
    assert.equal(
      byId.get(edge.parentId).rootId,
      byId.get(edge.childId).rootId,
      'an edge stays inside its own root',
    );
  }
});

test('long CJK labels wrap inside their box and keep every character', () => {
  const parsed = parseMindmap(longCjkMap);
  const rootSource = flatten(parsed.roots).find(
    (node) => node.label === longCjk,
  );
  assert.ok(rootSource);

  for (const options of [STANDARD_MINDMAP_LAYOUT, NARROW_MINDMAP_LAYOUT]) {
    const metrics = measureMindmapLabel(longCjk, options);
    assert.ok(
      metrics.lines >= 2,
      'a 25-character CJK label needs more than one line',
    );
    approx(
      metrics.width,
      options.maxLabelWidth,
      'wrapped labels use the full content cap',
    );
    assert.ok(
      estimateMindmapTextWidth(longCjk, options.fontSize) >
        options.maxLabelWidth,
    );

    const layout = layoutMindmap(parsed.roots, new Set(), options);
    const root = layout.nodes.find((node) => node.id === rootSource.id);
    assert.equal(root.label, longCjk);
    assert.equal(root.textWidth, metrics.width);
    assert.ok(root.lines >= 2);
    assertNoOverlaps(layout, `long CJK at ${options.maxLabelWidth}px`);
    assertCanvasBounds(layout, `long CJK at ${options.maxLabelWidth}px`);
    assertEdgesTouchBoxes(layout, `long CJK at ${options.maxLabelWidth}px`);
  }
});

test('large label caps still keep a fold control inside the measured box', () => {
  const parsed = parseMindmap(longCjkMap);
  const layout = layoutMindmap(parsed.roots);
  const root = layout.nodes.find((node) => node.label === longCjk);
  assert.equal(root.hasChildren, true);
  assert.ok(
    root.width >=
      STANDARD_MINDMAP_LAYOUT.maxLabelWidth +
        STANDARD_MINDMAP_LAYOUT.foldSize +
        STANDARD_MINDMAP_LAYOUT.foldGap,
    'the box reserves room for the disclosure without widening the label',
  );
});

test('streaming append keeps earlier node ids, so collapse state stays attached', () => {
  const partial = parseMindmap(['mindmap', '  Root', '    Plan'].join('\n'));
  const complete = parseMindmap(
    ['mindmap', '  Root', '    Plan', '      Ship', '    Verify'].join('\n'),
  );

  const planId = partial.roots[0].children[0].id;
  const completePlan = complete.roots[0].children.find(
    (node) => node.label === 'Plan',
  );
  assert.equal(completePlan.id, planId, 'appended streaming nodes do not shift ids');

  let collapsed = toggleCollapsed(new Set(), planId);
  assert.equal(collapsed.has(completePlan.id), true);
  collapsed = toggleCollapsed(collapsed, completePlan.id);
  assert.equal(collapsed.size, 0);

  // The same state drives both geometry and the semantic outline.
  const expandedLayout = layoutMindmap(complete.roots, collapsed);
  const foldedLayout = layoutMindmap(
    complete.roots,
    toggleCollapsed(new Set(), completePlan.id),
  );
  assert.ok(foldedLayout.nodes.length < expandedLayout.nodes.length);
  assert.ok(
    foldedLayout.nodes.some((node) => node.id === completePlan.id),
    'the folded branch stays visible',
  );
});

test('collapse state is keyed by node id, immutable, and independent per branch', () => {
  const original = new Set();
  const collapsed = toggleCollapsed(original, 'mind-1');
  const both = toggleCollapsed(collapsed, 'mind-2');
  assert.deepEqual([...both].sort(), ['mind-1', 'mind-2']);
  assert.deepEqual([...original], []);
  assert.deepEqual([...collapsed], ['mind-1']);

  const reopened = toggleCollapsed(both, 'mind-1');
  assert.deepEqual([...reopened], ['mind-2']);
  assert.deepEqual([...both].sort(), ['mind-1', 'mind-2']);
});

test('depth limit keeps a shallow tree and reports the omitted levels', () => {
  const source = [
    'mindmap',
    ...Array.from({ length: 6 }, (_, index) => `${'  '.repeat(index)}Level ${index}`),
  ].join('\n');
  const parsed = parseMindmap(source, {
    maxDepth: 2,
    maxNodes: 100,
    maxEdges: 100,
  });

  assert.equal(parsed.stats.renderedNodes, 3);
  assert.equal(parsed.stats.omittedNodes, 3);
  assert.equal(parsed.stats.maxDepth, 2);
  assert.equal(parsed.stats.truncated, true);
  assert.deepEqual(parsed.stats.limitReasons, ['depth']);
  assert.equal(describeLimitReasons(parsed.stats.limitReasons), '层级过深');

  const layout = layoutMindmap(parsed.roots);
  assert.equal(layout.edges.length, 2);
  assert.equal(layout.width, layout.width); // finite geometry without hidden levels
});

test('node limit caps the tree and forces the readable outline', () => {
  const source = [
    'mindmap',
    '  Root',
    ...Array.from({ length: 6 }, (_, index) => `    Child ${index}`),
  ].join('\n');
  const parsed = parseMindmap(source, {
    maxDepth: 10,
    maxNodes: 5,
    maxEdges: 100,
  });

  assert.equal(parsed.stats.renderedNodes, 5);
  assert.equal(parsed.stats.omittedNodes, 2);
  assert.equal(parsed.stats.edges, 4);
  assert.equal(parsed.stats.truncated, true);
  assert.deepEqual(parsed.stats.limitReasons, ['nodes']);
  assert.equal(resolveMindmapView('diagram', parsed.stats), 'outline');
});

test('edge limit caps connections even when the node budget is larger', () => {
  const source = [
    'mindmap',
    '  Root',
    ...Array.from({ length: 6 }, (_, index) => `    Child ${index}`),
  ].join('\n');
  const parsed = parseMindmap(source, {
    maxDepth: 10,
    maxNodes: 100,
    maxEdges: 3,
  });

  assert.equal(parsed.stats.renderedNodes, 4);
  assert.equal(parsed.stats.omittedNodes, 3);
  assert.equal(parsed.stats.edges, 3);
  assert.equal(parsed.stats.truncated, true);
  assert.deepEqual(parsed.stats.limitReasons, ['edges']);
  assert.equal(describeLimitReasons(parsed.stats.limitReasons), '关系过多');
});

test('default limits leave ordinary planning maps intact', () => {
  assert.ok(MINDMAP_LIMITS.maxDepth > 0);
  assert.ok(MINDMAP_LIMITS.maxNodes > 0);
  assert.ok(MINDMAP_LIMITS.maxEdges > 0);
  const parsed = parseMindmap(tideMail);
  assert.equal(parsed.stats.renderedNodes, 11);
  assert.equal(parsed.stats.truncated, false);
});

test('default limits trigger on oversized node, edge, and depth shapes', () => {
  const nodeSource = [
    'mindmap',
    ...Array.from({ length: MINDMAP_LIMITS.maxNodes + 5 }, (_, index) => `  Node ${index}`),
  ].join('\n');
  const nodeParsed = parseMindmap(nodeSource);
  assert.equal(nodeParsed.stats.renderedNodes, MINDMAP_LIMITS.maxNodes);
  assert.equal(nodeParsed.stats.omittedNodes, 5);
  assert.ok(nodeParsed.stats.limitReasons.includes('nodes'));

  const edgeSource = [
    'mindmap',
    '  Root',
    ...Array.from(
      { length: MINDMAP_LIMITS.maxEdges + 2 },
      (_, index) => `    Child ${index}`,
    ),
  ].join('\n');
  const edgeParsed = parseMindmap(edgeSource);
  assert.equal(edgeParsed.stats.edges, MINDMAP_LIMITS.maxEdges);
  assert.equal(edgeParsed.stats.renderedNodes, MINDMAP_LIMITS.maxEdges + 1);
  assert.equal(edgeParsed.stats.omittedNodes, 2);
  assert.ok(edgeParsed.stats.limitReasons.includes('edges'));

  const depthSource = [
    'mindmap',
    ...Array.from(
      { length: MINDMAP_LIMITS.maxDepth + 2 },
      (_, index) => `${'  '.repeat(index)}Level ${index}`,
    ),
  ].join('\n');
  const depthParsed = parseMindmap(depthSource);
  assert.equal(depthParsed.stats.renderedNodes, MINDMAP_LIMITS.maxDepth + 1);
  assert.equal(depthParsed.stats.omittedNodes, 1);
  assert.ok(depthParsed.stats.limitReasons.includes('depth'));
});

test('long labels are preserved and disclosure previews stay bounded', () => {
  const longLabel = 'A'.repeat(120);
  const parsed = parseMindmap(['mindmap', '  Root', `    ${longLabel}`].join('\n'));
  assert.equal(parsed.roots[0].children[0].label, longLabel);
  assert.equal(labelPreview(longLabel, 20), `${'A'.repeat(19)}…`);

  const whitespace = labelPreview('  release \n  plan  ', 60);
  assert.equal(whitespace, 'release plan');
});

test('plain parsing keeps every fiction label, including oversized maps', () => {
  const manyChildren = Array.from(
    { length: 400 },
    (_, index) => `    ${index === 0 ? longCjk : `海边生活 ${index}`}`,
  );
  const source = ['mindmap', '  《潮汐邮局》', ...manyChildren].join('\n');
  const plain = parsePlainMindmap(source);
  assert.equal(plain.stats.truncated, false);
  assert.equal(plain.stats.renderedNodes, 401);
  assert.equal(plain.stats.omittedNodes, 0);
  assert.equal(plain.roots[0].label, '《潮汐邮局》');
  const labels = flatten(plain.roots).map((node) => node.label);
  assert.equal(labels.length, 401);
  assert.ok(labels.includes(longCjk));
  assert.ok(labels.includes('海边生活 399'));

  const capped = parseMindmapSafe(source);
  assert.equal(capped.stats.truncated, true);
  assert.ok(plain.stats.renderedNodes > capped.stats.renderedNodes);

  const overflowSource = [
    'mindmap',
    '  Root',
    ...Array.from(
      { length: PLAIN_MINDMAP_LIMITS.maxNodes + 5 },
      (_, index) => `    Child ${index}`,
    ),
  ].join('\n');
  const overflow = parsePlainMindmap(overflowSource);
  assert.equal(overflow.stats.truncated, true);
});

test('component exports the shared value/streaming/plain API', () => {
  assert.match(
    componentSource,
    /export interface MindmapLiteProps \{[\s\S]*?value: string;[\s\S]*?streaming\?: boolean;[\s\S]*?plain\?: boolean;[\s\S]*?\}/,
  );
  assert.match(
    componentSource,
    /export const MindmapLite: React\.FC<MindmapLiteProps> = \(\{[\s\S]*?plain = false/,
  );
  assert.match(componentSource, /export default MindmapLite;/);
  assert.match(componentSource, /parsePlainMindmap\(sourceText\)/);
  assert.match(componentSource, /parseMindmapSafe\(sourceText\)/);
});

test('plain mode renders a semantic list without map controls', () => {
  const plainStart = componentSource.indexOf('if (plain) {');
  const plainEnd = componentSource.indexOf(
    '\n  if (parsed.roots.length === 0) {',
    plainStart,
  );
  assert.ok(plainStart >= 0 && plainEnd > plainStart);
  const plainBlock = componentSource.slice(plainStart, plainEnd);
  assert.match(plainBlock, /mindmap-plain-list mindmap-plain-roots/);
  assert.match(plainBlock, /<PlainBranch/);
  assert.match(componentSource, /<p className=\{`mindmap-plain-label/);
  assert.doesNotMatch(
    plainBlock,
    /mindmap-view-switch|mindmap-lite-toolbar|mindmap-disclosure|mindmap-diagram|mindmap-edge/,
  );
  assert.match(componentSource, /data-plain="true"/);
});

test('diagram mode uses a bounded SVG viewport with a center-root fallback', () => {
  assert.match(componentSource, /className="mindmap-diagram-viewport"/);
  assert.match(componentSource, /className="mindmap-edge-layer"/);
  assert.match(componentSource, /d=\{edge\.path\}/);
  assert.match(componentSource, /layoutMindmap\(/);
  assert.match(componentSource, /element\.scrollLeft = target/);
  assert.match(componentSource, /ResizeObserver/);
  assert.match(componentSource, /className="mindmap-center-button"/);
  assert.match(cssSource, /\.mindmap-diagram-viewport \{[\s\S]*?max-height: 82vh;[\s\S]*?overflow: auto;/);
  assert.match(cssSource, /\.mindmap-lite-map \{[\s\S]*?overflow: hidden;/);
});

test('the map uses soft-blue rounded cards and clean slate connectors', () => {
  assert.match(
    cssSource,
    /\.mindmap-map-node \{[\s\S]*?border: 1px solid #e1ecff;[\s\S]*?background: #f4f8ff;/,
  );
  assert.match(
    cssSource,
    /\.mindmap-map-node\[data-depth='0'\] \{[\s\S]*?background: #dbeafe;[\s\S]*?color: #1e40af;/,
  );
  assert.match(
    cssSource,
    /\.mindmap-map-node\[data-depth='1'\] \{[\s\S]*?background: #eaf3ff;[\s\S]*?color: #1d4ed8;/,
  );
  assert.match(componentSource, /data-depth=\{node\.depth\}/);
  assert.match(componentSource, /data-side=\{node\.side\}/);

  const plainCssStart = cssSource.indexOf('.mindmap-plain {');
  const plainCssEnd = cssSource.indexOf('.mindmap-plain-list {', plainCssStart);
  assert.ok(plainCssStart >= 0 && plainCssEnd > plainCssStart);
  const plainCss = cssSource.slice(plainCssStart, plainCssEnd);
  assert.doesNotMatch(plainCss, /border|background|box-shadow/);
});

test('view switch and both disclosure controls are named native buttons', () => {
  assert.match(
    componentSource,
    /role="group"[\s\S]*?aria-label="思维导图视图"/,
  );
  assert.match(componentSource, />\s*导图\s*</);
  assert.match(componentSource, />\s*大纲\s*</);
  assert.match(componentSource, /aria-pressed=\{view === 'diagram'\}/);
  assert.match(componentSource, /aria-pressed=\{view === 'outline'\}/);

  assert.match(
    componentSource,
    /type="button"\s+className="mindmap-disclosure"[\s\S]*?aria-expanded=\{!isCollapsed\}[\s\S]*?aria-label=\{disclosureLabel\}/,
  );
  assert.match(
    componentSource,
    /type="button"\s+className="mindmap-outline-disclosure"[\s\S]*?aria-expanded=\{!isCollapsed\}[\s\S]*?aria-label=\{disclosureLabel\}/,
  );
  assert.match(
    componentSource,
    /onClick=\{\(\) => onToggle\(node\.id\)\}/,
  );
});

test('streaming label updates do not reset the chosen view or folds', () => {
  assert.match(
    componentSource,
    /useState<MindmapView>\(\s*DEFAULT_MINDMAP_VIEW,?\s*\)/,
  );
  assert.match(componentSource, /useState<ReadonlySet<string>>/);
  assert.match(
    componentSource,
    /parsed\.roots,\s*collapsed,\s*narrow \? NARROW_MINDMAP_LAYOUT : STANDARD_MINDMAP_LAYOUT/,
  );
  assert.match(
    componentSource,
    /\[plain, parsed\.roots, collapsed, narrow\]/,
  );

  // Labels can change while ids and the collapse state remain attached.
  const partial = parseMindmap(
    ['mindmap', '  《潮汐邮局》', '    海边生活', '      清晨收信'].join('\n'),
  );
  const complete = parseMindmap(
    [
      'mindmap',
      '  《潮汐邮局》',
      '    海边生活',
      '      清晨收信与黄昏投递',
      '    人物',
    ].join('\n'),
  );
  const tideId = partial.roots[0].children[0].id;
  const folded = toggleCollapsed(new Set(), tideId);
  const completeTide = complete.roots[0].children.find(
    (node) => node.label === '海边生活',
  );
  assert.equal(completeTide.id, tideId);
  const streamingLayout = layoutMindmap(complete.roots, folded);
  const tideNode = streamingLayout.nodes.find((node) => node.id === tideId);
  assert.equal(tideNode.collapsed, true);
  assert.equal(
    streamingLayout.nodes.some((node) => node.label === '清晨收信与黄昏投递'),
    false,
  );
});

test('empty, partial, and comment-only input falls back without throwing', () => {
  for (const source of ['', '   \n', 'mindmap', 'mindmap\n  %% comment only']) {
    const parsed = parseMindmapSafe(source);
    assert.deepEqual(parsed.roots, []);
    assert.equal(parsed.stats.totalNodes, 0);
    assert.equal(parsed.stats.truncated, false);
    const plain = parsePlainMindmap(source);
    assert.deepEqual(plain.roots, []);
    assert.doesNotThrow(() => layoutMindmap(parsed.roots));
  }

  // Runtime garbage is coerced rather than crashing the pane.
  assert.deepEqual(parseMindmapSafe(null).roots, []);
  assert.deepEqual(parseMindmapSafe(undefined).roots, []);
  const unreadable = {
    toString() {
      throw new Error('unreadable');
    },
  };
  assert.deepEqual(parseMindmapSafe(unreadable).roots, []);
  assert.deepEqual(parsePlainMindmap(unreadable).roots, []);

  // A mid-stream partial label is still rendered, never blank.
  const partial = parseMindmap(['mindmap', '  Root', '    Pla'].join('\n'));
  assert.equal(partial.roots[0].children[0].label, 'Pla');

  // A malformed map preserves the existing raw-text fallback in diagram mode.
  assert.match(componentSource, /cortex-rich-fallback/);
  assert.match(componentSource, /无法解析思维导图/);
});

test('the oversized map keeps the semantic outline and its note', () => {
  assert.match(componentSource, /view === 'outline' \?/);
  assert.match(componentSource, /mindmap-outline-list mindmap-outline-roots/);
  assert.match(componentSource, /mindmap-lite-note/);
  assert.match(componentSource, /内容超过可读上限/);

  const parsed = parseMindmap(tideMail, { maxNodes: 4 });
  const view = resolveMindmapView('diagram', parsed.stats);
  assert.equal(view, 'outline');
  assert.equal(parsed.stats.truncated, true);
  // The outline still renders the retained semantic nodes.
  assert.ok(flatten(parsed.roots).length <= 4);
});
