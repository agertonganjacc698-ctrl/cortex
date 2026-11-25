export interface MindNode {
  id: string;
  label: string;
  depth: number;
  children: MindNode[];
}

export type MindmapView = 'diagram' | 'outline';
export type MindmapLimitReason = 'depth' | 'nodes' | 'edges';

export interface MindmapLimits {
  maxDepth: number;
  maxNodes: number;
  maxEdges: number;
}

export interface MindmapStats {
  /** Labels found in the source, including ones dropped by a limit. */
  totalNodes: number;
  /** Labels that made it into the tree. */
  renderedNodes: number;
  omittedNodes: number;
  /** Rendered parent/child connections. */
  edges: number;
  /** Deepest rendered node; roots are depth 0. */
  maxDepth: number;
  truncated: boolean;
  limitReasons: MindmapLimitReason[];
}

export interface MindmapParseResult {
  roots: MindNode[];
  stats: MindmapStats;
}

/** The pre-existing presentation stays the default. */
export const DEFAULT_MINDMAP_VIEW: MindmapView = 'diagram';

/**
 * Deliberately generous, but small enough that a single unreadable Mermaid
 * graph cannot flood a narrow chat panel. When any limit is crossed the
 * component keeps the readable outline instead of drawing the graph.
 */
export const MINDMAP_LIMITS: MindmapLimits = {
  maxDepth: 24,
  maxNodes: 300,
  maxEdges: 240,
};

/**
 * Plain mode is a reading view: it intentionally keeps far more of the
 * source than the interactive map. The cap is still finite so a pathological
 * fence cannot build an unbounded DOM; callers fall back to the raw text when
 * this cap is crossed.
 */
export const PLAIN_MINDMAP_LIMITS: MindmapLimits = {
  maxDepth: 128,
  maxNodes: 4000,
  maxEdges: 3999,
};

const LIMIT_REASON_ORDER: MindmapLimitReason[] = ['nodes', 'edges', 'depth'];

