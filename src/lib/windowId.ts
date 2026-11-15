/**
 * Stable per-window identity.
 *
 * - Reload keeps the same id (sessionStorage + window.name).
 * - A new window gets a new id while another Cortex window is alive.
 * - The first window after the app has been closed reuses the persisted main id,
 *   so the main window's chat history survives restarts.
 */
const MAIN_ID_KEY = 'cortex-main-window-id';
const SESSION_ID_KEY = 'cortex-window-id';
const MAIN_FLAG_KEY = 'cortex-window-is-main';
const HEARTBEAT_KEY = 'cortex-window-heartbeat';
const HEARTBEAT_STALE_MS = 6000;

function randomId() {
  const random =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2);
  return `cortex-win-${random}`;
}

function readMainFlag(): boolean {
  try {
    return window.sessionStorage.getItem(MAIN_FLAG_KEY) === '1';
  } catch {
    return false;
  }
}

function markMain(isMain: boolean) {
  try {
    if (isMain) window.sessionStorage.setItem(MAIN_FLAG_KEY, '1');
    else window.sessionStorage.removeItem(MAIN_FLAG_KEY);
  } catch {}
}

function resolveWindowId(): { id: string; isMain: boolean } {
  if (typeof window === 'undefined') {
    return { id: randomId(), isMain: false };
  }

  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get('fresh') === '1') {
      window.sessionStorage.removeItem(SESSION_ID_KEY);
      window.sessionStorage.removeItem(MAIN_FLAG_KEY);
      window.name = '';
    }
  } catch {}

  if (window.name?.startsWith('cortex-win-')) {
    return { id: window.name, isMain: readMainFlag() };
  }

  try {
    const existing = window.sessionStorage.getItem(SESSION_ID_KEY);
    if (existing) {
      window.name = existing;
      return { id: existing, isMain: readMainFlag() };
    }
  } catch {}

  let id = '';
  let isMain = false;
  try {
    const now = Date.now();
    const lastHeartbeat = Number(window.localStorage.getItem(HEARTBEAT_KEY) || 0);
    const mainId = window.localStorage.getItem(MAIN_ID_KEY);
    const noLiveWindow = now - lastHeartbeat > HEARTBEAT_STALE_MS;

    if (noLiveWindow && mainId) {
      id = mainId;
      isMain = true;
    } else {
      id = randomId();
      if (!mainId) {
        isMain = true;
      }
    }
    if (isMain) window.localStorage.setItem(MAIN_ID_KEY, id);
    markMain(isMain);
    window.localStorage.setItem(HEARTBEAT_KEY, String(now));
    window.sessionStorage.setItem(SESSION_ID_KEY, id);
    window.name = id;

    window.setInterval(() => {
      try {
        window.localStorage.setItem(HEARTBEAT_KEY, String(Date.now()));
      } catch {}
    }, 2000);
  } catch {
    id = randomId();
    window.name = id;
  }

  return { id, isMain };
}

const resolved = resolveWindowId();

export const WINDOW_ID = resolved.id;
export const IS_MAIN_WINDOW = resolved.isMain;
