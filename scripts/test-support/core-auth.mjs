// Explicit host-side transport for tests that start a Core in a synthetic HOME.
// Engine/tool fixtures must use their own scoped leases, not this helper.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const homes = new Map();

function httpOrigin(input) {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.protocol === 'ws:') url.protocol = 'http:';
  if (url.protocol === 'wss:') url.protocol = 'https:';
  return url.origin;
}

export function registerTestCore(baseUrl, syntheticHome) {
  const home = fs.realpathSync(syntheticHome);
  if (home === fs.realpathSync(os.homedir())) throw new Error('Test Core requires a synthetic HOME');
  homes.set(httpOrigin(baseUrl), home);
}

export function testCoreHeaders(input, originalHeaders = {}) {
  const headers = new Headers(originalHeaders);
  const home = homes.get(httpOrigin(input));
  if (!home) throw new Error('Unregistered test Core origin');
  if (!headers.has('X-Cortex-UI-Secret')) {
    const tokenFile = path.join(home, '.cortex', 'runtime', 'workbench-ui.token');
    // Startup probes may run before the Core publishes its token.
    try { headers.set('X-Cortex-UI-Secret', fs.readFileSync(tokenFile, 'utf8').trim()); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return Object.fromEntries(headers);
}

export function testCoreFetch(input, init = {}) {
  return globalThis.fetch(input, { ...init, redirect: 'error', headers: testCoreHeaders(input, init.headers) });
}

export function testCoreWsOptions(url) {
  return { headers: testCoreHeaders(url) };
}
