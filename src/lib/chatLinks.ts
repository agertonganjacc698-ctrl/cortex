/**
 * Shared chat-link normalization and handoff.
 *
 * Markdown links (ChatContainer) and RichBlock links both resolve through this
 * module. It never touches Tauri/WebView privileges: it only decides whether a
 * link may be handed to the existing workbench browser surface, left as an
 * in-page anchor, or blocked. The server browser validation
 * (server/workspace-browser.mjs) remains the enforcement point; these checks
 * are a client-side fail-closed pre-filter so malformed, credentialed, file://
 * and Core-port URLs never reach a tab.
 *
 * The module is intentionally DOM-light (no React imports) so it can be tested
 * directly with Node's type stripping.
 */

import { isTauri } from '@tauri-apps/api/core';
import { open as openInSystemBrowser } from '@tauri-apps/plugin-shell';

export const WORKBENCH_OPEN_LINK_EVENT = 'cortex:workbench-open-link';

/** Cortex Core and the workbench HTTP surface share this port. */
export const DEFAULT_CORE_PORTS: readonly number[] = [8765];

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const LOCAL_NAME_SUFFIXES = ['.localhost', '.local', '.internal'];
const PRIVATE_IPV4 = [
  /^10\./,
  /^127\./,
  /^169\.254\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^192\.168\./,
  /^0\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
  /^198\.(18|19)\./,
];

export type ChatLinkKind = 'local' | 'web' | 'anchor' | 'blocked';

export interface ChatLinkResolution {
  kind: ChatLinkKind;
  /** Normalized http(s) URL for local/web; original value only for anchors. */
  href?: string;
  /** User-facing, URL-free explanation when blocked. */
  reason?: string;
}

export interface ChatLinkOptions {
  corePorts?: readonly number[];
}

export interface ChatLinkClickEvent {
  button?: number;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  preventDefault: () => void;
}

export interface ChatLinkAnchorProps {
  href?: string;
  role?: string;
  tabIndex?: number;
  title?: string;
  onClick?: (event: ChatLinkClickEvent) => void;
  onKeyDown?: (event: ChatLinkKeyEvent) => void;
}

export interface ChatLinkKeyEvent {
  key?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  preventDefault: () => void;
}

function blocked(reason: string): ChatLinkResolution {
  return { kind: 'blocked', reason };
}

function normalizeCorePorts(options: ChatLinkOptions): Set<number> {
  const ports = options.corePorts ?? DEFAULT_CORE_PORTS;
  const result = new Set<number>();
  for (const value of ports) {
    const port = Number(value);
    if (Number.isInteger(port) && port > 0 && port <= 65535) result.add(port);
  }
  return result;
}

function isDnsHostname(host: string): boolean {
  if (!host || host.length > 253) return false;
  return host.split('.').every((label) =>
    label.length > 0 &&
    label.length <= 63 &&
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label)
  );
}

function isPrivateIpv4(host: string): boolean {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return false;
  return PRIVATE_IPV4.some((pattern) => pattern.test(host));
}

function isLocalOrPrivateHost(host: string): boolean {
  if (!host) return true;
  if (LOCAL_HOSTS.has(host)) return true;
  if (LOCAL_NAME_SUFFIXES.some((suffix) => host === suffix.slice(1) || host.endsWith(suffix))) {
    return true;
  }
  if (isPrivateIpv4(host)) return true;
  // Public IPv6 literals are uncommon in chat and the server has stricter
  // canonicalization; fail closed rather than guessing a range here.
  if (host.startsWith('[')) return host !== '[::1]';
  return false;
}

/**
 * Resolve a Markdown/RichBlock href into a workbench action.
 *
 * - `anchor`: leave the browser's in-page behavior alone.
 * - `local`: localhost/loopback URL for the existing local dev browser tab.
 * - `web`: canonical public HTTPS URL for the existing manual browser tab.
 * - `blocked`: never navigate; `reason` is safe to display (no URL echo).
 */
