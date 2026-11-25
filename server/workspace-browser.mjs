import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { writeScopedFile } from './profile-scope.mjs';

const view = { width: 1100, height: 700 };
const localHosts = new Set(['localhost', '127.0.0.1', '[::1]']);
const idleTimeMs = 15 * 60 * 1000;
const MAX_TYPE_LENGTH = 2000;
const MAX_URL_LENGTH = 4096;
const MAX_CONNECT_AUTHORITY_LENGTH = 320;
const HTTPS_PORT = 443;

// Host suffixes that must never be treated as public Internet destinations,
// even when a name happens to resolve to a routable address.
const localHostSuffixes = Object.freeze([
  '.localhost',
  '.local',
  '.localdomain',
  '.internal',
  '.intranet',
  '.lan',
  '.home',
  '.home.arpa',
  '.corp',
]);

// Bounded keyboard allow-list. Named keys only: no arbitrary text is
// synthesized as a key event, and no modifiers are accepted from callers.
const keyboardKeys = new Map([
  ['Enter', { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' }],
  ['Escape', { key: 'Escape', code: 'Escape', keyCode: 27 }],
  ['Tab', { key: 'Tab', code: 'Tab', keyCode: 9 }],
  ['Backspace', { key: 'Backspace', code: 'Backspace', keyCode: 8 }],
  ['Delete', { key: 'Delete', code: 'Delete', keyCode: 46 }],
  ['ArrowUp', { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 }],
  ['ArrowDown', { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 }],
  ['ArrowLeft', { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 }],
  ['ArrowRight', { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 }],
  ['Home', { key: 'Home', code: 'Home', keyCode: 36 }],
  ['End', { key: 'End', code: 'End', keyCode: 35 }],
  ['PageUp', { key: 'PageUp', code: 'PageUp', keyCode: 33 }],
  ['PageDown', { key: 'PageDown', code: 'PageDown', keyCode: 34 }],
  ['Space', { key: ' ', code: 'Space', keyCode: 32, text: ' ' }],
]);

function stripHostBrackets(hostname) {
  const value = String(hostname || '');
  return value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
}

function ipv4Octets(address) {
  const parts = String(address).split('.');
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => Number(part));
  if (octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
  return octets;
}

function isPublicIpv4(address) {
  const octets = ipv4Octets(address);
  if (!octets) return false;
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127) return false; // this-network, private, loopback
  if (a === 100 && b >= 64 && b <= 127) return false; // carrier-grade NAT
  if (a === 169 && b === 254) return false; // link-local
  if (a === 172 && b >= 16 && b <= 31) return false; // private
  if (a === 192 && b === 168) return false; // private
  if (a === 192 && b === 0 && c === 0) return false; // IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return false; // TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return false; // 6to4 relay anycast
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // TEST-NET-3
  if (a >= 224) return false; // multicast, reserved, broadcast
  return true;
}

/** Expand an IPv6 literal into eight 16-bit words, or null when malformed. */
function ipv6Words(address) {
  let value = String(address).toLowerCase();
  if (value.includes('%')) return null; // zone identifiers are not public Internet addresses
  const halves = value.split('::');
  if (halves.length > 2) return null;
  const parsePart = (part) => {
    if (!part) return [];
    const items = part.split(':');
    const words = [];
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      if (!item) return null;
      if (item.includes('.')) {
        if (index !== items.length - 1) return null;
        const octets = ipv4Octets(item);
        if (!octets) return null;
        words.push(((octets[0] << 8) | octets[1]).toString(16));
        words.push(((octets[2] << 8) | octets[3]).toString(16));
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(item)) return null;
        words.push(item);
      }
    }
    return words;
  };
  const left = parsePart(halves[0]);
  const right = halves.length === 2 ? parsePart(halves[1]) : [];
  if (!left || !right) return null;
  if (halves.length === 2) {
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    return [...left, ...Array(missing).fill('0'), ...right].map((word) => parseInt(word, 16));
  }
  if (left.length !== 8) return null;
  return left.map((word) => parseInt(word, 16));
}