export function cleanLabel(line: string): string {
  let value = line.trim();
  // Strip optional leading markdown list bullets ("- Branch", "* Branch") that
  // models frequently emit inside indented mindmap blocks.
  value = value.replace(/^[-*]\s+/, '');
  // Mermaid presentation suffixes are not label text. Strip them before
  // unwrapping shapes, otherwise A[Text]:::accent leaves visible brackets.
  value = value.replace(/\s*::icon\([^)]*\)\s*/g, ' ');
  value = value.replace(/\s*:::(?:[\w-]+)\s*$/g, '');
  value = value.trim();
  // Remove mermaid shape wrappers and optional node ids: A((Text)), A[Text],
  // A(Text), A{Text}, A>Text], etc.
  value = value.replace(/^([\w-]+)\s*(?=[\[({>])/, '');
  value = value.replace(/^\(\((.*)\)\)$/, '$1');
  value = value.replace(/^\(\[(.*)\]\)$/, '$1');
  value = value.replace(/^\[\[(.*)\]\]$/, '$1');
  value = value.replace(/^\[(.*)\]$/, '$1');
  value = value.replace(/^\((.*)\)$/, '$1');
  value = value.replace(/^\{\{(.*)\}\}$/, '$1');
  value = value.replace(/^\{(.*)\}$/, '$1');
  value = value.replace(/^>(.*)\]$/, '$1');
  value = value.trim();
  // Unwrap Mermaid quoted labels like A["Label (note)"] -> Label (note).
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    value = value.slice(1, -1).replace(/\\"/g, '"').trim();
  }
  // Remove inline markdown bold markers that don't render in plain text nodes.
  value = value.replace(/\*\*([^*]+)\*\*/g, '$1');
  return value.trim();
}

function normalizeLimit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function resolveLimits(overrides?: Partial<MindmapLimits>): MindmapLimits {
  return {
    maxDepth: normalizeLimit(overrides?.maxDepth, MINDMAP_LIMITS.maxDepth),
    maxNodes: normalizeLimit(overrides?.maxNodes, MINDMAP_LIMITS.maxNodes),
    maxEdges: normalizeLimit(overrides?.maxEdges, MINDMAP_LIMITS.maxEdges),
  };
}

export function emptyMindmapResult(): MindmapParseResult {
  return {
    roots: [],
    stats: {
      totalNodes: 0,
      renderedNodes: 0,
      omittedNodes: 0,
      edges: 0,
      maxDepth: 0,
      truncated: false,
      limitReasons: [],
    },
  };
}

/**
 * Parse the indentation Mermaid mindmap dialect used by the existing
 * component. The tree is built once per source; both views render from it.
 * Nodes past a limit are counted and skipped, so malformed or runaway input
 * still yields a small, honest outline instead of a giant tree.
 */
export function parseMindmap(
  source: string,
  overrides?: Partial<MindmapLimits>,
): MindmapParseResult {
  const limits = resolveLimits(overrides);
  const text = typeof source === 'string' ? source : String(source ?? '');
  const roots: MindNode[] = [];
  const stack: Array<{
    indent: number;
    depth: number;
    kept: boolean;
    node: MindNode | null;
  }> = [];
  const reasons = new Set<MindmapLimitReason>();
  let nextId = 0;
  let totalNodes = 0;
  let renderedNodes = 0;
  let edges = 0;
  let maxDepth = 0;

  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue;
    const trimmed = raw.trim();
    if (/^mindmap\b/i.test(trimmed) || trimmed.startsWith('%%')) continue;
    const indent = raw.match(/^\s*/)?.[0].replace(/\t/g, '  ').length || 0;
    const label = cleanLabel(trimmed);
    if (!label) continue;

    totalNodes += 1;
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    const parent = stack.length ? stack[stack.length - 1] : null;
    const depth = parent ? parent.depth + 1 : 0;

    let kept = parent ? parent.kept : true;
    if (kept && depth > limits.maxDepth) {
      kept = false;
      reasons.add('depth');
    }
    if (kept && renderedNodes >= limits.maxNodes) {
      kept = false;
      reasons.add('nodes');
    }
    if (kept && parent && edges >= limits.maxEdges) {
      kept = false;
      reasons.add('edges');
    }

    let node: MindNode | null = null;
    if (kept) {
      node = {
        id: `mind-${nextId++}`,
        label,
        depth,
        children: [],
      };
      if (parent?.node) {
        parent.node.children.push(node);
        edges += 1;
      } else {
        roots.push(node);
      }
      renderedNodes += 1;
      if (depth > maxDepth) maxDepth = depth;
    }

    stack.push({ indent, depth, kept, node });
  }

  const omittedNodes = totalNodes - renderedNodes;
  return {
    roots,
    stats: {
      totalNodes,
      renderedNodes,
      omittedNodes,
      edges,
      maxDepth,
      truncated: omittedNodes > 0,
      limitReasons: LIMIT_REASON_ORDER.filter((reason) => reasons.has(reason)),
    },
  };
}

/** Defensive wrapper so unreadable input reaches the raw-text fallback. */
export function parseMindmapSafe(
  source: string,
  overrides?: Partial<MindmapLimits>,
): MindmapParseResult {
  try {
    return parseMindmap(source, overrides);
  } catch {
    return emptyMindmapResult();
  }
}

/**
 * Parse for the prose/plain presentation. This reuses the same tree builder
 * and label cleaning as the visual map, only with a much larger readable cap.
 */
export function parsePlainMindmap(source: string): MindmapParseResult {
  return parseMindmapSafe(source, PLAIN_MINDMAP_LIMITS);
}

/**
 * Oversized input always uses the outline. This keeps the requested view in
 * React state so a stream that later fits can return to the default diagram.
 */
export function resolveMindmapView(
  requested: MindmapView,
  stats: Pick<MindmapStats, 'truncated'>,
): MindmapView {
  return stats.truncated ? 'outline' : requested;
}

export function toggleCollapsed(
  collapsed: ReadonlySet<string>,
  nodeId: string,
): Set<string> {
  const next = new Set(collapsed);
  if (next.has(nodeId)) next.delete(nodeId);
  else next.add(nodeId);
  return next;
}

/** Collect ids of non-root nodes that have children (for collapse-branches toggle). */
export function collectBranchNodeIds(roots: readonly MindNode[]): string[] {
  const ids: string[] = [];
  const visit = (node: MindNode) => {
    if (node.depth >= 1 && node.children.length > 0) ids.push(node.id);
    for (const child of node.children) visit(child);
  };
  for (const root of roots) visit(root);
  return ids;
}

