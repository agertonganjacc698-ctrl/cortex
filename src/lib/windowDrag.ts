import { getCurrentWindow } from '@tauri-apps/api/window';

/**
 * Handles mouse down on draggable window regions (titlebars, headers, chrome).
 * Reliably invokes Tauri's native window dragging while ignoring clicks on interactive controls.
 */
export const handleWindowDrag = async (e: React.MouseEvent) => {
  // Only drag on primary (left) mouse click
  if (e.button !== 0) return;

  // Ignore clicks on buttons, inputs, links, dropdowns, or elements marked with data-no-drag
  const target = e.target as HTMLElement | null;
  if (
    target &&
    target.closest('button, input, textarea, select, a, [role="button"], [data-no-drag], .cursor-pointer')
  ) {
    return;
  }

  try {
    const appWindow = getCurrentWindow();
    await appWindow.startDragging();
  } catch {
    // In web browser or mock environment, gracefully ignore
  }
};

/**
 * Handles double-click on titlebars to toggle window maximize (macOS Zoom behavior).
 */
export const handleWindowDoubleClick = async (e: React.MouseEvent) => {
  const target = e.target as HTMLElement | null;
  if (
    target &&
    target.closest('button, input, textarea, select, a, [role="button"], [data-no-drag], .cursor-pointer')
  ) {
    return;
  }

  try {
    const appWindow = getCurrentWindow();
    await appWindow.toggleMaximize();
  } catch {
    // Gracefully ignore
  }
};