function isPublicIpv6(address) {
  const groups = ipv6Words(address);
  if (!groups) return false;
  // ::/32 is reserved (this covers ::, ::1 and IPv4-compatible addresses).
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0) {
    // ::ffff:0:0/96 IPv4-mapped addresses inherit the embedded IPv4 policy.
    if (groups[5] === 0xffff) {
      const a = groups[6] >> 8;
      const b = groups[6] & 0xff;
      const c = groups[7] >> 8;
      const d = groups[7] & 0xff;
      return isPublicIpv4(`${a}.${b}.${c}.${d}`);
    }
    return false;
  }
  // ::ffff:0:0:0/96 IPv4-translated addresses are not public Internet addresses.
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0xffff) {
    return false;
  }
  // 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64 translation prefixes).
  if (groups[0] === 0x64 && groups[1] === 0xff9b) return false;
  // 100::/64 discard-only prefix.
  if (groups[0] === 0x100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return false;
  // 2001:db8::/32 documentation.
  if (groups[0] === 0x2001 && groups[1] === 0xdb8) return false;
  // 2001:0::/32 Teredo, 2001:2::/48 benchmarking and ORCHID prefixes.
  if (groups[0] === 0x2001 &&
      (groups[1] === 0 || groups[1] === 2 ||
       (groups[1] & 0xfff0) === 0x10 || (groups[1] & 0xfff0) === 0x20)) {
    return false;
  }
  // 2002::/16 6to4 can embed private IPv4 addresses.
  if (groups[0] === 0x2002) return false;
  // 3fff::/20 documentation.
  if ((groups[0] & 0xfff0) === 0x3ff0) return false;
  // fc00::/7 unique-local.
  if ((groups[0] & 0xfe00) === 0xfc00) return false;
  // fe80::/10 link-local and fec0::/10 deprecated site-local.
  if ((groups[0] & 0xffc0) === 0xfe80) return false;
  if ((groups[0] & 0xffc0) === 0xfec0) return false;
  // ff00::/8 multicast.
  if ((groups[0] & 0xff00) === 0xff00) return false;
  return true;
}

/** True only for globally routable unicast addresses. */
export function isPublicAddress(address) {
  const family = net.isIP(String(address));
  if (family === 4) return isPublicIpv4(address);
  if (family === 6) return isPublicIpv6(address);
  return false;
}

/** True for loopback, private, link-local and special-use host names/addresses. */
export function isLocalHostname(hostname) {
  let host = stripHostBrackets(hostname).toLowerCase();
  if (host.endsWith('.')) host = host.slice(0, -1);
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (localHostSuffixes.some((suffix) => host === suffix.slice(1) || host.endsWith(suffix))) {
    return true;
  }
  return net.isIP(host) ? !isPublicAddress(host) : false;
}

function isDnsHostname(host) {
  if (!host || host.length > 253) return false;
  return host.split('.').every((label) =>
    label.length > 0 &&
    label.length <= 63 &&
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)
  );
}

/** Canonical public hostname: lowercase, no brackets/suffix dot, public only. */
function normalizePublicHostname(hostname) {
  const host = stripHostBrackets(hostname).toLowerCase();
  if (!host || host.length > 253 || host.includes('%')) {
    throw new Error('网址主机名不规范');
  }
  if (host.endsWith('.')) throw new Error('网址主机名不规范，不能以点结尾');
  if (isLocalHostname(host)) throw new Error('公网浏览不能打开本地或内网地址');
  if (net.isIP(host)) {
    if (!isPublicAddress(host)) throw new Error('公网浏览不能打开本地或内网地址');
    return host;
  }
  if (!isDnsHostname(host)) throw new Error('网址主机名不规范');
  if (!host.includes('.')) throw new Error('公网网址需使用完整域名');
  return host;
}

/** Public pages are canonical HTTPS on the default port only. */
export function validatePublicPage(url) {
  if (!(url instanceof URL)) throw new Error('网址无效');
  if (url.protocol !== 'https:') throw new Error('公网页面仅支持 HTTPS 地址');
  if (url.username || url.password) throw new Error('网址不能包含用户名或密码');
  if (url.port !== '') throw new Error('公网页面仅支持 HTTPS 默认端口 443');
  normalizePublicHostname(url.hostname);
  if (url.href.length > MAX_URL_LENGTH * 3) throw new Error('网址过长');
  return url;
}

function validateLocalPageUrl(url, corePort) {
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  const reservedPorts = new Set([Number(corePort), 8765].filter((value) => Number.isFinite(value)));
  if (!['http:', 'https:'].includes(url.protocol) || !localHosts.has(url.hostname) ||
      url.username || url.password || reservedPorts.has(port)) {
    throw new Error('浏览器仅打开本地开发页面，Cortex Core 地址不可打开');
  }
  return url;
}