function countDescendants(node: MindNode): number {
  let count = 0;
  for (const child of node.children) {
    count += 1 + countDescendants(child);
  }
  return count;
}

/** Keep disclosure names short even when a node label is very long. */
export function labelPreview(label: string, maxLength = 60): string {
  const compact = String(label ?? '').replace(/\s+/g, ' ').trim();
  if (maxLength <= 0) return '';
  return compact.length > maxLength
    ? `${compact.slice(0, Math.max(0, maxLength - 1))}…`
    : compact;
}

export function describeLimitReasons(
  reasons: readonly MindmapLimitReason[],
): string {
  const labels: Record<MindmapLimitReason, string> = {
    nodes: '节点过多',
    edges: '关系过多',
    depth: '层级过深',
  };
  return reasons.map((reason) => labels[reason]).join('、');
}

/* --------------------------------------------------------------------------
 * Diagram geometry
 *
 * The map is laid out in plain numbers so it can be tested without a DOM.
 * Roots live in one centered column; their visible children are distributed
 * across a right and a left column tree. Every column is as wide as the
 * widest label that lands in it, so SVG connections always terminate on a
 * real box edge rather than at a guessed offset.
 * ----------------------------------------------------------------------- */

export type MindmapSide = 'center' | 'left' | 'right';

export interface MindmapRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MindmapLayoutOptions {
  /** Widest content area available to a single label, in CSS pixels. */
  maxLabelWidth: number;
  minNodeWidth: number;
  /** Horizontal breathing room between two label columns. */
  columnGap: number;
  /** Vertical gap between sibling subtrees. */
  rowGap: number;
  /** Vertical gap between multiple independent roots. */
  rootGap: number;
  paddingX: number;
  paddingY: number;
  lineHeight: number;
  fontSize: number;
  foldSize: number;
  foldGap: number;
  /** Empty room around the canvas so edge strokes are never clipped. */
  canvasPadding: number;
}

export const STANDARD_MINDMAP_LAYOUT: MindmapLayoutOptions = {
  maxLabelWidth: 180,
  minNodeWidth: 56,
  columnGap: 44,
  rowGap: 14,
  rootGap: 30,
  paddingX: 10,
  paddingY: 6,
  lineHeight: 18,
  fontSize: 13,
  foldSize: 22,
  foldGap: 6,
  canvasPadding: 18,
};

export const NARROW_MINDMAP_LAYOUT: MindmapLayoutOptions = {
  ...STANDARD_MINDMAP_LAYOUT,
  maxLabelWidth: 126,
  minNodeWidth: 44,
  columnGap: 28,
  rowGap: 12,
  rootGap: 24,
  paddingX: 9,
  paddingY: 6,
  lineHeight: 17,
  fontSize: 12.5,
  foldGap: 4,
  canvasPadding: 14,
};

export interface MindmapLabelMetrics {
  /** Rendered line count under the configured width. */
  lines: number;
  /** Content width used for the node box. Wrapped labels use the full cap. */
  width: number;
  height: number;
}

export interface MindmapLayoutNode extends MindmapRect {
  id: string;
  label: string;
  depth: number;
  side: MindmapSide;
  parentId: string | null;
  rootId: string;
  /** Branch index (0-based among depth-1 siblings, -1 for root) for subtle color harmony. */
  branchIndex: number;
  /** True when the source node has children, even if they are folded away. */
  hasChildren: boolean;
  collapsed: boolean;
  /** Number of hidden descendants when collapsed (0 otherwise). */
  hiddenCount: number;
  lines: number;
  textWidth: number;
}

export interface MindmapEdge {
  id: string;
  parentId: string;
  childId: string;
  side: MindmapSide;
  depth: number;
  branchIndex: number;
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  /** Cubic path that begins and ends exactly on the two node boxes. */
  path: string;
}

export interface MindmapLayout {
  nodes: MindmapLayoutNode[];
  edges: MindmapEdge[];
  width: number;
  height: number;
  /** Horizontal center of the root column inside the canvas. */
  centerX: number;
  rootIds: string[];
  options: MindmapLayoutOptions;
}

