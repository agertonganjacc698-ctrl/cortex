import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const resources = process.env.CORTEX_TEST_RESOURCES;
const realEngine = Boolean(resources && process.env.CORTEX_TEST_REAL_ENGINE);
const runtime = resources ? path.join(resources, 'node') : process.execPath;
const core = resources ? path.join(resources, 'core/cortex-core.mjs') : path.join(root, 'server/cortex-core.mjs');
const fakeEngine = `
import { createInterface } from 'node:readline';
for await (const line of createInterface({ input: process.stdin })) {
  const event = JSON.parse(line);
  if (event.type !== 'prompt') continue;
  if (!process.argv.includes('--no-session') || !process.argv.includes('--no-tools')) process.exit(12);
  console.log(JSON.stringify({type:'message_update',assistantMessageEvent:{type:'thinking_delta',delta:'private reasoning fixture'}}));
  const value = event.message.includes('如何阅读') && event.message.includes('只是主对话的上下文')
    ? '收到主对话上下文' : '普通侧聊回复';
  console.log(JSON.stringify({type:'message_update',assistantMessageEvent:{type:'text_delta',delta:value}}));
  console.log(JSON.stringify({type:'agent_settled'}));
}
`;

test('workspace search, project pages and streaming side chats honor the selected workspace and Profile', { timeout: 25000 }, async () => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cortex-workbench-surface-')));
  const directory = path.join(home, 'project-a');
  const other = path.join(home, 'project-b');
  const engine = path.join(home, 'engine.mjs');
  await Promise.all([fs.mkdir(directory), fs.mkdir(other), fs.writeFile(engine, fakeEngine)]);
  await fs.writeFile(path.join(directory, 'Quick plan.md'), 'real file');
  await fs.writeFile(path.join(other, 'not-from-project-a.md'), 'hidden by project scope');
  const modelRequests = [];
  const model = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    modelRequests.push(JSON.parse(Buffer.concat(chunks)));
    const reply = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({
      id: 'side-fixture', object: 'chat.completion.chunk', model: 'test-side',
      created: Math.floor(Date.now() / 1000), choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n');
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    reply({ role: 'assistant', content: '收到主对话上下文' });
    reply({}, 'stop');
    res.end('data: [DONE]\n\n');
  });
  if (realEngine) await new Promise((done) => model.listen(0, '127.0.0.1', done));
  const reservation = net.createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const { port } = reservation.address();
  await new Promise((done) => reservation.close(done));
  const child = spawn(runtime, [core], {
    cwd: directory, env: {
      HOME: home, PATH: process.env.PATH, CORTEX_PORT: String(port), CORTEX_WORKSPACE: directory,
      CORTEX_NODE_BIN: runtime, CORTEX_KANBAN_AUTOSTART: '0',
      CORTEX_ENGINE_ENTRY: realEngine ? path.join(resources, 'core/engine/rpc-entry.js') : engine,
    }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { log = (log + chunk).slice(-5000); });
  const base = 'http://127.0.0.1:' + port;
  const prefix = '/api/workbench/surface';
  const view = { profile: 'default', sessionId: 'main-a', projectId: 'pa', workspacePath: directory };
  function request(route, { query = {}, method = 'GET', body, auth = true } = {}) {
    return fetch(base + route + '?' + new URLSearchParams(query), {
      signal: AbortSignal.timeout(8000), method,
      headers: { Origin: 'tauri://localhost', 'Content-Type': 'application/json', ...(auth ? { 'X-Cortex-Workbench': '1' } : {}) },
      ...(body && { body: JSON.stringify(body) }),
    });
  }

  try {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const health = await (await request('/health')).json();
        if (health.workbenchSurfaceProtocol === 1) break;
      } catch {}
      assert.ok(attempt < 150, 'Core did not initialize\n' + log);
      await delay(35);
    }
    const unknown = await request(prefix + '/files', { query: { ...view, q: 'plan' }, auth: false });
    assert.equal(unknown.status, 403);
    if (realEngine) {
      const { profile } = await (await request('/api/profiles/default')).json();
      await fs.writeFile(path.join(profile.agentDir, 'models.json'), JSON.stringify({ providers: {
        'side-fixture-provider': {
          baseUrl: 'http://127.0.0.1:' + model.address().port + '/v1', api: 'openai-completions', apiKey: 'test-key',
          models: [{ id: 'test-side', name: 'Test side', reasoning: false, input: ['text'], contextWindow: 16384,
            maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
        },
      } }));
    }
    const files = await (await request(prefix + '/files', { query: { ...view, q: 'plan' } })).json();
    assert.deepEqual(files.files.map(({ path }) => path), ['Quick plan.md']);
    const scoped = await (await request(prefix + '/files', { query: { ...view, workspacePath: other, q: 'plan' } })).json();
    assert.deepEqual(scoped.files, []);

    const created = await request(prefix + '/pages', { query: view, method: 'POST', body: { title: '项目计划' } });
    const page = await created.json();
    assert.equal(created.status, 201, JSON.stringify(page));
    const saved = await request(prefix + '/pages', { query: view, method: 'PATCH', body: {
      path: page.path, revision: page.revision, content: '# 可编辑计划\n' } });
    assert.equal(saved.status, 200, await saved.clone().text());
    assert.match(await fs.readFile(path.join(directory, page.path), 'utf8'), /可编辑计划/);
    const stale = await request(prefix + '/pages', { query: view, method: 'PATCH', body: {
      path: page.path, revision: page.revision, content: 'stale tab' } });
    assert.equal(stale.status, 409);

    const thread = { ...view, id: 'one' };
    const streamed = await request(prefix + '/side-chat', { query: thread, method: 'POST', body: {
      prompt: '如何阅读', context: '只是主对话的上下文', ...(realEngine && { model: 'test-side' }),
    } });
    assert.match(streamed.headers.get('content-type'), /ndjson/);
    const events = (await streamed.text()).trim().split('\n').map(JSON.parse);
    assert.ok(events.some((event) => event.type === 'delta' && event.text === '收到主对话上下文'), JSON.stringify(events));
    assert.doesNotMatch(JSON.stringify(events), /private reasoning fixture/);
    if (realEngine) {
      assert.equal(modelRequests.length, 1);
      assert.equal(modelRequests[0].tools?.length || 0, 0);
      assert.match(JSON.stringify(modelRequests[0].messages), /只是主对话的上下文/);
    }
    const cached = await (await request(prefix + '/side-chat', { query: thread })).json();
    assert.deepEqual(cached.messages.map(({ text }) => text), ['如何阅读', '收到主对话上下文']);
    for (const differentScope of [{ id: 'two' }, { sessionId: 'main-b' }, { projectId: 'pb' }, { workspacePath: other }]) {
      const query = { ...thread, ...differentScope };
      assert.deepEqual((await (await request(prefix + '/side-chat', { query })).json()).messages, []);
    }
    await request('/api/profiles', { method: 'POST', body: { id: 'secondary' } });
    const otherProfile = { ...thread, profile: 'secondary' };
    assert.deepEqual((await (await request(prefix + '/side-chat', { query: otherProfile })).json()).messages, []);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const finished = once(child, 'exit');
      child.kill();
      await finished;
    }
    if (model.listening) {
      model.closeAllConnections();
      model.close();
    }
    await fs.rm(home, { recursive: true, force: true });
  }
});