/** Existing local-development URL validation, kept intentionally narrow. */
export function validateLocalPage(value, corePort) {
  let url;
  try { url = new URL(value); } catch { throw new Error('请输入本地开发页面的网址'); }
  return validateLocalPageUrl(url, corePort);
}

/**
 * URL policy for the interactive manual browser. Local development URLs keep
 * the existing narrow localhost/loopback policy; everything else must be
 * canonical public HTTPS. Public HTTP is upgraded when that is unambiguous.
 */
export function validateManualPage(value, corePort) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_URL_LENGTH) {
    throw new Error('请输入有效的网址');
  }
  let url;
  try { url = new URL(value.trim()); } catch {
    throw new Error('请输入以 http:// 或 https:// 开头的有效网址');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('浏览器仅支持 http:// 或 https:// 网址');
  }
  if (url.username || url.password) throw new Error('网址不能包含用户名或密码');
  if (localHosts.has(url.hostname)) {
    return { kind: 'local', url: validateLocalPageUrl(url, corePort) };
  }
  if (url.protocol === 'http:') {
    if (url.port !== '') {
      throw new Error('公网页面仅支持 HTTPS 默认 443 端口，请改用 https:// 地址');
    }
    const upgraded = new URL(url.href);
    upgraded.protocol = 'https:';
    return { kind: 'public', url: validatePublicPage(upgraded) };
  }
  return { kind: 'public', url: validatePublicPage(url) };
}

/** Validate a CONNECT authority and apply the canonical public HTTPS rules. */
export function parsePublicConnectTarget(authority) {
  if (typeof authority !== 'string' || authority.length === 0 ||
      authority.length > MAX_CONNECT_AUTHORITY_LENGTH ||
      /[\s/\\?#@]/.test(authority)) {
    throw new Error('无效的 HTTPS 代理目标');
  }
  const match = /^(\[[0-9a-fA-F:.]+\]|[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*):([0-9]{1,5})$/.exec(authority);
  if (!match) throw new Error('无效的 HTTPS 代理目标');
  if (match[2] !== String(HTTPS_PORT)) {
    throw new Error('公网浏览仅支持 HTTPS 默认端口 443');
  }
  let url;
  try { url = new URL('https://' + authority); } catch { throw new Error('无效的 HTTPS 代理目标'); }
  if (url.protocol !== 'https:' || url.port !== '' || url.pathname !== '/' ||
      url.search || url.hash || url.username || url.password) {
    throw new Error('无效的 HTTPS 代理目标');
  }
  return { hostname: normalizePublicHostname(url.hostname), port: HTTPS_PORT };
}

/** Accept only DNS answers that are all publicly routable, then pin them. */
export function selectPublicDnsAddresses(records) {
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error('无法解析该网站的公网地址');
  }
  const addresses = [];
  const seen = new Set();
  for (const record of records) {
    const address = typeof record === 'string' ? record : record?.address;
    if (typeof address !== 'string' || !net.isIP(address)) {
      throw new Error('网站地址解析结果无效');
    }
    if (!isPublicAddress(address)) {
      throw new Error('该网站解析到非公网地址，已阻止访问');
    }
    if (!seen.has(address)) {
      seen.add(address);
      addresses.push({ address, family: net.isIP(address) });
    }
  }
  return addresses;
}

async function resolvePublicDns(hostname) {
  if (net.isIP(hostname)) {
    if (!isPublicAddress(hostname)) throw new Error('公网浏览不能连接本地或内网地址');
    return [{ address: hostname, family: net.isIP(hostname) }];
  }
  let timer;
  let records;
  try {
    records = await Promise.race([
      dnsLookup(hostname, { all: true, verbatim: true }),
      new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('解析网站地址超时')), 8000);
      }),
    ]);
  } catch (error) {
    throw new Error(error?.message === '解析网站地址超时'
      ? error.message
      : '无法解析该网站的公网地址');
  } finally {
    clearTimeout(timer);
  }
  return selectPublicDnsAddresses(records);
}

function chromePath() {
  const options = [
    process.env.CORTEX_CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ];
  return options.find((candidate) => candidate && path.isAbsolute(candidate) && existsSync(candidate));
}

