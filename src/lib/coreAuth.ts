import { invoke, isTauri } from '@tauri-apps/api/core';

const secrets = new Map<string, string>();
const pending = new Map<string, Promise<string>>();
const cancelled = new Set<string>();
const configuredTargets = new Set<string>();

type CoreTarget = string | URL | Request;
function targetUrl(input: CoreTarget): URL {
  const raw = input instanceof Request ? input.url : String(input);
  const url = new URL(raw, window.location.href);
  if (url.username || url.password) throw new Error('Core 地址不能包含身份凭据');
  if (url.protocol === 'ws:') url.protocol = 'http:';
  if (url.protocol === 'wss:') url.protocol = 'https:';
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('不支持的 Core 地址');
  return url;
}
function isLoopback(url: URL) {
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}
function isDesktopTarget(url: URL) {
  return url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname) && url.port === '8765';
}
export function registerCoreTarget(target: CoreTarget) { configuredTargets.add(targetUrl(target).origin); }
export function forgetCoreSecret(target: CoreTarget) { secrets.delete(targetUrl(target).origin); }

/** Credentials belong to one explicit Core origin and only live in this page. */
export async function coreSecret(target: CoreTarget): Promise<string> {
  const url = targetUrl(target);
  const origin = url.origin;
  if (!isDesktopTarget(url) && !configuredTargets.has(origin)) throw new Error('此 Core 目标尚未配置连接授权');
  if (!isTauri() && isDesktopTarget(url)) {
    const page = new URL(window.location.href);
    if (!import.meta.env.DEV || page.protocol !== 'http:' || !isLoopback(page)) throw new Error('当前页面没有本机 Core 授权入口');
  }
  if (!isLoopback(url) && url.protocol !== 'https:') throw new Error('远程 Core 必须使用 HTTPS/WSS 才能授权');
  const saved = secrets.get(origin);
  if (saved) return saved;
  if (cancelled.has(origin)) throw new Error('连接授权已取消；请刷新页面后重试');
  let request = pending.get(origin);
  if (!request) {
    request = (async () => {
      let value: string | null;
      if (isDesktopTarget(url) && isTauri()) {
        value = await invoke<string>('get_workbench_agent_secret');
      } else {
        const description = isDesktopTarget(url) && import.meta.env.DEV
          ? '请从本机受保护文件 ~/.cortex/runtime/workbench-ui.token 读取身份凭据。'
          : '请输入此 Core 目标单独提供的身份凭据。不要输入其他 Core 的凭据。';
        value = window.prompt(`授权连接 ${origin}。${description}凭据仅保存在本页内存，刷新后需重新授权。`);
      }
      if (!value || !/^[a-f0-9]{32,128}$/i.test(value.trim())) {
        if (!(isDesktopTarget(url) && isTauri())) cancelled.add(origin);
        throw new Error('未提供有效的 Core 连接身份');
      }
      const credential = value.trim();
      secrets.set(origin, credential);
      return credential;
    })().finally(() => { pending.delete(origin); });
    pending.set(origin, request);
  }
  return request;
}

export async function coreFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = targetUrl(input);
  const method = init?.method || (input instanceof Request ? input.method : 'GET');
  if (url.pathname === '/health' && method.toUpperCase() === 'GET') return fetch(input, init);
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  new Headers(init?.headers).forEach((value, key) => headers.set(key, value));
  headers.set('X-Cortex-UI-Secret', await coreSecret(url));
  const response = await fetch(input, { ...init, headers, redirect: 'error' });
  if (response.status === 401) {
    const data = await response.clone().json().catch(() => null);
    if (data?.code === 'HOST_AUTH_REQUIRED') forgetCoreSecret(url);
  }
  return response;
}

export async function sendSocketAuth(socket: WebSocket, url: string | URL): Promise<void> {
  const value = await coreSecret(url);
  if (socket.readyState !== WebSocket.OPEN) throw new Error('连接已关闭');
  socket.send(JSON.stringify({ type: 'auth', secret: value }));
}