interface MeasuredNode {
  node: MindNode;
  depth: number;
  side: MindmapSide;
  parentId: string | null;
  rootId: string;
  branchIndex: number;
  hasChildren: boolean;
  collapsed: boolean;
  hiddenCount: number;
  children: MeasuredNode[];
  lines: number;
  textWidth: number;
  width: number;
  height: number;
  subtreeHeight: number;
  x: number;
  y: number;
}

/** Glyphs vary by font; a small upward bias keeps wrapping conservative. */
const TEXT_WIDTH_SAFETY = 1.08;

function finiteAtLeast(
  value: number | undefined,
  fallback: number,
  minimum: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(minimum, value);
}

export function resolveMindmapLayoutOptions(
  overrides?: Partial<MindmapLayoutOptions>,
): MindmapLayoutOptions {
  const base = STANDARD_MINDMAP_LAYOUT;
  return {
    maxLabelWidth: finiteAtLeast(overrides?.maxLabelWidth, base.maxLabelWidth, 24),
    minNodeWidth: finiteAtLeast(overrides?.minNodeWidth, base.minNodeWidth, 0),
    columnGap: finiteAtLeast(overrides?.columnGap, base.columnGap, 0),
    rowGap: finiteAtLeast(overrides?.rowGap, base.rowGap, 0),
    rootGap: finiteAtLeast(overrides?.rootGap, base.rootGap, 0),
    paddingX: finiteAtLeast(overrides?.paddingX, base.paddingX, 0),
    paddingY: finiteAtLeast(overrides?.paddingY, base.paddingY, 0),
    lineHeight: finiteAtLeast(overrides?.lineHeight, base.lineHeight, 8),
    fontSize: finiteAtLeast(overrides?.fontSize, base.fontSize, 6),
    foldSize: finiteAtLeast(overrides?.foldSize, base.foldSize, 0),
    foldGap: finiteAtLeast(overrides?.foldGap, base.foldGap, 0),
    canvasPadding: finiteAtLeast(
      overrides?.canvasPadding,
      base.canvasPadding,
      0,
    ),
  };
}

function isWideCodePoint(codePoint: number): boolean {
  return (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    (codePoint >= 0x2e80 && codePoint <= 0x303e) ||
    (codePoint >= 0x3041 && codePoint <= 0x33ff) ||
    (codePoint >= 0x3400 && codePoint <= 0x4dbf) ||
    (codePoint >= 0x4e00 && codePoint <= 0x9fff) ||
    (codePoint >= 0xa000 && codePoint <= 0xa4cf) ||
    (codePoint >= 0xa960 && codePoint <= 0xa97f) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f000 && codePoint <= 0x1faff) ||
    (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  );
}

function isZeroWidthCodePoint(codePoint: number): boolean {
  return (
    codePoint === 0x200b ||
    codePoint === 0x200c ||
    codePoint === 0x200d ||
    (codePoint >= 0x0300 && codePoint <= 0x036f) ||
    (codePoint >= 0x200e && codePoint <= 0x200f) ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2060 && codePoint <= 0x2064) ||
    (codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
    (codePoint >= 0xe0100 && codePoint <= 0xe01ef)
  );
}

function estimateCharWidth(char: string, fontSize: number): number {
  const codePoint = char.codePointAt(0) ?? 0;
  if (char === '\n' || char === '\r' || isZeroWidthCodePoint(codePoint)) {
    return 0;
  }
  if (codePoint <= 0x20) return fontSize * 0.3;
  if (isWideCodePoint(codePoint)) return fontSize;
  if (codePoint >= 0x41 && codePoint <= 0x5a) {
    return fontSize * (codePoint === 0x4d || codePoint === 0x57 ? 0.86 : 0.68);
  }
  if (codePoint >= 0x61 && codePoint <= 0x7a) return fontSize * 0.56;
  if (codePoint >= 0x30 && codePoint <= 0x39) return fontSize * 0.58;
  if ('.,:;\'!|`'.includes(char)) return fontSize * 0.3;
  if ('()[]{}/\\-_'.includes(char)) return fontSize * 0.4;
  if (codePoint >= 0x00a1 && codePoint <= 0x00ff) return fontSize * 0.56;
  return fontSize * 0.62;
}

