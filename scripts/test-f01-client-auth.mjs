import assert from 'node:assert/strict';
import test from 'node:test';
import { loadRuntime } from './live-transport-harness.mjs';

// Use the production coreAuth module and Vite-equivalent TypeScript loader;
// only the browser prompt and transport are synthetic.
await loadRuntime();
const { coreFetch, registerCoreTarget } = await import('../src/lib/coreAuth.ts');
const initialFetch = globalThis.fetch;
const initialPrompt = window.prompt;

test('unregistered media cannot request or transmit a host credential', async () => {
  let prompts = 0, requests = 0;
  window.prompt = () => { prompts++; return 'a'.repeat(64); };
  globalThis.fetch = async () => { requests++; return new Response('unexpected'); };
  try {
    await assert.rejects(coreFetch('https://unregistered-f01.example/media.png'), /尚未配置/);
    assert.equal(prompts, 0);
    assert.equal(requests, 0);
  } finally { globalThis.fetch = initialFetch; window.prompt = initialPrompt; }
});

test('registered targets hold separate credentials and never forward them in URLs', async () => {
  const a = 'https://f01-first.example', b = 'https://f01-second.example';
  const values = ['a'.repeat(64), 'b'.repeat(64)], prompts = [], requests = [];
  registerCoreTarget(a); registerCoreTarget(b);
  window.prompt = message => { prompts.push(message); return values.shift(); };
  globalThis.fetch = async (input, init) => { requests.push({ url: String(input), secret: new Headers(init.headers).get('X-Cortex-UI-Secret'), redirect: init.redirect }); return new Response('ok'); };
  try {
    await coreFetch(`${a}/media`); await coreFetch(`${b}/media`); await coreFetch(`${a}/again`);
    await assert.rejects(coreFetch('https://unregistered-f01-cdn.example/image.png'), /尚未配置/);
    assert.equal(prompts.length, 2);
    assert.equal(requests.length, 3, 'an unregistered media URL is not fetched even with cached credentials');
    assert.deepEqual(requests.map(r => r.secret), ['a'.repeat(64), 'b'.repeat(64), 'a'.repeat(64)]);
    for (const req of requests) { assert.equal(req.redirect, 'error'); assert.ok(!req.url.includes(req.secret)); }
  } finally { globalThis.fetch = initialFetch; window.prompt = initialPrompt; }
});

test('401 does not replay a write, but the next explicit request asks for fresh identity', async () => {
  const target = 'https://f01-refresh.example';
  registerCoreTarget(target);
  const values = ['c'.repeat(64), 'd'.repeat(64)], requests = [];
  let prompts = 0;
  window.prompt = () => { prompts++; return values.shift(); };
  globalThis.fetch = async (input, init) => {
    requests.push({ secret: new Headers(init.headers).get('X-Cortex-UI-Secret'), method: init.method, body: init.body, redirect: init.redirect });
    return requests.length === 1 ? new Response(JSON.stringify({ code: 'HOST_AUTH_REQUIRED' }), { status: 401, headers: { 'Content-Type': 'application/json' } }) : new Response('{}');
  };
  try {
    const first = await coreFetch(`${target}/write`, { method: 'POST', body: 'fixture' });
    assert.equal(first.status, 401); assert.equal(requests.length, 1, 'side effecting request must not be replayed');
    assert.equal(prompts, 1);
    await coreFetch(`${target}/write`, { method: 'POST', body: 'fixture-next' });
    assert.equal(requests.length, 2); assert.equal(prompts, 2);
    assert.deepEqual(requests.map(r => r.secret), ['c'.repeat(64), 'd'.repeat(64)]);
    assert.deepEqual(requests.map(r => r.body), ['fixture', 'fixture-next']);
    assert.ok(requests.every(r => r.method === 'POST' && r.redirect === 'error'));
  } finally { globalThis.fetch = initialFetch; window.prompt = initialPrompt; }
});

test('redirect is rejected and cleartext remote origins cannot receive credentials', async () => {
  const https = 'https://f01-redirect.example', http = 'http://f01-insecure.example';
  registerCoreTarget(https); registerCoreTarget(http);
  let prompts = 0, requests = 0;
  window.prompt = () => { prompts++; return 'e'.repeat(64); };
  globalThis.fetch = async (_input, init) => { requests++; assert.equal(init.redirect, 'error'); throw new TypeError('synthetic redirect rejected'); };
  try {
    await assert.rejects(coreFetch(`${https}/media`), /redirect rejected/);
    assert.equal(requests, 1); assert.equal(prompts, 1);
    await assert.rejects(coreFetch(`${http}/media`), /HTTPS\/WSS/);
    assert.equal(requests, 1); assert.equal(prompts, 1, 'insecure target must be rejected before prompt');
  } finally { globalThis.fetch = initialFetch; window.prompt = initialPrompt; }
});
