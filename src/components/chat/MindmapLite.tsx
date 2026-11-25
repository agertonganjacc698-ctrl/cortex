import React, {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  collectBranchNodeIds,
  DEFAULT_MINDMAP_VIEW,
  describeLimitReasons,
  labelPreview,
  layoutMindmap,
  NARROW_MINDMAP_LAYOUT,
  parseMindmapSafe,
  parsePlainMindmap,
  resolveMindmapView,
  STANDARD_MINDMAP_LAYOUT,
  toggleCollapsed,
  type MindmapLayout,
  type MindmapLayoutNode,
  type MindmapView,
  type MindNode,
} from './MindmapLite.helpers';
import './MindmapLite.css';

export interface MindmapLiteProps {
  value: string;
  streaming?: boolean;
  /** Reading presentation for prose replies: labels never become a map UI. */
  plain?: boolean;
}

const NARROW_VIEWPORT = 560;
const MIN_SCALE = 0.45;
const MAX_SCALE = 1.6;
const SCALE_STEP = 0.15;

function clampScale(value: number): number {
  return Math.round(Math.min(MAX_SCALE, Math.max(MIN_SCALE, value)) * 100) / 100;
}

function hasPlainSourceText(source: string): boolean {
  return source.split('\n').some((line) => {
    const trimmed = line.trim();
    if (!trimmed) return false;
    if (/^mindmap\b/i.test(trimmed)) return false;
    if (trimmed.startsWith('%%')) return false;
    return true;
  });
}

const PlainBranch: React.FC<{ node: MindNode; depth: number }> = ({
  node,
  depth,
}) => (
  <li className="mindmap-plain-item">
    <p className={`mindmap-plain-label depth-${Math.min(4, depth)}`}>
      {node.label}
    </p>
    {node.children.length > 0 && (
      <ul className="mindmap-plain-list">
        {node.children.map((child) => (
          <PlainBranch key={child.id} node={child} depth={depth + 1} />
        ))}
      </ul>
    )}
  </li>
);

interface DiagramNodeProps {
  node: MindmapLayoutNode;
  onToggle: (nodeId: string) => void;
  onHoverChange: (nodeId: string | null) => void;
  highlighted: boolean;
  idBase: string;
}

const DiagramNode: React.FC<DiagramNodeProps> = ({
  node,
  onToggle,
  onHoverChange,
  highlighted,
  idBase,
}) => {
  const isCollapsed = node.collapsed;
  const disclosureLabel = `${isCollapsed ? '展开' : '收起'}分支：${labelPreview(
    node.label,
  )}`;
  const foldGlyph = isCollapsed
    ? node.hiddenCount > 0
      ? `+${node.hiddenCount}`
      : '+'
    : '−';
  const disclosure = node.hasChildren ? (
    <button
      type="button"
      className="mindmap-disclosure"
      aria-expanded={!isCollapsed}
      aria-label={disclosureLabel}
      title={disclosureLabel}
      data-has-count={isCollapsed && node.hiddenCount > 0 ? 'true' : undefined}
      onClick={() => onToggle(node.id)}
    >
      <span aria-hidden="true">{foldGlyph}</span>
    </button>
  ) : null;

  return (
    <div
      id={`${idBase}-${node.id}`}
      className={`mindmap-map-node depth-${Math.min(4, node.depth)}${
        highlighted ? ' is-highlighted' : ''
      }`}
      data-side={node.side}
      data-depth={node.depth}
      data-branch={node.branchIndex >= 0 ? node.branchIndex % 6 : undefined}
      data-node-id={node.id}
      data-collapsed={isCollapsed ? 'true' : undefined}
      onMouseEnter={() => onHoverChange(node.id)}
      onMouseLeave={() => onHoverChange(null)}
      onDoubleClick={node.hasChildren ? () => onToggle(node.id) : undefined}
      style={{
        left: node.x,
        top: node.y,
        width: node.width,
        height: node.height,
      }}
    >
      {node.side === 'left' && disclosure}
      <span className="mindmap-map-label">{node.label}</span>
      {node.side !== 'left' && disclosure}
    </div>
  );
};