export function estimateMindmapTextWidth(
  label: string,
  fontSize = STANDARD_MINDMAP_LAYOUT.fontSize,
): number {
  const size =
    Number.isFinite(fontSize) && fontSize > 0
      ? fontSize
      : STANDARD_MINDMAP_LAYOUT.fontSize;
  let total = 0;
  for (const char of Array.from(String(label ?? ''))) {
    total += estimateCharWidth(char, size) * TEXT_WIDTH_SAFETY;
  }
  return total;
}

export function measureMindmapLabel(
  label: string,
  overrides?: Partial<MindmapLayoutOptions>,
): MindmapLabelMetrics {
  const options = resolveMindmapLayoutOptions(overrides);
  const chars = Array.from(String(label ?? ''));
  if (chars.length === 0) {
    return { lines: 1, width: 0, height: options.lineHeight };
  }

  let naturalWidth = 0;
  let lineWidth = 0;
  let lines = 1;
  for (const char of chars) {
    const width = estimateCharWidth(char, options.fontSize) * TEXT_WIDTH_SAFETY;
    naturalWidth += width;
    if (lineWidth > 0 && lineWidth + width > options.maxLabelWidth + 0.001) {
      lines += 1;
      lineWidth = width;
    } else {
      lineWidth += width;
    }
  }

  // Wrapped text uses the full cap so the browser wraps at exactly the width
  // the layout measured against. Otherwise a wrapped label could narrow its
  // own column and gain an extra line in the DOM.
  const wrapped = naturalWidth > options.maxLabelWidth + 0.001;
  return {
    lines,
    width: wrapped ? options.maxLabelWidth : naturalWidth,
    height: lines * options.lineHeight,
  };
}

function visibleNodeWeight(
  node: MindNode,
  collapsed: ReadonlySet<string>,
): number {
  if (node.children.length === 0 || collapsed.has(node.id)) return 1;
  let total = 0;
  for (const child of node.children) {
    total += visibleNodeWeight(child, collapsed);
  }
  return Math.max(1, total);
}

/**
 * Keep source order, but distribute direct children by visible subtree
 * weight so a lopsided map still uses both sides. Ties go to the right.
 */
function splitChildSides(
  children: readonly MindNode[],
  collapsed: ReadonlySet<string>,
): Map<string, MindmapSide> {
  const sides = new Map<string, MindmapSide>();
  let rightWeight = 0;
  let leftWeight = 0;
  for (const child of children) {
    const weight = visibleNodeWeight(child, collapsed);
    if (rightWeight <= leftWeight) {
      sides.set(child.id, 'right');
      rightWeight += weight;
    } else {
      sides.set(child.id, 'left');
      leftWeight += weight;
    }
  }
  return sides;
}

function measureRenderNode(
  node: MindNode,
  depth: number,
  side: MindmapSide,
  parentId: string | null,
  rootId: string,
  branchIndex: number,
  collapsed: ReadonlySet<string>,
  options: MindmapLayoutOptions,
): MeasuredNode {
  const hasChildren = node.children.length > 0;
  const isCollapsed = hasChildren && collapsed.has(node.id);
  const hiddenCount = isCollapsed ? countDescendants(node) : 0;
  // Root and first-level labels are heavier in CSS; measuring them slightly
  // wider prevents the rendered text from gaining a hidden extra line.
  const weightScale = depth === 0 ? 1.06 : depth === 1 ? 1.03 : 1;
  const metrics = measureMindmapLabel(node.label, {
    ...options,
    fontSize: options.fontSize * weightScale,
  });
  const foldWidth = hasChildren ? options.foldSize + options.foldGap : 0;
  const width = Math.max(
    options.minNodeWidth,
    metrics.width + options.paddingX * 2 + foldWidth,
  );
  const height = metrics.height + options.paddingY * 2;
  const measured: MeasuredNode = {
    node,
    depth,
    side,
    parentId,
    rootId,
    branchIndex,
    hasChildren,
    collapsed: isCollapsed,
    hiddenCount,
    children: [],
    lines: metrics.lines,
    textWidth: metrics.width,
    width,
    height,
    subtreeHeight: height,
    x: 0,
    y: 0,
  };

  if (!isCollapsed) {
    if (depth === 0) {
      const sides = splitChildSides(node.children, collapsed);
      measured.children = node.children.map((child, childIdx) =>
        measureRenderNode(
          child,
          1,
          sides.get(child.id) ?? 'right',
          node.id,
          rootId,
          childIdx,
          collapsed,
          options,
        ),
      );
    } else {
      measured.children = node.children.map((child) =>
        measureRenderNode(
          child,
          depth + 1,
          side,
          node.id,
          rootId,
          branchIndex,
          collapsed,
          options,
        ),
      );
    }
  }

  return measured;
}

