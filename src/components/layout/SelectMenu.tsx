import React, {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

export type SelectMenuValue = string | number;

export interface SelectMenuOption<T extends SelectMenuValue = string> {
  value: T;
  label: React.ReactNode;
  disabled?: boolean;
}

export interface SelectMenuProps<T extends SelectMenuValue> {
  value: T;
  options: readonly SelectMenuOption<T>[];
  onChange: (value: T) => void;
  ariaLabel: string;
  disabled?: boolean;
  className?: string;
  title?: string;
  placeholder?: string;
  variant?: 'default' | 'ghost';
  /**
   * Optional element whose full border box anchors the menu's width and
   * vertical placement (for example a row containing the trigger and sibling
   * controls). Focus and keyboard ownership stay on the trigger.
   */
  anchorRef?: React.RefObject<HTMLElement | null>;
}

const MENU_MAX_HEIGHT = 288;
const MENU_MIN_WIDTH = 200;
const MENU_GAP = 4;
const VIEWPORT_MARGIN = 8;

const cx = (...values: ClassValue[]) => twMerge(clsx(values));

interface MenuPosition {
  left: number;
  width: number;
  maxHeight: number;
  top?: number;
  bottom?: number;
}

/**
 * A small select-only combobox. It renders a button trigger plus a body-level
 * listbox so menus are never clipped by chat scroll areas, drawers or modals.
 * The listbox is repositioned on viewport and ancestor scroll, flips above the
 * trigger near the bottom edge, and keeps keyboard/focus ownership on the
 * trigger. Escape is stopped only while the menu is open so parent modals keep
 * their own Escape handling when it is closed.
 */
export function SelectMenu<T extends SelectMenuValue>({
  value,
  options,
  onChange,
  ariaLabel,
  disabled = false,
  className,
  title,
  placeholder,
  variant = 'default',
  anchorRef,
}: SelectMenuProps<T>) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [position, setPosition] = useState<MenuPosition | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const placementRef = useRef<'above' | 'below'>('below');
  const baseId = useId();
  const listboxId = `${baseId}-listbox`;
  const optionId = (index: number) => `${baseId}-option-${index}`;

  const selectedIndex = options.findIndex((option) => option.value === value);
  const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : undefined;
  const firstEnabledIndex = options.findIndex((option) => !option.disabled);
  const isDisabled = disabled || firstEnabledIndex < 0;
  const lastEnabledIndex = options.reduce(
    (last, option, index) => (option.disabled ? last : index),
    -1
  );

  const updatePosition = useCallback(() => {
    const anchor = anchorRef?.current;
    const reference = anchor ?? triggerRef.current;
    if (!reference) return;
    const rect = reference.getBoundingClientRect();
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const width = Math.min(
      anchor ? rect.width : Math.max(rect.width, MENU_MIN_WIDTH),
      viewportWidth - VIEWPORT_MARGIN * 2
    );
    const left = Math.max(
      VIEWPORT_MARGIN,
      Math.min(rect.left, viewportWidth - width - VIEWPORT_MARGIN)
    );
    const spaceBelow =
      viewportHeight - rect.bottom - MENU_GAP - VIEWPORT_MARGIN;
    const spaceAbove = rect.top - MENU_GAP - VIEWPORT_MARGIN;
    const flipAbove = spaceBelow < 160 && spaceAbove > spaceBelow;
    const available = Math.max(0, flipAbove ? spaceAbove : spaceBelow);
    const maxHeight = Math.min(MENU_MAX_HEIGHT, available);
    placementRef.current = flipAbove ? 'above' : 'below';
    setPosition({
      left,
      width,
      maxHeight,
      ...(flipAbove
        ? { bottom: viewportHeight - rect.top + MENU_GAP }
        : { top: rect.bottom + MENU_GAP }),
    });
  }, [anchorRef]);

  useEffect(() => {
    if (!open) return;
    const handleViewportChange = (event: Event) => {
      // Scrolling the list itself must not re-anchor or fight its own scroll.
      if (
        event.type === 'scroll' &&
        menuRef.current &&
        event.target instanceof Node &&
        menuRef.current.contains(event.target)
      ) {
        return;
      }
      updatePosition();
    };
    window.addEventListener('resize', handleViewportChange);
    window.addEventListener('scroll', handleViewportChange, true);
    return () => {
      window.removeEventListener('resize', handleViewportChange);
      window.removeEventListener('scroll', handleViewportChange, true);
    };
  }, [open, updatePosition]);

  // Opening-only slide from the anchor edge (direction reverses when the menu
  // flips above). Closing unmounts the listbox immediately, so dismissal stays
  // instant and cannot leave an exit animation to interrupt; scroll/resize
  // repositioning does not restart the animation.
  useLayoutEffect(() => {
    if (!open) return;
    const menu = menuRef.current;
    if (!menu || typeof menu.animate !== 'function') return;
    if (
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      return;
    }
    const offset = placementRef.current === 'above' ? 6 : -6;
    const animation = menu.animate(
      [
        { opacity: 0, transform: `translateY(${offset}px)` },
        { opacity: 1, transform: 'translateY(0)' },
      ],
      { duration: 120, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' }
    );
    return () => animation.cancel();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (
        triggerRef.current?.contains(target) ||
        menuRef.current?.contains(target)
      ) {
        return;
      }
      setOpen(false);
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    return () =>
      document.removeEventListener('pointerdown', handlePointerDown, true);
  }, [open]);

  // Keep Escape with the open menu even if focus leaves the trigger (for
  // example after clicking list padding or its scrollbar). Without the capture
  // guard, the parent board modal's window handler would close the drawer.
  useEffect(() => {
    if (!open) return;
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener('keydown', handleEscape, true);
    return () => document.removeEventListener('keydown', handleEscape, true);
  }, [open]);

  useEffect(() => {
    if (isDisabled) setOpen(false);
  }, [isDisabled]);

  useEffect(() => {
    if (!open || activeIndex < 0) return;
    const menu = menuRef.current;
    if (!menu) return;
    const node = menu.querySelector<HTMLElement>(
      `[data-select-index="${activeIndex}"]`
    );
    if (!node) return;
    const menuRect = menu.getBoundingClientRect();
    const nodeRect = node.getBoundingClientRect();
    if (nodeRect.top < menuRect.top) {
      menu.scrollTop -= menuRect.top - nodeRect.top;
    } else if (nodeRect.bottom > menuRect.bottom) {
      menu.scrollTop += nodeRect.bottom - menuRect.bottom;
    }
  }, [open, activeIndex]);

  const openMenu = () => {
    if (isDisabled) return;
    triggerRef.current?.focus({ preventScroll: true });
    // Position before opening so the anchored list exists on the first paint.
    updatePosition();
    const initial =
      selectedIndex >= 0 && !options[selectedIndex]?.disabled
        ? selectedIndex
        : firstEnabledIndex;
    setActiveIndex(initial);
    setOpen(true);
  };

  const choose = (option: SelectMenuOption<T>) => {
    if (option.disabled) return;
    if (option.value !== value) onChange(option.value);
    setOpen(false);
    triggerRef.current?.focus();
  };

  const moveActive = (step: 1 | -1) => {
    if (options.length === 0) return;
    let next = activeIndex;
    for (let index = 0; index < options.length; index += 1) {
      next += step;
      if (next < 0) next = options.length - 1;
      if (next >= options.length) next = 0;
      if (!options[next]?.disabled) {
        setActiveIndex(next);
        return;
      }
    }
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (isDisabled) return;
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        if (!open) openMenu();
        else moveActive(1);
        return;
      case 'ArrowUp':
        event.preventDefault();
        if (!open) openMenu();
        else moveActive(-1);
        return;
      case 'Home':
        if (!open) return;
        event.preventDefault();
        setActiveIndex(firstEnabledIndex);
        return;
      case 'End':
        if (!open) return;
        event.preventDefault();
        setActiveIndex(lastEnabledIndex);
        return;
      case 'Enter':
      case ' ':
        event.preventDefault();
        if (!open) {
          openMenu();
          return;
        }
        if (activeIndex >= 0) {
          const option = options[activeIndex];
          if (option) choose(option);
        }
        return;
      case 'Escape':
        if (!open) return;
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        return;
      case 'Tab':
        if (open) setOpen(false);
        return;
      default:
        return;
    }
  };

  const displayLabel =
    selectedOption?.label ??
    placeholder ??
    (value === '' ? '' : String(value));

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-activedescendant={
          open && activeIndex >= 0 ? optionId(activeIndex) : undefined
        }
        aria-disabled={isDisabled || undefined}
        disabled={isDisabled}
        title={title}
        onClick={() => (open ? setOpen(false) : openMenu())}
        onBlur={() => setOpen(false)}
        onKeyDown={handleKeyDown}
        className={cx(
          'inline-flex items-center justify-between gap-1.5 text-left outline-none transition-colors',
          variant === 'ghost'
            ? 'min-w-0 flex-1 cursor-pointer rounded-md bg-transparent p-0 text-[11px] font-semibold text-slate-700 focus-visible:ring-2 focus-visible:ring-blue-500/25 disabled:cursor-not-allowed disabled:opacity-50'
            : 'w-full cursor-pointer rounded-xl border border-slate-200 bg-white px-3 py-2 text-[11px] text-slate-700 hover:border-slate-300 focus-visible:ring-2 focus-visible:ring-blue-500/30 disabled:cursor-not-allowed disabled:opacity-40',
          className
        )}
      >
        <span className="min-w-0 flex-1 truncate">{displayLabel}</span>
        <span
          aria-hidden="true"
          className={cx(
            'material-symbols-outlined shrink-0 text-[14px] text-slate-400 transition-transform duration-150 motion-reduce:transition-none',
            open && 'rotate-180'
          )}
        >
          expand_more
        </span>
      </button>

      {open &&
        position &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={menuRef}
            id={listboxId}
            role="listbox"
            aria-label={ariaLabel}
            style={{
              left: position.left,
              width: position.width,
              maxHeight: position.maxHeight,
              ...(position.top !== undefined
                ? { top: position.top }
                : { bottom: position.bottom }),
            }}
            className="fixed z-[9999] overflow-y-auto overscroll-contain rounded-xl border border-slate-200/90 bg-white p-1 font-body text-xs text-slate-700 shadow-[0_16px_40px_rgba(0,0,0,0.18)]"
          >
            {options.map((option, index) => {
              const isSelected = option.value === value;
              const isActive = index === activeIndex;
              return (
                <div
                  key={`${String(option.value)}-${index}`}
                  id={optionId(index)}
                  role="option"
                  aria-selected={isSelected}
                  aria-disabled={option.disabled || undefined}
                  data-select-index={index}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => choose(option)}
                  className={cx(
                    'flex w-full items-start gap-1.5 rounded-lg px-2.5 py-1.5 text-left text-[11px] leading-relaxed transition-colors',
                    option.disabled
                      ? 'cursor-not-allowed text-slate-300'
                      : 'cursor-pointer text-slate-700 hover:bg-slate-100',
                    !option.disabled && (isActive || isSelected)
                      ? 'bg-slate-100'
                      : '',
                    isSelected && 'font-semibold text-slate-900'
                  )}
                >
                  <span className="min-w-0 flex-1 break-words">
                    {option.label}
                  </span>
                  {isSelected && (
                    <span aria-hidden="true" className="material-symbols-outlined mt-0.5 shrink-0 text-[14px] text-blue-600">
                      check
                    </span>
                  )}
                </div>
              );
            })}
          </div>,
          document.body
        )}
    </>
  );
}

export default SelectMenu;