/**
 * One proxy per browser process. The policy is read per request:
 * - local: only the selected local development origin, preserving the existing
 *   restricted preview behavior and credential stripping.
 * - public: HTTPS CONNECT only, with public-DNS pinning; plain HTTP, local
 *   targets and credentialed proxy requests are rejected before any upstream
 *   connection, so public browsing can never relay requests to local services.
 */
function createProxy(getPolicy) {
  const sockets = new Set();
  const track = (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  };
  const forbid = (socket) => {
    if (!socket.destroyed) socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  };
  const badGateway = (socket) => {
    if (!socket.destroyed) socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
  };
  const establish = (socket, head, upstream) => {
    if (socket.destroyed) {
      upstream.destroy();
      return;
    }
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) upstream.write(head);
    socket.pipe(upstream).pipe(socket);
  };

  function localConnect(req, socket, head, origin) {
    let target;
    try { target = new URL('https://' + req.url); } catch {}
    if (!target || target.origin !== origin || target.pathname !== '/' ||
        target.username || target.password) {
      forbid(socket);
      return;
    }
    const upstream = net.connect(Number(target.port || HTTPS_PORT), stripHostBrackets(target.hostname));
    track(upstream);
    upstream.once('connect', () => establish(socket, head, upstream));
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
    socket.on('close', () => upstream.destroy());
  }

  function publicConnect(req, socket, head) {
    void (async () => {
      try {
        // Public browsing never forwards proxy or origin credentials through
        // this proxy; the CONNECT authority itself must also be credential-free.
        if (req.headers['proxy-authorization'] || req.headers.authorization) {
          throw new Error('代理请求不能包含凭据');
        }
        const target = parsePublicConnectTarget(req.url);
        const addresses = await resolvePublicDns(target.hostname);
        if (socket.destroyed) return;
        let index = 0;
        let upstream = null;
        socket.once('close', () => { if (upstream) upstream.destroy(); });
        const attempt = () => {
          if (socket.destroyed) return;
          const record = addresses[index];
          index += 1;
          if (!record) {
            badGateway(socket);
            return;
          }
          const candidate = net.connect({
            host: record.address,
            port: HTTPS_PORT,
            family: record.family,
          });
          upstream = candidate;
          track(candidate);
          // destroy(error) is required: a plain destroy would only emit
          // 'close', so the next pinned address would never be tried.
          candidate.setTimeout(15000, () => candidate.destroy(new Error('连接超时')));
          let connected = false;
          candidate.once('connect', () => {
            connected = true;
            candidate.setTimeout(0);
            establish(socket, head, candidate);
          });
          candidate.once('error', () => {
            if (connected) {
              socket.destroy();
              return;
            }
            if (upstream === candidate) upstream = null;
            candidate.destroy();
            attempt();
          });
        };
        attempt();
      } catch {
        forbid(socket);
      }
    })();
  }

  const server = http.createServer((req, res) => {
    const policy = getPolicy();
    if (!policy || policy.kind !== 'local') {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(policy && policy.kind === 'public'
        ? 'Public browsing requires HTTPS'
        : 'Outside the local preview origin');
      return;
    }
    let target;
    try { target = new URL(req.url); } catch {}
    if (!target || target.origin !== policy.origin || target.protocol !== 'http:') {
      res.writeHead(403).end('Outside the local preview origin');
      return;
    }
    const headers = { ...req.headers, host: target.host };
    delete headers['proxy-authorization'];
    delete headers['proxy-connection'];
    const request = http.request(target, { method: req.method, headers }, (reply) => {
      res.writeHead(reply.statusCode || 502, reply.headers);
      reply.pipe(res);
    });
    request.setTimeout(30000, () => request.destroy());
    request.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end('Local server unavailable');
    });
    res.on('close', () => request.destroy());
    req.pipe(request);
  });

  server.on('connect', (req, socket, head) => {
    const policy = getPolicy();
    if (policy && policy.kind === 'local') {
      localConnect(req, socket, head, policy.origin);
    } else if (policy && policy.kind === 'public') {
      publicConnect(req, socket, head);
    } else {
      forbid(socket);
    }
  });
  server.on('connection', (socket) => {
    socket.on('error', () => {});
    track(socket);
  });
  return {
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    }),
    close() {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}

