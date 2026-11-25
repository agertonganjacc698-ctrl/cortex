import React, { useEffect, useId, useRef, useState } from 'react';

let mermaidLoader: Promise<any> | null = null;
let mermaidInitialized = false;

const MIN_ZOOM = 0.6;
const MAX_ZOOM = 2.0;
const ZOOM_STEP = 0.2;

function clampZoom(value: number): number {
  return Math.round(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value)) * 100) / 100;
}

const MermaidDiagramInner: React.FC<{ value: string; streaming?: boolean }> = ({
  value,
  streaming = false,
}) => {
  const [svgMarkup, setSvgMarkup] = useState('');
  const [svgSize, setSvgSize] = useState<{ width: number; height: number } | null>(null);
  const [error, setError] = useState('');
  const [zoom, setZoom] = useState(1);
  const [showSource, setShowSource] = useState(false);
  const [showMenu, setShowMenu] = useState(false);
  const [copied, setCopied] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const renderSeqRef = useRef(0);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const reactId = useId();
  const diagramId = `cortex-mermaid-${reactId.replace(/[^a-zA-Z0-9]/g, '')}`;

  useEffect(() => () => window.clearTimeout(copyTimerRef.current), []);

  useEffect(() => {
    if (!showMenu) return;
    const onPointerDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setShowMenu(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setShowMenu(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [showMenu]);

  useEffect(() => {
    if (!fullscreen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setFullscreen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [fullscreen]);

  useEffect(() => {
    let cancelled = false;
    setError('');
    if (!value.trim()) {
      if (!streaming) {
        setSvgMarkup('');
        setSvgSize(null);
        setError('图表内容为空');
      }
      return;
    }

    const timer = setTimeout(() => {
      void (async () => {
        const renderId = `${diagramId}-${++renderSeqRef.current}`;
        try {
          mermaidLoader ||= import('mermaid');
          const mermaid = (await mermaidLoader).default;
          if (!mermaidInitialized) {
            mermaid.initialize({
              startOnLoad: false,
              securityLevel: 'strict',
              theme: 'base',
              fontFamily:
                '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", ui-sans-serif, system-ui, sans-serif',
              themeVariables: {
                primaryColor: '#E8F3FF',
                primaryBorderColor: '#D4E6FF',
                primaryTextColor: '#1D4ED8',
                lineColor: '#94A3B8',
                secondaryColor: '#F4F9FF',
                secondaryBorderColor: '#BFDBFE',
                tertiaryColor: '#FFFFFF',
                edgeLabelBackground: '#EFF6FF',
                clusterBkg: '#F8FAFC',
                clusterBorder: '#E2E8F0',
                fontSize: '13px',
              },
              flowchart: {
                curve: 'basis',
                padding: 20,
                nodeSpacing: 36,
                rankSpacing: 44,
                wrappingWidth: 280,
                htmlLabels: true,
              },
              mindmap: { padding: 14 },
            });
            mermaidInitialized = true;
          }
          const { svg } = await mermaid.render(renderId, value);
          if (cancelled) return;
          if (!svg || svg.length < 40) throw new Error('渲染结果为空');
          const holder = document.createElement('div');
          holder.innerHTML = svg;
          const svgEl = holder.querySelector('svg');
          // Soften diamond decision nodes into clean dashed sky-blue rounded
          // rectangles so architecture flowcharts look crisp and modern.
          if (svgEl) {
            svgEl.querySelectorAll('g.node polygon').forEach((poly) => {
              const pts = (poly.getAttribute('points') || '')
                .trim()
                .split(/\s+/)
                .map((pair) => pair.split(',').map(Number))
                .filter((xy) => xy.length === 2 && Number.isFinite(xy[0]) && Number.isFinite(xy[1]));
              if (pts.length < 4) return;
              const xs = pts.map((p) => p[0]);
              const ys = pts.map((p) => p[1]);
              const minX = Math.min(...xs);
              const maxX = Math.max(...xs);
              const minY = Math.min(...ys);
              const maxY = Math.max(...ys);
              const w = Math.max(120, Math.round((maxX - minX) * 0.88));
              const h = Math.max(46, Math.round((maxY - minY) * 0.48));
              const cx = (minX + maxX) / 2;
              const cy = (minY + maxY) / 2;
              const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
              rect.setAttribute('x', String(Math.round(cx - w / 2)));
              rect.setAttribute('y', String(Math.round(cy - h / 2)));
              rect.setAttribute('width', String(w));
              rect.setAttribute('height', String(h));
              rect.setAttribute('rx', '12');
              rect.setAttribute('ry', '12');
              rect.setAttribute('class', 'cortex-decision-box');
              poly.replaceWith(rect);
            });
            // Tag semantic yes/no edge labels so CSS can render crisp emerald/amber pills.
            svgEl.querySelectorAll('g.edgeLabel').forEach((edgeEl) => {
              const label = (edgeEl.textContent || '').trim().toLowerCase();
              if (/^(是|通过|成功|允许|yes|ok|pass|true)$/.test(label)) {
                edgeEl.setAttribute('data-edge-tone', 'positive');
              } else if (/^(否|未通过|失败|拒绝|禁止|no|fail|false)$/.test(label)) {
                edgeEl.setAttribute('data-edge-tone', 'negative');
              }
            });
          }
          const viewBox = svgEl?.viewBox?.baseVal;
          let width = 0;
          let height = 0;
          if (svgEl && viewBox && viewBox.width > 0 && viewBox.height > 0) {
            width = Math.round(viewBox.width);
            height = Math.round(viewBox.height);
            svgEl.setAttribute('width', String(width));
            svgEl.setAttribute('height', String(height));
            svgEl.style.height = 'auto';
          }
          setSvgMarkup(holder.innerHTML);
          setSvgSize(width > 0 && height > 0 ? { width, height } : null);
          setError('');
        } catch (err: any) {
          // Clean up any stray Mermaid v12 error nodes left on document.body.
          if (typeof document !== 'undefined') {
            document.getElementById(`d${renderId}`)?.remove();
            document.getElementById(renderId)?.remove();
          }
          // While streaming, keep the previous valid SVG instead of flashing an error.
          if (!cancelled && !streaming) {
            setError(err?.message || '图表渲染失败');
          }
        }
      })();
    }, streaming ? 180 : 120);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [value, diagramId, streaming]);

  const handleCopy = async () => {
    window.clearTimeout(copyTimerRef.current);
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failures in restricted environments.
    }
  };

  const ready = Boolean(svgMarkup);
  const peakStreamHeightRef = useRef(0);
  if (streaming && svgSize?.height) {
    peakStreamHeightRef.current = Math.max(peakStreamHeightRef.current, svgSize.height + 16);
  } else if (!streaming) {
    peakStreamHeightRef.current = 0;
  }

  const renderSvgViewport = (inModal: boolean) => {
    if (!ready) return null;
    const allowScroll = inModal || zoom > 1;
    const scaledStyle: React.CSSProperties =
      zoom === 1
        ? {}
        : svgSize
          ? {
              width: `${Math.round(svgSize.width * zoom)}px`,
              height: `${Math.round(svgSize.height * zoom)}px`,
            }
          : {};
    const innerStyle: React.CSSProperties =
      zoom === 1
        ? {}
        : {
            transform: `scale(${zoom})`,
            transformOrigin: 'top left',
          };

    return (
      <div
        className={`w-full rounded-lg ${
          inModal
            ? 'flex-1 overflow-auto bg-slate-50/50 p-4'
            : allowScroll
              ? 'max-h-[80vh] overflow-auto py-1'
              : 'overflow-hidden py-1'
        }`}
        style={{
          ...(allowScroll ? { overscrollBehavior: 'contain' } : {}),
          ...(!inModal && streaming && peakStreamHeightRef.current > 0
            ? { minHeight: `${peakStreamHeightRef.current}px` }
            : {}),
        }}
      >
        <div
          className="mx-auto flex justify-center"
          style={scaledStyle}
        >
          <div
            style={innerStyle}
            className={`inline-block [&>svg]:block ${
              allowScroll ? '[&>svg]:max-w-none' : 'max-w-full [&>svg]:max-w-full'
            }`}
            dangerouslySetInnerHTML={{ __html: svgMarkup }}
          />
        </div>
      </div>
    );
  };

  const renderToolbar = (inModal: boolean) => (
    <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
      <div className="inline-flex items-center gap-1">
        {ready && !showSource && (
          <div
            className="inline-flex items-center rounded-lg border border-slate-200 bg-slate-50 p-0.5"
            role="group"
            aria-label="图表缩放"
          >
            <button
              type="button"
              onClick={() => setZoom((z) => clampZoom(z - ZOOM_STEP))}
              disabled={zoom <= MIN_ZOOM}
              aria-label="缩小图表"
              className="rounded px-1.5 py-0.5 font-semibold text-slate-500 hover:bg-blue-50 hover:text-blue-600 disabled:text-slate-300 cursor-pointer disabled:cursor-not-allowed"
            >
              −
            </button>
            <button
              type="button"
              onClick={() => setZoom(1)}
              aria-label="重置缩放"
              className="min-w-[38px] rounded px-1 py-0.5 text-center font-mono text-[10.5px] text-slate-600 hover:bg-blue-50 hover:text-blue-600 cursor-pointer"
            >
              {Math.round(zoom * 100)}%
            </button>
            <button
              type="button"
              onClick={() => setZoom((z) => clampZoom(z + ZOOM_STEP))}
              disabled={zoom >= MAX_ZOOM}
              aria-label="放大图表"
              className="rounded px-1.5 py-0.5 font-semibold text-slate-500 hover:bg-blue-50 hover:text-blue-600 disabled:text-slate-300 cursor-pointer disabled:cursor-not-allowed"
            >
              +
            </button>
          </div>
        )}
        {streaming && ready && (
          <span className="inline-flex items-center gap-1 text-[10px] text-blue-500/80 ml-1">
            <span className="h-2 w-2 rounded-full border border-blue-300 border-t-blue-500 animate-spin" />
            更新中
          </span>
        )}
      </div>

      <div className="inline-flex items-center gap-1">
        {!inModal && ready && (
          <button
            type="button"
            onClick={() => setShowSource((v) => !v)}
            className="rounded-md px-2 py-1 text-[11px] font-medium text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-700 cursor-pointer"
          >
            {showSource ? '图表' : '源码'}
          </button>
        )}
        <button
          type="button"
          onClick={handleCopy}
          className={`rounded-md px-2 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
            copied
              ? 'bg-emerald-50 text-emerald-600'
              : 'text-slate-500 hover:bg-slate-100 hover:text-slate-700'
          }`}
        >
          {copied ? '已复制' : '复制'}
        </button>
        {ready && !showSource && (
          <button
            type="button"
            onClick={() => setFullscreen((v) => !v)}
            className="rounded-md px-2 py-1 text-[11px] font-medium text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-700 cursor-pointer"
          >
            {inModal ? '关闭' : '全屏'}
          </button>
        )}
      </div>
    </div>
  );

  return (
    <div className="cortex-mermaid-card group relative my-4 rounded-2xl border border-slate-200/80 bg-white/95 p-5 shadow-[0_2px_12px_rgba(15,23,42,0.03)] backdrop-blur-sm">
      {/* Minimal frosted floating top-right controls */}
      {(ready || error) && (
        <div
          ref={menuRef}
          className="absolute right-3 top-3 z-20 flex items-center gap-1 rounded-xl border border-slate-200/70 bg-white/85 p-0.5 shadow-2xs backdrop-blur-md opacity-55 transition-opacity duration-150 group-hover:opacity-100 focus-within:opacity-100"
        >
          <button
            type="button"
            onClick={() => setShowMenu((v) => !v)}
            aria-label="图表选项"
            aria-expanded={showMenu}
            className="flex h-6 w-6 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-800 cursor-pointer transition-colors"
          >
            <span className="material-symbols-outlined text-[15px]">more_horiz</span>
          </button>
          {ready && !showSource && (
            <button
              type="button"
              onClick={() => setFullscreen(true)}
              aria-label="全屏查看图表"
              title="全屏查看"
              className="flex h-6 w-6 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-800 cursor-pointer transition-colors"
            >
              <span className="material-symbols-outlined text-[14px]">open_in_full</span>
            </button>
          )}
          {showMenu && (
            <div className="ios-spring-pop-tr absolute right-0 top-8 z-30 w-36 rounded-xl border border-slate-200/90 bg-white/95 p-1 shadow-xl backdrop-blur-md text-[11px]">
              {ready && !showSource && (
                <div className="flex items-center justify-between px-2 py-1 border-b border-slate-100 mb-0.5">
                  <button
                    type="button"
                    onClick={() => setZoom((z) => clampZoom(z - ZOOM_STEP))}
                    disabled={zoom <= MIN_ZOOM}
                    className="rounded px-1.5 py-0.5 text-slate-600 hover:bg-slate-100 disabled:opacity-30 cursor-pointer"
                  >
                    −
                  </button>
                  <button
                    type="button"
                    onClick={() => setZoom(1)}
                    className="font-mono text-[10.5px] text-slate-600 hover:text-blue-600 cursor-pointer"
                  >
                    {Math.round(zoom * 100)}%
                  </button>
                  <button
                    type="button"
                    onClick={() => setZoom((z) => clampZoom(z + ZOOM_STEP))}
                    disabled={zoom >= MAX_ZOOM}
                    className="rounded px-1.5 py-0.5 text-slate-600 hover:bg-slate-100 disabled:opacity-30 cursor-pointer"
                  >
                    +
                  </button>
                </div>
              )}
              {ready && (
                <button
                  type="button"
                  onClick={() => {
                    setShowSource((v) => !v);
                    setShowMenu(false);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-slate-700 hover:bg-slate-100 cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[14px] text-slate-400">code</span>
                  {showSource ? '查看图表' : '查看源码'}
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  void handleCopy();
                  setShowMenu(false);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                <span className="material-symbols-outlined text-[14px] text-slate-400">
                  {copied ? 'check' : 'content_copy'}
                </span>
                {copied ? '已复制' : '复制源码'}
              </button>
            </div>
          )}
        </div>
      )}
      {!ready && !error && (
        <div className="flex h-16 items-center justify-center gap-2 text-[11px] text-slate-400">
          <span className="h-3 w-3 rounded-full border-2 border-slate-200 border-t-blue-500 animate-spin" />
          正在生成图表…
        </div>
      )}
      {ready && !showSource && renderSvgViewport(false)}
      {ready && showSource && (
        <pre className="max-h-64 overflow-auto rounded-lg border border-slate-200 bg-slate-50 p-2.5 font-mono text-[11px] leading-relaxed text-slate-600 whitespace-pre-wrap select-text">
          {value}
        </pre>
      )}
      {error && (
        <div className="space-y-2">
          <p className="text-[11px] text-rose-500">图表渲染失败：{error}</p>
          <pre className="max-h-40 overflow-auto rounded-lg bg-slate-900 p-2.5 font-mono text-[10.5px] text-slate-100 whitespace-pre-wrap select-text">
            {value}
          </pre>
        </div>
      )}

      {fullscreen && ready && (
        <div
          className="fixed inset-0 z-[90] flex items-center justify-center bg-slate-900/40 p-6 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-label="图表全屏预览"
          onClick={(event) => {
            if (event.target === event.currentTarget) setFullscreen(false);
          }}
        >
          <div className="flex h-[min(840px,88vh)] w-[min(1240px,94vw)] flex-col rounded-2xl border border-slate-200 bg-white p-4 shadow-2xl">
            {renderToolbar(true)}
            {renderSvgViewport(true)}
          </div>
        </div>
      )}
    </div>
  );
};

export const MermaidDiagram = React.memo(MermaidDiagramInner);

export default MermaidDiagram;
