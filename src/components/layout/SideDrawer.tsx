import React, { useEffect } from 'react';
import { createPortal } from 'react-dom';

export interface SideDrawerProps {
  open: boolean;
  onClose: () => void;
  ariaLabel: string;
  drawerId?: string;
  widthClassName?: string;
  zIndexClassName?: string;
  bodyClassName?: string;
  closeOnEscape?: boolean;
  header?: React.ReactNode;
  footer?: React.ReactNode;
  children: React.ReactNode;
}

/**
 * Shared right-side slide-over drawer shell used by chat inspection surfaces
 * (SupervisionDrawer, Goal details drawer). Rendered into `document.body` so
 * backdrop-filter / overflow-hidden ancestors inside `<main>` never clip it.
 */
export const SideDrawer: React.FC<SideDrawerProps> = ({
  open,
  onClose,
  ariaLabel,
  drawerId,
  widthClassName = 'w-[420px] max-w-[92vw]',
  zIndexClassName = 'z-[60]',
  bodyClassName = 'flex-1 overflow-y-auto px-5 py-4',
  closeOnEscape = true,
  header,
  footer,
  children,
}) => {
  useEffect(() => {
    if (!open || !closeOnEscape) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, closeOnEscape, onClose]);

  if (!open) return null;

  const content = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
      data-cortex-side-drawer={drawerId || 'true'}
      className={`fixed inset-0 ${zIndexClassName} flex justify-end bg-slate-900/20 backdrop-blur-[2px] font-body`}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <aside
        className={`flex h-full ${widthClassName} flex-col border-l border-slate-200/90 bg-white/95 shadow-2xl backdrop-blur-xl animate-in slide-in-from-right duration-200 select-text`}
      >
        {header}
        <div className={bodyClassName}>{children}</div>
        {footer}
      </aside>
    </div>
  );

  if (typeof document !== 'undefined' && document.body) {
    return createPortal(content, document.body);
  }
  return content;
};

export default SideDrawer;