function measureRenderSubtree(node: MeasuredNode, rowGap: number): number {
  if (node.children.length === 0) {
    node.subtreeHeight = node.height;
    return node.subtreeHeight;
  }
  let total = 0;
  node.children.forEach((child, index) => {
    total += measureRenderSubtree(child, rowGap);
    if (index > 0) total += rowGap;
  });
  node.subtreeHeight = Math.max(node.height, total);
  return node.subtreeHeight;
}

function blockHeight(children: readonly MeasuredNode[], rowGap: number): number {
  if (children.length === 0) return 0;
  let total = 0;
  children.forEach((child, index) => {
    total += child.subtreeHeight;
    if (index > 0) total += rowGap;
  });
  return total;
}

function placeSubtree(node: MeasuredNode, top: number, rowGap: number): void {
  node.y = top + (node.subtreeHeight - node.height) / 2;
  if (node.children.length === 0) return;
  const childrenHeight = blockHeight(node.children, rowGap);
  let cursor = top + (node.subtreeHeight - childrenHeight) / 2;
  for (const child of node.children) {
    placeSubtree(child, cursor, rowGap);
    cursor += child.subtreeHeight + rowGap;
  }
}

function placeBlock(
  children: readonly MeasuredNode[],
  top: number,
  rowGap: number,
): void {
  let cursor = top;
  for (const child of children) {
    placeSubtree(child, cursor, rowGap);
    cursor += child.subtreeHeight + rowGap;
  }
}

function collectRenderNode(node: MeasuredNode, out: MeasuredNode[]): void {
  out.push(node);
  for (const child of node.children) collectRenderNode(child, out);
}

function bumpColumn(columns: number[], index: number, width: number): void {
  while (columns.length <= index) columns.push(0);
  columns[index] = Math.max(columns[index], width);
}

function columnExtent(columns: readonly number[], columnGap: number): number {
  return columns.reduce((total, width) => total + width + columnGap, 0);
}

function formatCoordinate(value: number): string {
  return String(Math.round(value * 100) / 100);
}

function buildEdgePath(
  side: MindmapSide,
  startX: number,
  startY: number,
  endX: number,
  endY: number,
): string {
  const distance = Math.abs(endX - startX);
  const bend = Math.max(0, Math.min(56, distance * 0.5));
  const direction = side === 'left' ? -1 : 1;
  const firstControlX = startX + direction * bend;
  const secondControlX = endX - direction * bend;
  return [
    `M ${formatCoordinate(startX)} ${formatCoordinate(startY)}`,
    `C ${formatCoordinate(firstControlX)} ${formatCoordinate(startY)},`,
    `${formatCoordinate(secondControlX)} ${formatCoordinate(endY)},`,
    `${formatCoordinate(endX)} ${formatCoordinate(endY)}`,
  ].join(' ');
}

/**
 * Convert parsed roots into positioned boxes and connecting paths.
 * `collapsed` matches the disclosure state used by the React component;
 * folded descendants are omitted from nodes, edges, and canvas bounds.
 */
