import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const repo = fileURLToPath(new URL('../', import.meta.url));
const resources = process.env.CORTEX_TEST_RESOURCES;
const runtime = resources ? path.join(resources, 'node') : process.execPath;
const core = resources ? path.join(resources, 'core/cortex-core.mjs') : path.join(repo, 'server/cortex-core.mjs');
const workbenchHeaders = { 'X-Cortex-Workbench': '1', Origin: 'tauri://localhost' };

const fakeEngine = String.raw`
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
const emit = (event) => console.log(JSON.stringify(event));
async function fileEvidence(action, toolCallId, name, toolName) {
  const response = await fetch(process.env.CORTEX_CAPABILITY_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Cortex-Workbench': process.env.CORTEX_CAPABILITY_TOKEN },
    body: JSON.stringify({ tool: 'file_evidence', action, toolCallId, paths: [name], toolName }),
  });
  if (!response.ok) throw new Error('Fixture file evidence request was rejected');
}
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  const request = JSON.parse(line);
  if (request.type !== 'prompt') return;
  emit({ type: 'response', command: 'prompt', id: request.id, success: true });
  emit({ type: 'agent_start' });
  for (const [toolName, name, isError] of [
    ['write', 'made.md', false],
    ['read', 'existing.md', false],
    ['edit', 'failed.md', true],
  ]) {
    const toolCallId = name;
    if (toolName !== 'read') await fileEvidence('before', toolCallId, name, toolName);
    emit({ type: 'tool_execution_start', toolCallId, toolName, args: { path: name } });
    if (toolName === 'write') fs.writeFileSync(path.join(process.cwd(), name), 'real output');
    if (toolName !== 'read') await fileEvidence(isError ? 'abort' : 'after', toolCallId, name, toolName);
    emit({ type: 'tool_execution_end', toolCallId, toolName, isError, result: { content: [] } });
  }
  emit({ type: 'agent_settled' });
});
`;