interface BranchProps {
  node: MindNode;
  collapsed: ReadonlySet<string>;
  onToggle: (nodeId: string) => void;
  idBase: string;
}

const MindmapOutlineItem: React.FC<BranchProps> = ({
  node,
  collapsed,
  onToggle,
  idBase,
}) => {
  const hasChildren = node.children.length > 0;
  const isCollapsed = hasChildren && collapsed.has(node.id);
  const childrenId = `${idBase}-${node.id}-outline`;
  const disclosureLabel = `${isCollapsed ? '展开' : '收起'}分支：${labelPreview(
    node.label,
  )}`;

  return (
    <li className="mindmap-outline-item">
      <div className="mindmap-outline-row">
        {hasChildren ? (
          <button
            type="button"
            className="mindmap-outline-disclosure"
            aria-expanded={!isCollapsed}
            aria-controls={childrenId}
            aria-label={disclosureLabel}
            title={disclosureLabel}
            onClick={() => onToggle(node.id)}
          >
            <span aria-hidden="true">{isCollapsed ? '▸' : '▾'}</span>
          </button>
        ) : (
          <span className="mindmap-outline-spacer" aria-hidden="true" />
        )}
        <span
          className={`mindmap-outline-label depth-${Math.min(4, node.depth)}`}
        >
          {node.label}
        </span>
      </div>
      {hasChildren && (
        <ul
          className="mindmap-outline-list mindmap-outline-children"
          id={childrenId}
          hidden={isCollapsed}
        >
          {node.children.map((child) => (
            <MindmapOutlineItem
              key={child.id}
              node={child}
              collapsed={collapsed}
              onToggle={onToggle}
              idBase={idBase}
            />
          ))}
        </ul>
      )}
    </li>
  );
};

function computeHighlightedSet(
  layout: MindmapLayout | null,
  hoveredId: string | null,
): Set<string> {
  const result = new Set<string>();
  if (!layout || !hoveredId) return result;
  const parentById = new Map<string, string | null>();
  for (const node of layout.nodes) {
    parentById.set(node.id, node.parentId);
  }
  let cursor: string | null | undefined = hoveredId;
  let guard = 0;
  while (cursor && guard < 128) {
    result.add(cursor);
    cursor = parentById.get(cursor);
    guard += 1;
  }
  // Include direct children of hovered node for immediate visual clarity.
  for (const edge of layout.edges) {
    if (edge.parentId === hoveredId) result.add(edge.childId);
  }
  return result;
}