export function layoutMindmap(
  roots: readonly MindNode[],
  collapsed: ReadonlySet<string> = new Set<string>(),
  overrides?: Partial<MindmapLayoutOptions>,
): MindmapLayout {
  const options = resolveMindmapLayoutOptions(overrides);
  const sourceRoots = Array.isArray(roots) ? roots : [];
  if (sourceRoots.length === 0) {
    return {
      nodes: [],
      edges: [],
      width: 0,
      height: 0,
      centerX: 0,
      rootIds: [],
      options,
    };
  }

  const measuredRoots = sourceRoots.map((root) =>
    measureRenderNode(root, 0, 'center', null, root.id, -1, collapsed, options),
  );
  for (const root of measuredRoots) {
    measureRenderSubtree(root, options.rowGap);
  }

  const allNodes: MeasuredNode[] = [];
  for (const root of measuredRoots) collectRenderNode(root, allNodes);

  let rootColumnWidth = 0;
  const leftColumns: number[] = [];
  const rightColumns: number[] = [];
  for (const node of allNodes) {
    if (node.side === 'center') {
      rootColumnWidth = Math.max(rootColumnWidth, node.width);
      continue;
    }
    const column = Math.max(0, node.depth - 1);
    if (node.side === 'left') bumpColumn(leftColumns, column, node.width);
    else bumpColumn(rightColumns, column, node.width);
  }

  const leftExtent = columnExtent(leftColumns, options.columnGap);
  const rightExtent = columnExtent(rightColumns, options.columnGap);
  const centerX = options.canvasPadding + leftExtent + rootColumnWidth / 2;
  const width =
    options.canvasPadding * 2 + leftExtent + rootColumnWidth + rightExtent;

  for (const node of allNodes) {
    if (node.side === 'center') {
      node.x = centerX - node.width / 2;
    } else if (node.side === 'right') {
      let columnLeft =
        centerX + rootColumnWidth / 2 + options.columnGap;
      for (let index = 0; index < node.depth - 1; index += 1) {
        columnLeft += (rightColumns[index] ?? 0) + options.columnGap;
      }
      node.x = columnLeft;
    } else {
      let columnRight =
        centerX - rootColumnWidth / 2 - options.columnGap;
      for (let index = 0; index < node.depth - 1; index += 1) {
        columnRight -= (leftColumns[index] ?? 0) + options.columnGap;
      }
      node.x = columnRight - node.width;
    }
  }

  let cursor = options.canvasPadding;
  for (const root of measuredRoots) {
    const rightChildren = root.children.filter(
      (child) => child.side === 'right',
    );
    const leftChildren = root.children.filter((child) => child.side === 'left');
    const rightHeight = blockHeight(rightChildren, options.rowGap);
    const leftHeight = blockHeight(leftChildren, options.rowGap);
    const extent = Math.max(root.height, rightHeight, leftHeight);
    root.y = cursor + (extent - root.height) / 2;
    placeBlock(rightChildren, cursor + (extent - rightHeight) / 2, options.rowGap);
    placeBlock(leftChildren, cursor + (extent - leftHeight) / 2, options.rowGap);
    cursor += extent + options.rootGap;
  }
  const height =
    cursor - options.rootGap + options.canvasPadding;

  const byId = new Map<string, MeasuredNode>();
  for (const node of allNodes) byId.set(node.node.id, node);

  const edges: MindmapEdge[] = [];
  for (const child of allNodes) {
    if (!child.parentId) continue;
    const parent = byId.get(child.parentId);
    if (!parent) continue;
    const side = child.side === 'center' ? 'right' : child.side;
    const startX =
      side === 'left' ? parent.x : parent.x + parent.width;
    const endX = side === 'left' ? child.x + child.width : child.x;
    const startY = parent.y + parent.height / 2;
    const endY = child.y + child.height / 2;
    edges.push({
      id: `edge-${parent.node.id}-${child.node.id}`,
      parentId: parent.node.id,
      childId: child.node.id,
      side,
      depth: child.depth,
      branchIndex: child.branchIndex,
      startX,
      startY,
      endX,
      endY,
      path: buildEdgePath(side, startX, startY, endX, endY),
    });
  }

  return {
    nodes: allNodes.map((node) => ({
      id: node.node.id,
      label: node.node.label,
      depth: node.depth,
      side: node.side,
      parentId: node.parentId,
      rootId: node.rootId,
      branchIndex: node.branchIndex,
      hasChildren: node.hasChildren,
      collapsed: node.collapsed,
      hiddenCount: node.hiddenCount,
      lines: node.lines,
      textWidth: node.textWidth,
      x: node.x,
      y: node.y,
      width: node.width,
      height: node.height,
    })),
    edges,
    width,
    height,
    centerX,
    rootIds: measuredRoots.map((root) => root.node.id),
    options,
  };
}