function connectPipe(child, onEvent) {
  let sequence = 0;
  let chunks = Buffer.alloc(0);
  const pending = new Map();
  const input = child.stdio[3];
  const output = child.stdio[4];
  const close = (error) => {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    pending.clear();
  };
  child.once('error', close);
  child.once('exit', () => close(new Error('浏览器进程已退出')));
  input.on('error', close);
  output.on('error', close);
  output.on('data', (bytes) => {
    chunks = Buffer.concat([chunks, bytes]);
    if (chunks.length > 8 * 1024 * 1024) {
      close(new Error('浏览器返回过大的消息'));
      child.kill();
      return;
    }
    let end;
    while ((end = chunks.indexOf(0)) !== -1) {
      const line = chunks.subarray(0, end);
      chunks = chunks.subarray(end + 1);
      try {
        const message = JSON.parse(line);
        if (message.method) onEvent(message);
        const request = pending.get(message.id);
        if (!request) continue;
        pending.delete(message.id);
        clearTimeout(request.timer);
        if (message.error) request.reject(new Error(message.error.message));
        else request.resolve(message.result);
      } catch {}
    }
  });
  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    if (!input.writable || child.exitCode !== null) return reject(new Error('浏览器进程已退出'));
    const id = ++sequence;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('浏览器操作超时'));
    }, 9000);
    pending.set(id, { resolve, reject, timer });
    input.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
  });
}