export const MindmapLite: React.FC<MindmapLiteProps> = ({
  value,
  streaming = false,
  plain = false,
}) => {
  const sourceText = typeof value === 'string' ? value : String(value ?? '');
  const parsed = useMemo(
    () =>
      plain ? parsePlainMindmap(sourceText) : parseMindmapSafe(sourceText),
    [sourceText, plain],
  );
  const [requestedView, setRequestedView] = useState<MindmapView>(
    DEFAULT_MINDMAP_VIEW,
  );
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  const [viewportWidth, setViewportWidth] = useState(0);
  const [scale, setScale] = useState(1);
  const [dragging, setDragging] = useState(false);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const modalScrollRef = useRef<HTMLDivElement | null>(null);
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    scrollLeft: number;
    scrollTop: number;
    targetEl: HTMLDivElement;
  } | null>(null);
  const userPannedRef = useRef(false);
  const userZoomedRef = useRef(false);
  const programmaticScrollRef = useRef(false);
  const generatedId = useId();
  const baseId = `mindmap-${generatedId.replace(/[^a-zA-Z0-9_-]/g, '') || 'view'}`;
  const limitNoteId = `${baseId}-limit-note`;
  const view = resolveMindmapView(requestedView, parsed.stats);
  const oversized = parsed.stats.truncated;
  const narrow = viewportWidth > 0 && viewportWidth < NARROW_VIEWPORT;

  const layout = useMemo(() => {
    if (plain || parsed.roots.length === 0) return null;
    return layoutMindmap(
      parsed.roots,
      collapsed,
      narrow ? NARROW_MINDMAP_LAYOUT : STANDARD_MINDMAP_LAYOUT,
    );
  }, [plain, parsed.roots, collapsed, narrow]);

  const branchNodeIds = useMemo(
    () => (plain ? [] : collectBranchNodeIds(parsed.roots)),
    [plain, parsed.roots],
  );
  const allBranchesCollapsed =
    branchNodeIds.length > 0 &&
    branchNodeIds.every((id) => collapsed.has(id));

  const highlightedNodes = useMemo(
    () => computeHighlightedSet(layout, hoveredId),
    [layout, hoveredId],
  );

  const centerRoot = useCallback(
    (targetElement?: HTMLDivElement | null, activeScale = scale) => {
      const element = targetElement || scrollRef.current;
      if (!element || !layout) return;
      const target = Math.max(
        0,
        Math.round(layout.centerX * activeScale - element.clientWidth / 2),
      );
      if (Math.abs(element.scrollLeft - target) < 2) return;
      programmaticScrollRef.current = true;
      element.scrollLeft = target;
    },
    [layout, scale],
  );

  const handleToggle = useCallback((nodeId: string) => {
    setCollapsed((previous) => toggleCollapsed(previous, nodeId));
  }, []);

  const handleToggleAllBranches = useCallback(() => {
    setCollapsed((previous) => {
      if (
        branchNodeIds.length > 0 &&
        branchNodeIds.every((id) => previous.has(id))
      ) {
        return new Set<string>();
      }
      return new Set<string>(branchNodeIds);
    });
  }, [branchNodeIds]);

  const handleDiagramScroll = useCallback(() => {
    if (programmaticScrollRef.current) {
      programmaticScrollRef.current = false;
      return;
    }
    userPannedRef.current = true;
  }, []);

  const handleCenterRoot = useCallback(() => {
    userPannedRef.current = false;
    centerRoot(fullscreen ? modalScrollRef.current : scrollRef.current, scale);
  }, [centerRoot, fullscreen, scale]);

  const handleFitView = useCallback(() => {
    const element = fullscreen ? modalScrollRef.current : scrollRef.current;
    if (!element || !layout || layout.width <= 0) return;
    const widthRatio = (element.clientWidth - 20) / layout.width;
    const heightRatio =
      element.clientHeight > 0
        ? (element.clientHeight - 20) / layout.height
        : 1;
    const nextScale = clampScale(Math.min(1, widthRatio, heightRatio));
    userZoomedRef.current = false;
    setScale(nextScale);
    userPannedRef.current = false;
    requestAnimationFrame(() => centerRoot(element, nextScale));
  }, [centerRoot, fullscreen, layout]);

  const handleZoomIn = useCallback(() => {
    userZoomedRef.current = true;
    setScale((prev) => clampScale(prev + SCALE_STEP));
  }, []);

  const handleZoomOut = useCallback(() => {
    userZoomedRef.current = true;
    setScale((prev) => clampScale(prev - SCALE_STEP));
  }, []);

  const handleResetZoom = useCallback(() => {
    userZoomedRef.current = true;
    setScale(1);
    userPannedRef.current = false;
    requestAnimationFrame(() =>
      centerRoot(fullscreen ? modalScrollRef.current : scrollRef.current, 1),
    );
  }, [centerRoot, fullscreen]);

  const handlePointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('button, .mindmap-map-label')) return;
      const el = event.currentTarget;
      dragStateRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        scrollLeft: el.scrollLeft,
        scrollTop: el.scrollTop,
        targetEl: el,
      };
      setDragging(true);
      try {
        el.setPointerCapture(event.pointerId);
      } catch {
        // Ignore if pointer capture is unavailable.
      }
    },
    [],
  );

  const handlePointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragStateRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      drag.targetEl.scrollLeft = drag.scrollLeft - dx;
      drag.targetEl.scrollTop = drag.scrollTop - dy;
      userPannedRef.current = true;
    },
    [],
  );

  const handlePointerUp = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragStateRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      dragStateRef.current = null;
      setDragging(false);
      try {
        drag.targetEl.releasePointerCapture(event.pointerId);
      } catch {
        // Ignore release errors.
      }
    },
    [],
  );

  const handleViewportWheel = useCallback(
    (event: React.WheelEvent<HTMLDivElement>) => {
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        userZoomedRef.current = true;
        const delta = event.deltaY < 0 ? SCALE_STEP : -SCALE_STEP;
        setScale((prev) => clampScale(prev + delta));
      }
    },
    [],
  );

  const previousViewRef = useRef<MindmapView>(view);

  useEffect(() => {
    if (!fullscreen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setFullscreen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [fullscreen]);

  useEffect(() => {
    if (!fullscreen || !layout) return;
    requestAnimationFrame(() => centerRoot(modalScrollRef.current, scale));
  }, [fullscreen, layout, centerRoot, scale]);

  useEffect(() => {
    if (plain) return;
    const element = scrollRef.current;
    if (!element) return;
    const updateWidth = () => {
      const next = Math.round(element.clientWidth || 0);
      setViewportWidth((previous) => (previous === next ? previous : next));
    };
    updateWidth();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', updateWidth);
      return () => window.removeEventListener('resize', updateWidth);
    }
    const observer = new ResizeObserver(updateWidth);
    observer.observe(element);
    return () => observer.disconnect();
  }, [plain, view]);

  useLayoutEffect(() => {
    if (plain || view !== 'diagram' || !layout || fullscreen) return;
    if (!userZoomedRef.current && viewportWidth > 0 && layout.width > 0) {
      const targetScale =
        layout.width > viewportWidth - 20
          ? clampScale((viewportWidth - 24) / layout.width)
          : 1;
      if (Math.abs(targetScale - scale) >= 0.02) {
        setScale(targetScale);
        return;
      }
    }
    if (userPannedRef.current) return;
    centerRoot();
  }, [plain, view, layout, fullscreen, viewportWidth, scale, centerRoot]);

  useEffect(() => {
    if (view === 'diagram' && previousViewRef.current !== 'diagram') {
      userPannedRef.current = false;
      centerRoot();
    }
    previousViewRef.current = view;
  }, [view, centerRoot]);

  if (plain) {
    if (parsed.roots.length === 0) {
      if (streaming || !hasPlainSourceText(sourceText)) {
        return (
          <div
            className="mindmap-plain mindmap-plain-pending"
            data-plain="true"
            aria-busy={streaming || undefined}
          />
        );
      }
      return (
        <div
          className="mindmap-plain mindmap-plain-fallback"
          data-plain="true"
        >
          <pre>{sourceText}</pre>
        </div>
      );
    }
    if (parsed.stats.truncated) {
      return (
        <div
          className="mindmap-plain mindmap-plain-fallback"
          data-plain="true"
          data-oversized="true"
        >
          <pre>{sourceText}</pre>
        </div>
      );
    }
    return (
      <div
        className="mindmap-plain"
        data-plain="true"
        aria-busy={streaming || undefined}
      >
        <ul className="mindmap-plain-list mindmap-plain-roots">
          {parsed.roots.map((root) => (
            <PlainBranch key={root.id} node={root} depth={0} />
          ))}
        </ul>
      </div>
    );
  }

  if (parsed.roots.length === 0) {
    return streaming ? (
      <div className="mindmap-lite mindmap-lite-skeleton" aria-label="思维导图准备中">
        <div className="mindmap-skeleton-line w-2/5" />
        <div className="mindmap-skeleton-line w-3/5" />
        <div className="mindmap-skeleton-line w-1/2" />
      </div>
    ) : (
      <div className="cortex-rich-fallback">
        <div className="cortex-rich-fallback-title">无法解析思维导图</div>
        <pre>{sourceText}</pre>
      </div>
    );
  }

  const scaledWidth = layout ? Math.round(layout.width * scale) : 0;
  const scaledHeight = layout ? Math.round(layout.height * scale) : 0;
  const scrollable =
    layout !== null && viewportWidth > 0 && scaledWidth > viewportWidth + 2;
  const stageStyle = layout
    ? ({
        width: `${scaledWidth}px`,
        height: `${scaledHeight}px`,
      } as React.CSSProperties)
    : undefined;
  const canvasStyle = layout
    ? ({
        width: `${layout.width}px`,
        height: `${layout.height}px`,
        transform: scale === 1 ? undefined : `scale(${scale})`,
        transformOrigin: 'top left',
        '--mindmap-font-size': `${layout.options.fontSize}px`,
        '--mindmap-line-height': `${layout.options.lineHeight}px`,
        '--mindmap-padding-x': `${layout.options.paddingX}px`,
        '--mindmap-padding-y': `${layout.options.paddingY}px`,
        '--mindmap-fold-size': `${layout.options.foldSize}px`,
        '--mindmap-fold-gap': `${layout.options.foldGap}px`,
      } as React.CSSProperties)
    : undefined;

  const renderDiagramCanvas = (idPrefix: string) =>
    layout ? (
      <div className="mindmap-diagram-stage" style={stageStyle}>
        <div className="mindmap-diagram-canvas" style={canvasStyle}>
          <svg
            className="mindmap-edge-layer"
            width={layout.width}
            height={layout.height}
            viewBox={`0 0 ${layout.width} ${layout.height}`}
            aria-hidden="true"
            focusable="false"
          >
            {layout.edges.map((edge) => {
              const edgeActive =
                hoveredId !== null &&
                highlightedNodes.has(edge.parentId) &&
                highlightedNodes.has(edge.childId);
              return (
                <path
                  key={edge.id}
                  className={`mindmap-edge${edgeActive ? ' is-highlighted' : ''}`}
                  data-depth={Math.min(4, edge.depth)}
                  data-side={edge.side}
                  data-branch={edge.branchIndex >= 0 ? edge.branchIndex % 6 : undefined}
                  d={edge.path}
                />
              );
            })}
          </svg>
          {layout.nodes.map((node) => (
            <DiagramNode
              key={node.id}
              node={node}
              onToggle={handleToggle}
              onHoverChange={setHoveredId}
              highlighted={highlightedNodes.has(node.id)}
              idBase={idPrefix}
            />
          ))}
        </div>
      </div>
    ) : null;

  const renderToolbar = (inModal: boolean) => (
    <div className="mindmap-lite-toolbar">
      <div className="mindmap-toolbar-left">
        {view === 'diagram' && (
          <>
            <div className="mindmap-zoom-group" role="group" aria-label="缩放控制">
              <button
                type="button"
                className="mindmap-tool-button"
                onClick={handleZoomOut}
                disabled={scale <= MIN_SCALE}
                title="缩小"
                aria-label="缩小思维导图"
              >
                −
              </button>
              <button
                type="button"
                className="mindmap-tool-button mindmap-zoom-readout"
                onClick={handleResetZoom}
                title="重置为 100%"
                aria-label={`当前缩放 ${Math.round(scale * 100)}%，点击重置`}
              >
                {Math.round(scale * 100)}%
              </button>
              <button
                type="button"
                className="mindmap-tool-button"
                onClick={handleZoomIn}
                disabled={scale >= MAX_SCALE}
                title="放大"
                aria-label="放大思维导图"
              >
                +
              </button>
            </div>
            <button
              type="button"
              className="mindmap-tool-button"
              onClick={handleFitView}
              title="缩放以适应当前视图"
              aria-label="适应视图"
            >
              适应
            </button>
            {(scrollable || inModal) && (
              <button
                type="button"
                className="mindmap-center-button"
                title="回到中心节点"
                aria-label="回到中心节点"
                onClick={handleCenterRoot}
              >
                居中
              </button>
            )}
          </>
        )}
        {branchNodeIds.length > 0 && (
          <button
            type="button"
            className="mindmap-tool-button"
            onClick={handleToggleAllBranches}
            title={allBranchesCollapsed ? '展开所有分支' : '收起二级分支'}
            aria-label={allBranchesCollapsed ? '展开所有分支' : '收起分支'}
          >
            {allBranchesCollapsed ? '全部展开' : '收起分支'}
          </button>
        )}
      </div>
      <div className="mindmap-toolbar-right">
        {!inModal && (
          <div
            className="mindmap-view-switch"
            role="group"
            aria-label="思维导图视图"
            aria-describedby={oversized ? limitNoteId : undefined}
          >
            <button
              type="button"
              className="mindmap-view-button"
              aria-pressed={view === 'diagram'}
              disabled={oversized}
              title={oversized ? '内容超过可读上限，不能使用导图视图' : undefined}
              onClick={() => setRequestedView('diagram')}
            >
              导图
            </button>
            <button
              type="button"
              className="mindmap-view-button"
              aria-pressed={view === 'outline'}
              onClick={() => setRequestedView('outline')}
            >
              大纲
            </button>
          </div>
        )}
        {view === 'diagram' && (
          <button
            type="button"
            className="mindmap-tool-button"
            onClick={() => setFullscreen((value) => !value)}
            title={inModal ? '退出全屏 (Esc)' : '全屏查看'}
            aria-label={inModal ? '退出全屏' : '全屏查看思维导图'}
          >
            {inModal ? '关闭' : '全屏'}
          </button>
        )}
      </div>
    </div>
  );

  return (
    <div
      className="mindmap-lite mindmap-lite-map"
      data-max-depth={parsed.stats.maxDepth}
      data-view={view}
      data-truncated={oversized ? 'true' : undefined}
      data-narrow={narrow ? 'true' : undefined}
      aria-busy={streaming || undefined}
    >
      {renderToolbar(false)}
      {oversized && (
        <div className="mindmap-lite-note" id={limitNoteId}>
          {`内容超过可读上限（${
            describeLimitReasons(parsed.stats.limitReasons) || '结构过大'
          }），当前按大纲摘要显示：已显示 ${parsed.stats.renderedNodes} / ${
            parsed.stats.totalNodes
          } 个节点，省略 ${parsed.stats.omittedNodes} 个。`}
        </div>
      )}
      {view === 'outline' ? (
        <ul className="mindmap-outline-list mindmap-outline-roots">
          {parsed.roots.map((root) => (
            <MindmapOutlineItem
              key={root.id}
              node={root}
              collapsed={collapsed}
              onToggle={handleToggle}
              idBase={baseId}
            />
          ))}
        </ul>
      ) : layout ? (
        <div
          className="mindmap-diagram-viewport"
          ref={scrollRef}
          onScroll={handleDiagramScroll}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onWheel={handleViewportWheel}
          role="group"
          aria-label="思维导图画布"
          tabIndex={scrollable ? 0 : undefined}
          data-scrollable={scrollable ? 'true' : undefined}
          data-dragging={dragging ? 'true' : undefined}
        >
          {renderDiagramCanvas(baseId)}
        </div>
      ) : null}
      {streaming && <div className="cortex-rich-streaming">正在补充…</div>}

      {fullscreen && view === 'diagram' && layout && (
        <div
          className="mindmap-fullscreen-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="思维导图全屏预览"
          onClick={(event) => {
            if (event.target === event.currentTarget) setFullscreen(false);
          }}
        >
          <div className="mindmap-fullscreen-dialog">
            {renderToolbar(true)}
            <div
              className="mindmap-diagram-viewport mindmap-fullscreen-viewport"
              data-dragging={dragging ? 'true' : undefined}
              ref={modalScrollRef}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
              onWheel={handleViewportWheel}
            >
              {renderDiagramCanvas(`${baseId}-fs`)}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default MindmapLite;