export function resolveChatLink(
  value: string | null | undefined,
  options: ChatLinkOptions = {}
): ChatLinkResolution {
  const input = typeof value === 'string' ? value.trim() : '';
  if (!input) return blocked('链接为空，未打开。');
  if (input.length > 4096) return blocked('链接过长，未打开。');

  if (input.startsWith('#')) {
    return { kind: 'anchor', href: input };
  }

  if (/^[a-z][a-z0-9+.-]*:/i.test(input) === false) {
    // Relative/protocol-relative links have no workbench target and must not
    // navigate the main WebView.
    return blocked('仅支持 HTTP、HTTPS 或页内锚点链接。');
  }

  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return blocked('无法识别该链接，未打开。');
  }

  if (parsed.username || parsed.password) {
    return blocked('链接包含用户名或密码，已阻止打开。');
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol === 'file:' || protocol === 'filesystem:') {
    return blocked('本地文件链接不会在工作台打开。');
  }
  if (protocol !== 'http:' && protocol !== 'https:') {
    return blocked('不支持的链接协议，未打开。');
  }

  const host = parsed.hostname.toLowerCase();
  const corePorts = normalizeCorePorts(options);
  const port = Number(parsed.port || (protocol === 'https:' ? 443 : 80));

  if (LOCAL_HOSTS.has(host)) {
    if (corePorts.has(port)) {
      return blocked('该端口属于 Cortex Core，已阻止打开。');
    }
    return { kind: 'local', href: parsed.href };
  }

  if (isLocalOrPrivateHost(host)) {
    return blocked('该地址指向本地或内网主机，已阻止打开。');
  }

  if (host.endsWith('.') || !isDnsHostname(host) || !host.includes('.')) {
    return blocked('网址主机名不规范，未打开。');
  }

  // Match the manual-browser policy: ordinary web pages are canonical HTTPS on
  // the default port. Unsupported ports fail closed instead of opening a tab
  // that the server will reject.
  if (protocol === 'https:') {
    if (parsed.port !== '') return blocked('公网页面仅支持 HTTPS 默认端口 443。');
  } else if (parsed.port !== '') {
    return blocked('仅支持使用默认端口的 HTTP 或 HTTPS 网址。');
  }

  const canonical = new URL(parsed.href);
  canonical.protocol = 'https:';
  canonical.port = '';
  return { kind: 'web', href: canonical.href };
}

interface HandoffOptions extends ChatLinkOptions {
  /** Test seam; production defaults to a window CustomEvent. */
  dispatch?: (event: { type: string; detail: ChatLinkResolution }) => void;
}

function emit(resolution: ChatLinkResolution, options: HandoffOptions): void {
  const dispatch = options.dispatch ?? ((event) => {
    if (typeof window === 'undefined') return;
    window.dispatchEvent(new CustomEvent(event.type, { detail: event.detail }));
  });
  dispatch({ type: WORKBENCH_OPEN_LINK_EVENT, detail: resolution });
}

/**
 * Resolve and hand a chat link to the active workbench surface. Anchors keep
 * their default browser behavior and are not dispatched.
 */
export function requestChatLinkOpen(
  value: string | null | undefined,
  options: HandoffOptions = {}
): ChatLinkResolution {
  const resolution = resolveChatLink(value, options);
  if (resolution.kind !== 'anchor') emit(resolution, options);
  return resolution;
}

export interface ExternalOpenOptions extends ChatLinkOptions {
  /** Test seam; production uses window.open with opener protection. */
  open?: (url: string) => unknown;
}

/**
 * Explicit system-browser affordance. Only links that already passed the same
 * safe normalization are opened; blocked and non-navigable values return false.
 */
export function openExternalLink(
  value: string | null | undefined,
  options: ExternalOpenOptions = {}
): boolean {
  const resolution = resolveChatLink(value, options);
  if ((resolution.kind !== 'local' && resolution.kind !== 'web') || !resolution.href) {
    return false;
  }
  const open = options.open ?? ((url: string) => {
    if (typeof window === 'undefined') return undefined;
    if (isTauri()) {
      void openInSystemBrowser(url).catch(() => {});
      return undefined;
    }
    return window.open(url, '_blank', 'noopener,noreferrer');
  });
  // window.open returns null when the browser/WebView blocked the popup.
  return open(resolution.href) !== null;
}

export const CHAT_LINK_HINT = '点击在工作台打开；按住 ⌘/Ctrl 在系统浏览器打开';

/**
 * Anchor props shared by ChatContainer's Markdown renderer and RichBlock.
 * Navigation happens in the workbench; the main WebView never navigates.
 * Non-anchor links deliberately render without href so middle-click/context
 * menu cannot bypass the shared handoff; role/tabIndex/keyboard keep them
 * operable.
 */
export function chatLinkAnchorProps(
  value: string | null | undefined,
  options: HandoffOptions = {}
): ChatLinkAnchorProps {
  const resolution = resolveChatLink(value, options);
  if (resolution.kind === 'anchor') {
    return { href: value ?? undefined };
  }
  if (resolution.kind === 'blocked') {
    return {
      title: resolution.reason,
      role: 'link',
      tabIndex: 0,
      onClick(event) {
        if (typeof event.button === 'number' && event.button !== 0) return;
        event.preventDefault();
        emit(resolution, options);
      },
      onKeyDown(event) {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        emit(resolution, options);
      },
    };
  }
  return {
    role: 'link',
    tabIndex: 0,
    title: CHAT_LINK_HINT,
    onClick(event) {
      if (typeof event.button === 'number' && event.button !== 0) return;
      event.preventDefault();
      if (event.metaKey || event.ctrlKey) {
        openExternalLink(value, options);
        return;
      }
      emit(resolution, options);
    },
    onKeyDown(event) {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      if (event.metaKey || event.ctrlKey) {
        openExternalLink(value, options);
        return;
      }
      emit(resolution, options);
    },
  };
}
