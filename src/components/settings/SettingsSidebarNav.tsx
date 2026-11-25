import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

export interface SettingsNavItem {
  id: string;
  icon: string;
  label: string;
  badge?: string;
}

interface SettingsSidebarNavProps {
  navGroups: SettingsNavItem[][];
  activeTab: string;
  onSelectTab: (tabId: string) => void;
}

interface PillMetrics {
  top: number;
  height: number;
}

export const SettingsSidebarNav: React.FC<SettingsSidebarNavProps> = React.memo(
  ({ navGroups, activeTab, onSelectTab }) => {
    const scrollContainerRef = useRef<HTMLDivElement>(null);
    const navListRef = useRef<HTMLDivElement>(null);
    const buttonRefs = useRef<Record<string, HTMLButtonElement | null>>({});
    const activeTabRef = useRef(activeTab);
    activeTabRef.current = activeTab;

    const [pillMetrics, setPillMetrics] = useState<PillMetrics | null>(null);
    const [pillAnimated, setPillAnimated] = useState(false);
    const hasInitialMeasureRef = useRef(false);

    const flatItems = useMemo(() => navGroups.flat(), [navGroups]);

    const measureButton = useCallback((id: string): PillMetrics | null => {
      const btn = buttonRefs.current[id];
      const listEl = navListRef.current;
      if (!btn || !listEl) return null;

      // Walk offsetTop up to navListRef so modal entry scale() transforms never skew coordinates.
      let top = 0;
      let node: HTMLElement | null = btn;
      while (node && node !== listEl) {
        top += node.offsetTop;
        node = node.offsetParent as HTMLElement | null;
      }
      if (node !== listEl) {
        const listRect = listEl.getBoundingClientRect();
        const btnRect = btn.getBoundingClientRect();
        const scaleY = listEl.offsetHeight > 0 ? listRect.height / listEl.offsetHeight : 1;
        top = (btnRect.top - listRect.top) / (scaleY || 1);
      }

      return {
        top: Math.round(top),
        height: Math.round(btn.offsetHeight || 36),
      };
    }, []);

    // Synchronously align the active pill with activeTab before paint.
    // The pill moves purely via CSS transform transition on the compositor thread,
    // so heavy tab-panel mounts never stall or desync the indicator.
    useLayoutEffect(() => {
      const metrics = measureButton(activeTab);
      if (!metrics) return;

      setPillMetrics((prev) =>
        prev && prev.top === metrics.top && prev.height === metrics.height ? prev : metrics
      );

      // Keep active item visible when navigating on short viewports
      const btn = buttonRefs.current[activeTab];
      const container = scrollContainerRef.current;
      if (btn && container && container.scrollHeight > container.clientHeight + 2) {
        const itemTop = metrics.top;
        const itemBottom = itemTop + metrics.height;
        const viewTop = container.scrollTop;
        const viewBottom = viewTop + container.clientHeight;
        if (itemTop < viewTop + 8) {
          container.scrollTo({ top: Math.max(0, itemTop - 8), behavior: 'smooth' });
        } else if (itemBottom > viewBottom - 8) {
          container.scrollTo({
            top: itemBottom - container.clientHeight + 8,
            behavior: 'smooth',
          });
        }
      }

      if (!hasInitialMeasureRef.current) {
        hasInitialMeasureRef.current = true;
        const rafId = requestAnimationFrame(() => {
          setPillAnimated(true);
        });
        return () => cancelAnimationFrame(rafId);
      }
    }, [activeTab, navGroups, measureButton]);

    // Observe container size changes ONCE (never re-created on tab switches,
    // so tab-switch transitions are never interrupted by ResizeObserver's initial callback).
    useEffect(() => {
      const listEl = navListRef.current;
      if (!listEl || typeof ResizeObserver === 'undefined') return;
      let prevWidth = listEl.clientWidth;
      let prevHeight = listEl.clientHeight;
      const observer = new ResizeObserver(() => {
        if (listEl.clientWidth === prevWidth && listEl.clientHeight === prevHeight) return;
        prevWidth = listEl.clientWidth;
        prevHeight = listEl.clientHeight;
        const metrics = measureButton(activeTabRef.current);
        if (!metrics) return;
        setPillMetrics((prev) =>
          prev && prev.top === metrics.top && prev.height === metrics.height ? prev : metrics
        );
      });
      observer.observe(listEl);
      return () => observer.disconnect();
    }, [measureButton]);

    const handleKeyDown = useCallback(
      (event: React.KeyboardEvent<HTMLDivElement>) => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        const currentIndex = flatItems.findIndex((item) => item.id === activeTab);
        if (currentIndex === -1) return;
        event.preventDefault();
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        const nextIndex = (currentIndex + delta + flatItems.length) % flatItems.length;
        const nextItem = flatItems[nextIndex];
        onSelectTab(nextItem.id);
        buttonRefs.current[nextItem.id]?.focus();
      },
      [activeTab, flatItems, onSelectTab]
    );

    return (
      <aside className="settings-sidebar w-[210px] h-full border-r border-slate-200/70 flex flex-col bg-slate-50/70 p-3.5 select-none shrink-0">
        <div
          ref={scrollContainerRef}
          onKeyDown={handleKeyDown}
          className="settings-nav-scroll flex-1 min-h-0 overflow-y-auto no-scrollbar pt-0.5 px-0.5 overscroll-contain"
        >
          <div ref={navListRef} className="relative">
            {/* Compositor-thread sliding active pill (single source of truth with activeTab) */}
            {pillMetrics && (
              <div
                aria-hidden="true"
                style={{
                  transform: `translate3d(0, ${pillMetrics.top}px, 0)`,
                  height: `${pillMetrics.height}px`,
                }}
                className={`settings-active-pill pointer-events-none absolute inset-x-0 top-0 z-[1] rounded-xl bg-white border border-slate-200/70 shadow-[0_2px_8px_rgba(15,23,42,0.06),0_1px_2px_rgba(15,23,42,0.04)] ${
                  pillAnimated ? 'settings-active-pill-animated' : ''
                }`}
              />
            )}

            {navGroups.map((group, groupIndex) => (
              <div
                key={groupIndex}
                className={
                  groupIndex > 0
                    ? 'mt-3 pt-3 border-t border-slate-200/60 space-y-0.5'
                    : 'space-y-0.5'
                }
              >
                {group.map((item) => {
                  const isActive = activeTab === item.id;
                  return (
                    <button
                      key={item.id}
                      ref={(el) => {
                        buttonRefs.current[item.id] = el;
                      }}
                      type="button"
                      aria-label={item.label}
                      aria-current={isActive ? 'page' : undefined}
                      onClick={() => onSelectTab(item.id)}
                      className={`settings-nav-item relative z-10 w-full h-9 flex items-center justify-between gap-2 px-3 rounded-xl text-xs cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-blue-500/35 ${
                        isActive
                          ? `font-semibold text-blue-600 ${!pillMetrics ? 'bg-white shadow-xs' : ''}`
                          : 'font-medium text-slate-600 hover:text-slate-900 hover:bg-white/65'
                      }`}
                    >
                      <span className="flex items-center gap-2.5 min-w-0">
                        <span
                          className={`material-symbols-outlined text-[18px] shrink-0 settings-nav-icon ${
                            isActive ? 'settings-nav-icon-active text-blue-600' : ''
                          }`}
                        >
                          {item.icon}
                        </span>
                        <span className="truncate">{item.label}</span>
                      </span>
                      {item.badge && (
                        <span
                          className={`text-[10px] font-mono px-1.5 py-0.5 rounded-md shrink-0 transition-colors duration-150 ${
                            isActive
                              ? 'bg-blue-50 text-blue-600'
                              : 'bg-slate-100/90 text-slate-500'
                          }`}
                        >
                          {item.badge}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
        </div>

        <div className="pt-3 border-t border-slate-200/60 flex items-center justify-between text-[11px] text-slate-400">
          <span className="font-medium text-slate-500">Cortex</span>
          <span className="font-mono text-[10px]">ESC</span>
        </div>
      </aside>
    );
  }
);

SettingsSidebarNav.displayName = 'SettingsSidebarNav';