// One temporary browser profile per Cortex chat (or per interactive manual
// tab). Development pages use a proxy limited to the selected local origin,
// including navigation and subresources. Interactive manual tabs may also open
// explicitly user-entered public HTTPS, still through a proxy, with DNS-pinned
// public connections and no route back to local services.
export function createWorkspaceBrowser({ corePort }) {
  const sessions = new Map();
  const starting = new Map();

  // The default (agent) browser keeps its historical key when no manual tab
  // scope was injected; manual tabs get an explicit, isolated key.
  const keyFor = ({ profileId, sessionId, cwd, browserTabId }) => {
    const parts = [profileId, sessionId, cwd];
    if (browserTabId) parts.push('tab', String(browserTabId));
    return JSON.stringify(parts);
  };

  const publicState = (entry) => entry ? {
    running: true,
    url: entry.url,
    action: entry.action,
    manual: Boolean(entry.manual),
    public: Boolean(entry.public),
    canGoBack: Boolean(entry.canGoBack),
    canGoForward: Boolean(entry.canGoForward),
    ...view,
  } : {
    running: false,
    url: '',
    action: '',
    manual: false,
    public: false,
    canGoBack: false,
    canGoForward: false,
    ...view,
  };

  // Public browsing is only reachable from an interactive UI request on a
  // manual tab. Agent tool calls can never control it or read its values.
  function assertAgentAccess(context, entry) {
    if (context.agent && context.browserTabId) {
      throw new Error('手动浏览器标签仅供用户操作');
    }
    if (context.agent && entry?.public) {
      throw new Error('公共网页仅限用户手动浏览');
    }
  }

  function snapshotEntry(entry) {
    return {
      origin: entry.origin,
      public: entry.public,
      url: entry.url,
      action: entry.action,
      canGoBack: entry.canGoBack,
      canGoForward: entry.canGoForward,
    };
  }

  function restoreEntry(entry, snapshot) {
    entry.origin = snapshot.origin;
    entry.public = snapshot.public;
    entry.url = snapshot.url;
    entry.action = snapshot.action;
    entry.canGoBack = snapshot.canGoBack;
    entry.canGoForward = snapshot.canGoForward;
  }

  function applyTarget(entry, target) {
    entry.origin = target.kind === 'local' ? target.url.origin : '';
    entry.public = target.kind === 'public';
    entry.url = target.url.href;
    entry.action = '打开页面';
  }

  // Connection policy is derived from the entry, never from the last action
  // alone. A failed navigation restores both fields together with the policy.
  async function updateHistory(entry) {
    if (!entry.send) return false;
    const sequence = (entry.historySequence || 0) + 1;
    entry.historySequence = sequence;
    try {
      const history = await entry.send('Page.getNavigationHistory');
      if (sequence !== entry.historySequence) return false;
      const entries = Array.isArray(history?.entries) ? history.entries : [];
      const index = Number(history?.currentIndex);
      entry.canGoBack = Number.isInteger(index) && index > 0;
      entry.canGoForward = Number.isInteger(index) && index < entries.length - 1;
      return true;
    } catch {
      return false;
    }
  }

  function scheduleHistory(entry) {
    void updateHistory(entry);
  }

  async function navigateEntry(entry, target) {
    if (entry.networkKind && entry.networkKind !== target.kind) {
      throw new Error('请在独立的浏览器标签中打开此地址');
    }
    const previous = snapshotEntry(entry);
    const token = Symbol('browser-navigation');
    entry.navigationToken = token;
    applyTarget(entry, target);
    try {
      const result = await entry.send('Page.navigate', { url: target.url.href });
      if (result?.errorText) throw new Error(result.errorText);
    } catch (error) {
      // Only the newest navigation may roll state back; do not clobber a
      // concurrent navigation that already changed the policy.
      if (entry.navigationToken === token) {
        entry.navigationToken = null;
        restoreEntry(entry, previous);
        // Best effort: put the page back under the restored policy.
        try {
          await entry.send('Page.navigate', { url: previous.url || 'about:blank' });
        } catch {}
        scheduleHistory(entry);
      }
      throw new Error('打开页面失败：' + (error?.message || '未知错误'));
    }
    if (entry.navigationToken === token) {
      entry.navigationToken = null;
      entry.networkKind = target.kind;
    }
    scheduleHistory(entry);
  }

  function historyTarget(context, rawUrl) {
    if (rawUrl === 'about:blank') return null; // no network policy needed
    if (typeof rawUrl !== 'string' || !/^https?:\/\//i.test(rawUrl)) {
      throw new Error('该历史页面地址无法安全打开');
    }
    if (!context.browserTabId) {
      return { kind: 'local', url: validateLocalPage(rawUrl, corePort) };
    }
    let parsed;
    try { parsed = new URL(rawUrl); } catch { throw new Error('该历史页面地址无效'); }
    if (parsed.protocol === 'http:' && !localHosts.has(parsed.hostname)) {
      throw new Error('该历史页面不是 HTTPS 地址，无法在公共浏览中打开');
    }
    return validateManualPage(rawUrl, corePort);
  }

  async function moveHistory(context, entry, direction) {
    let history;
    try {
      history = await entry.send('Page.getNavigationHistory');
    } catch {
      throw new Error('无法读取浏览历史');
    }
    const entries = Array.isArray(history?.entries) ? history.entries : [];
    const index = Number(history?.currentIndex);
    if (!Number.isInteger(index) || index < 0 || index >= entries.length) {
      throw new Error('无法读取浏览历史');
    }
    const next = direction === 'back' ? index - 1 : index + 1;
    if (next < 0 || next >= entries.length) {
      entry.canGoBack = index > 0;
      entry.canGoForward = index < entries.length - 1;
      return false;
    }

    const target = historyTarget(context, entries[next].url);
    if (!target) {
      // about:blank has no connections; history navigation is safe as-is.
      await entry.send('Page.navigateToHistoryEntry', { entryId: entries[next].id });
      return true;
    }
    if (entry.networkKind && entry.networkKind !== target.kind) throw new Error('此历史地址属于其他浏览器类型');

    const previous = snapshotEntry(entry);
    const token = Symbol('browser-navigation');
    entry.navigationToken = token;
    applyTarget(entry, target);
    try {
      await entry.send('Page.navigateToHistoryEntry', { entryId: entries[next].id });
    } catch (error) {
      if (entry.navigationToken === token) {
        entry.navigationToken = null;
        restoreEntry(entry, previous);
        try {
          await entry.send('Page.navigate', { url: previous.url || 'about:blank' });
        } catch {}
        scheduleHistory(entry);
      }
      throw new Error('打开页面失败：' + (error?.message || '未知错误'));
    }
    if (entry.navigationToken === token) entry.navigationToken = null;
    return true;
  }

  async function pressKey(entry, descriptor) {
    const base = {
      key: descriptor.key,
      code: descriptor.code,
      windowsVirtualKeyCode: descriptor.keyCode,
      nativeVirtualKeyCode: descriptor.keyCode,
    };
    await entry.send('Input.dispatchKeyEvent', {
      type: descriptor.text ? 'keyDown' : 'rawKeyDown',
      ...base,
      ...(descriptor.text ? { text: descriptor.text, unmodifiedText: descriptor.text } : {}),
    });
    if (descriptor.text) {
      await entry.send('Input.dispatchKeyEvent', {
        type: 'char',
        ...base,
        text: descriptor.text,
        unmodifiedText: descriptor.text,
      });
    }
    await entry.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  async function start(key) {
    const executable = chromePath();
    if (!executable) throw new Error('未找到 Chrome 或 Chromium');
    if (sessions.size + starting.size >= 8) throw new Error('已达到打开的浏览器会话上限');
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cortex-browser-'));
    const entry = {
      url: '',
      action: '',
      origin: '',
      public: false,
      manual: false,
      canGoBack: false,
      canGoForward: false,
      touched: Date.now(),
    };
    const proxy = createProxy(() => {
      if (entry.public) return { kind: 'public' };
      if (entry.origin) return { kind: 'local', origin: entry.origin };
      return { kind: 'none' };
    });
    let child;
    const cleanup = () => {
      if (sessions.get(key) === entry) sessions.delete(key);
      proxy.close();
      void fs.rm(directory, { recursive: true, force: true }).catch(() => {});
    };
    try {
      const proxyPort = await proxy.listen();
      child = spawn(executable, [
        '--headless=new', '--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check',
        '--disable-background-networking', '--disable-sync', '--disable-extensions', '--disable-quic',
        '--dns-prefetch-disable',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
        '--proxy-server=http://127.0.0.1:' + proxyPort,
        '--proxy-bypass-list=<-loopback>',
        '--user-data-dir=' + directory,
        'about:blank',
      ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
      child.once('exit', cleanup);
      const send = connectPipe(child, (message) => {
        if (message.method === 'Page.frameNavigated') {
          const url = message.params?.frame?.url;
          if (message.params?.frame && !message.params.frame.parentId) {
            if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
              entry.url = url;
              scheduleHistory(entry);
            } else if (url === 'about:blank') {
              entry.url = '';
              scheduleHistory(entry);
            }
          }
        } else if (message.method === 'Page.navigatedWithinDocument') {
          const url = message.params?.url;
          if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
            entry.url = url;
            scheduleHistory(entry);
          }
        } else if (message.method === 'Page.loadEventFired') {
          scheduleHistory(entry);
        }
      });
      await send('Browser.setDownloadBehavior', { behavior: 'deny' });
      const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      entry.send = (method, params) => send(method, params, sessionId);
      entry.stop = () => {
        if (entry.stopped) return;
        entry.stopped = true;
        proxy.close();
        child.kill();
      };
      await entry.send('Page.enable');
      await entry.send('Emulation.setDeviceMetricsOverride', { ...view, deviceScaleFactor: 1, mobile: false });
      sessions.set(key, entry);
      return entry;
    } catch (error) {
      if (child) child.kill();
      cleanup();
      throw error;
    }
  }

  async function getStarted(key) {
    if (sessions.has(key)) return sessions.get(key);
    if (!starting.has(key)) {
      const pending = start(key).finally(() => starting.delete(key));
      starting.set(key, pending);
    }
    return starting.get(key);
  }

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of sessions) {
      if (now - entry.touched > idleTimeMs) {
        sessions.delete(key);
        entry.stop();
      }
    }
  }, 30000);
  sweep.unref();

  function status(context) {
    const entry = sessions.get(keyFor(context));
    assertAgentAccess(context, entry);
    if (entry) entry.touched = Date.now();
    return publicState(entry);
  }

  async function frame(context) {
    const entry = sessions.get(keyFor(context));
    assertAgentAccess(context, entry);
    if (!entry) return null;
    entry.touched = Date.now();
    if (entry.frameRequest) return entry.frameRequest;
    entry.frameRequest = entry.send('Page.captureScreenshot', { format: 'jpeg', quality: 72, fromSurface: true })
      .then(({ data }) => Buffer.from(data, 'base64'))
      .finally(() => { entry.frameRequest = null; });
    return entry.frameRequest;
  }

  async function action(context, body) {
    if (!body || typeof body !== 'object') throw new Error('未知的浏览器操作');
    const key = keyFor(context);
    const existing = sessions.get(key);
    assertAgentAccess(context, existing);
    if (context.agent && existing?.manual && body.action !== 'inspect') {
      throw new Error('页面处于手动控制中');
    }

    if (body.action === 'stop') {
      const entry = await starting.get(key)?.catch(() => null) || sessions.get(key);
      if (entry) {
        sessions.delete(key);
        entry.stop();
      }
      return publicState(null);
    }

    // Validate before starting a browser so an invalid URL never leaves a
    // half-started session behind. Public navigation is only reachable from an
    // interactive manual tab; the default agent browser stays local-only.
    let target = null;
    if (body.action === 'navigate') {
      target = context.browserTabId
        ? validateManualPage(body.url, corePort)
        : { kind: 'local', url: validateLocalPage(body.url, corePort) };
    }

    const entry = target ? await getStarted(key) : sessions.get(key);
    if (!entry) throw new Error('请先打开本地页面');
    entry.touched = Date.now();

    if (target) {
      await navigateEntry(entry, target);
    } else if (body.action === 'inspect') {
      const { result } = await entry.send('Runtime.evaluate', {
        expression: '({ title: document.title, url: location.href, text: (document.body?.innerText || "").slice(0, 4500) })',
        returnByValue: true,
      });
      return { ...publicState(entry), page: result?.value };
    } else if (body.action === 'click') {
      if (typeof body.selector === 'string' && body.selector.length > 0 && body.selector.length <= 240) {
        const expression = '(() => { const el = document.querySelector(' +
          JSON.stringify(body.selector) + '); if (!el) return false; el.click(); return true; })()';
        const { result } = await entry.send('Runtime.evaluate', { expression, returnByValue: true });
        if (!result?.value) throw new Error('页面中未找到可点击的元素');
      } else {
        const x = Number(body.x);
        const y = Number(body.y);
        if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x >= view.width || y < 0 || y >= view.height) {
          throw new Error('点击位置不在页面内');
        }
        await entry.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
        await entry.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
      }
      entry.action = '点击页面';
    } else if (body.action === 'scroll') {
      const deltaY = Math.max(-1500, Math.min(1500, Number(body.deltaY) || 0));
      await entry.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 500, y: 350, deltaX: 0, deltaY });
      entry.action = '滚动页面';
    } else if (body.action === 'type') {
      if (typeof body.text !== 'string') throw new Error('请输入要键入的文字');
      if (body.text.length > MAX_TYPE_LENGTH) throw new Error('键入文字不能超过 2000 个字符');
      if (body.text) await entry.send('Input.insertText', { text: body.text });
      entry.action = '键入文字';
    } else if (body.action === 'key') {
      const descriptor = keyboardKeys.get(typeof body.key === 'string' ? body.key : '');
      if (!descriptor) throw new Error('不支持的按键');
      await pressKey(entry, descriptor);
      entry.action = '按键';
    } else if (body.action === 'back' || body.action === 'forward') {
      if (await moveHistory(context, entry, body.action)) {
        entry.action = body.action === 'back' ? '返回上一页' : '前进下一页';
      }
    } else if (body.action === 'reload') {
      await entry.send('Page.reload', { ignoreCache: false });
      entry.action = '刷新页面';
    } else if (body.action === 'control') {
      if (context.agent) throw new Error('页面控制权由用户切换');
      entry.manual = body.manual === true;
    } else if (body.action === 'snapshot') {
      const data = await frame(context);
      // Screenshots stay under the original conversation/session id even when
      // the browser process belongs to a separate manual tab scope.
      const directory = path.join(context.profile.stateDir, 'workbench-screenshots', context.sessionId);
      const id = randomUUID();
      writeScopedFile(path.join(directory, id + '.jpg'), data, context.profile, { label: 'browser screenshot' });
      return { ...publicState(entry), screenshot: id };
    } else {
      throw new Error('未知的浏览器操作');
    }
    await updateHistory(entry);
    return publicState(entry);
  }

  const screenshotRoot = (context) => path.join(context.profile.stateDir, 'workbench-screenshots', context.sessionId);
  async function screenshots(context) {
    try {
      const directory = screenshotRoot(context);
      const entries = await fs.readdir(directory, { withFileTypes: true });
      const saves = await Promise.all(entries
        .filter((entry) => entry.isFile() && /^[a-f0-9-]{36}\.jpg$/.test(entry.name))
        .map(async ({ name }) => ({ name, mtime: (await fs.stat(path.join(directory, name)).catch(() => null))?.mtimeMs ?? 0 })));
      return saves.sort((a, b) => b.mtime - a.mtime).slice(0, 40).map(({ name }) => name.slice(0, -4));
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }
  async function screenshot(context, id) {
    if (!/^[a-f0-9-]{36}$/.test(id)) return null;
    try { return await fs.readFile(path.join(screenshotRoot(context), id + '.jpg')); }
    catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }
  function close() {
    clearInterval(sweep);
    for (const entry of sessions.values()) entry.stop();
    sessions.clear();
  }
  return { status, action, frame, screenshots, screenshot, close };
}