test('right workbench reads real scoped changes and progress, and emits only successful outputs', { timeout: 18000 }, async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'cortex-workbench-check-'));
  const realHome = await fs.realpath(home);
  const a = path.join(realHome, 'project-a');
  const b = path.join(realHome, 'project-b');
  const engine = path.join(realHome, 'engine.mjs');
  await fs.writeFile(engine, fakeEngine);
  const git = (cwd, args) => execFileSync('git', args, {
    cwd, env: { HOME: realHome, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' }, stdio: 'ignore',
  });
  for (const directory of [a, b]) {
    await fs.mkdir(directory);
    git(directory, ['init', '-q', '-b', path.basename(directory)]);
    await fs.writeFile(path.join(directory, 'existing.md'), 'initial');
    git(directory, ['add', 'existing.md']);
    git(directory, ['-c', 'user.email=fixture@example.test', '-c', 'user.name=Fixture', 'commit', '-qm', 'initial']);
  }
  git(a, ['mv', 'existing.md', 'renamed file.md']);
  await fs.writeFile(path.join(a, 'new file.txt'), 'real change');

  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  const base = 'http://127.0.0.1:' + port;
  const child = spawn(runtime, [core], {
    cwd: a,
    env: {
      HOME: realHome, PATH: process.env.PATH, CORTEX_PORT: String(port), CORTEX_WORKSPACE: a,
      CORTEX_ENGINE_ENTRY: engine, CORTEX_NODE_BIN: runtime, CORTEX_KANBAN_AUTOSTART: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => { output = (output + data).slice(-4000); });
  let ws;

  async function api(resource, params = {}, options = {}) {
    const url = new URL(resource, base);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    const response = await fetch(url, { headers: workbenchHeaders, ...options });
    const data = await response.json();
    return { status: response.status, data };
  }
  async function wait(read) {
    for (let n = 0; n < 150; n++) {
      try { const value = await read(); if (value) return value; } catch {}
      await delay(30);
    }
    throw new Error('Core did not respond\n' + output);
  }
  const context = (params) => api('/api/workbench/context', { profile: 'default', sessionId: 's1', ...params });

  try {
    const health = await wait(async () => (await api('/health')).data);
    assert.equal(health.workbenchProtocol, 1);
    const rejected = await api('/api/workbench/context', { sessionId: 's1' }, { headers: { Origin: 'tauri://localhost' } });
    assert.equal(rejected.status, 403);
    assert.equal((await context({ workspacePath: '/missing-workbench-fixture' })).status, 400);
    assert.equal((await api('/api/workbench/context')).status, 400);

    const aView = await context({ workspacePath: a, projectId: 'team-a' });
    assert.equal(aView.status, 200, JSON.stringify(aView.data));
    assert.equal(aView.data.rootDir, a);
    assert.equal(aView.data.gitBranch, 'project-a');
    assert.deepEqual(aView.data.modifiedFiles.sort(), ['new file.txt', 'renamed file.md']);
    const bView = await context({ workspacePath: b, projectId: 'team-b' });
    assert.equal(bView.data.modifiedCount, 0);
    assert.equal(bView.data.gitAvailable, true);
    const sub = path.join(a, 'subfolder');
    await fs.mkdir(sub);
    await fs.writeFile(path.join(sub, 'inside.txt'), 'scoped change');
    const subView = await context({ workspacePath: sub });
    assert.deepEqual(subView.data.modifiedFiles, ['inside.txt']);
    const scratch = await context({});
    assert.equal(scratch.data.rootDir, path.join(realHome, '.cortex/work/s1'));
    assert.equal(scratch.data.gitAvailable, false);

    const profileResult = await api('/api/profiles', {}, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'writer' }),
    });
    assert.equal(profileResult.status, 200);
    const { profile } = (await api('/api/profiles/writer')).data;
    const progressDir = path.join(profile.stateDir, 'projects');
    await fs.mkdir(progressDir, { recursive: true });
    const progressKey = createHash('sha1').update(a + '::team-a').digest('hex').slice(0, 16);
    await fs.writeFile(path.join(progressDir, progressKey + '.md'), 'real writer progress');
    assert.equal((await context({ profile: 'writer', workspacePath: a, projectId: 'team-a' })).data.progress, 'real writer progress');
    assert.equal((await context({ profile: 'writer', workspacePath: a, projectId: 'team-b' })).data.progress, '');
    assert.equal((await context({ workspacePath: a, projectId: 'team-a' })).data.progress, '');

    ws = new WebSocket(base.replace('http:', 'ws:') + '/agent');
    const events = [];
    ws.addEventListener('message', (event) => events.push(JSON.parse(event.data)));
    await wait(() => events.find((event) => event.type === 'session_init'));
    ws.send(JSON.stringify({
      type: 'prompt', profile: 'writer', sessionId: 's1', runId: 'workbench-output', workspacePath: a,
      projectId: 'team-a', prompt: 'Create an ordinary test file', model: { provider: 'fixture', modelId: 'fixture' },
    }));
    await wait(() => events.find((event) => event.type === 'done'));
    assert.deepEqual(events.filter((event) => event.type === 'artifact_update').map((event) => event.artifact), [
      { name: 'made.md', path: path.join(a, 'made.md'), rootDir: a, type: 'code', purpose: 'deliverable' },
    ]);
    assert.deepEqual(events.filter((event) => event.type === 'turn_file_report'), [
      { runId: 'workbench-output', type: 'turn_file_report', rootDir: a,
        changes: [{ path: 'made.md', kind: 'added', additions: 1, deletions: 0 }] },
    ]);
  } finally {
    ws?.close();
    if (child.exitCode === null) {
      const finished = once(child, 'exit');
      child.kill();
      await finished;
    }
    await fs.rm(home, { recursive: true, force: true });
  }
});
