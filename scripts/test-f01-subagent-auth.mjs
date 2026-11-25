#!/usr/bin/env node
// Tests the real subagent extension with a synthetic Core and fake engine.
import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import registerSubagent from '../server/extensions/cortex-subagent.js';

const home = await fs.mkdtemp(path.join(os.tmpdir(), 'cortex-f01-subagent-'));
const engine = path.join(home, 'fake-engine.mjs');
const envCapture = path.join(home, 'child-env.json');
await fs.writeFile(engine, `import fs from 'node:fs';\nprocess.stdin.once('data', () => {\nfs.writeFileSync(process.env.F01_CAPTURE, JSON.stringify({ token: process.env.CORTEX_INTERNAL_TOOL_TOKEN, host: process.env.CORTEX_WORKBENCH_UI_SECRET, capability: process.env.CORTEX_CAPABILITY_TOKEN, kanban: process.env.CORTEX_KANBAN_CLAIM_LOCK, kanbanTask: process.env.CORTEX_KANBAN_TASK, boundary: process.env.CORTEX_TURN_BOUNDARY }));\nprocess.stdout.write(JSON.stringify({type:'message_end', message:{role:'assistant',content:[{type:'text',text:'done'}]}})+'\\n');\nprocess.stdout.write(JSON.stringify({type:'agent_settled'})+'\\n');\n});\n`);
let deny = false;
const issues = [];
const revocations = [];
const server = http.createServer(async (req, res) => {
  let text = '';
  for await (const chunk of req) text += chunk;
  if (req.url === '/api/internal/subagent-lease') {
    assert.equal(req.headers['x-cortex-tool-token'], 'synthetic-parent-token');
    const body = JSON.parse(text);
    if (body.action === 'issue') {
      issues.push(body);
      if (deny) { res.writeHead(403).end('{}'); return; }
      res.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify({token:'synthetic-child-token'}));
    } else {
      revocations.push(body);
      res.writeHead(200, {'content-type':'application/json'}).end('{}');
    }
    return;
  }
  res.writeHead(200, {'content-type':'application/json'}).end('{}');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const saved = {};
const assigned = {
  CORTEX_BRIDGE_URL: `http://127.0.0.1:${server.address().port}`,
  CORTEX_INTERNAL_TOOL_TOKEN: 'synthetic-parent-token',
  CORTEX_WORKBENCH_UI_SECRET: 'synthetic-host-secret',
  CORTEX_CAPABILITY_TOKEN: 'synthetic-capability',
  CORTEX_TURN_BOUNDARY: JSON.stringify({ toolMode: 'read_only' }),
  CORTEX_KANBAN_CLAIM_LOCK: 'synthetic-kanban-claim',
  CORTEX_KANBAN_TASK: 'synthetic-kanban-task',
  CORTEX_SESSION_SOURCE: 'kanban',
  CORTEX_ENGINE_ENTRY: engine,
  CORTEX_NODE_BIN: process.execPath,
  CORTEX_SUBAGENT_STATE_DIR: home,
  CORTEX_STATE_DIR: home,
  CORTEX_SESSION_ID: 'f01-session',
  CORTEX_PROFILE: 'default',
  F01_CAPTURE: envCapture,
};
for (const [key, value] of Object.entries(assigned)) { saved[key] = process.env[key]; process.env[key] = value; }
let tool;
registerSubagent({registerTool(value) { if (value.name === 'subagent') tool = value; }});
const ctx = { cwd: home, model: {provider:'fake',id:'fake'}, sessionManager: {getSessionId: () => 'f01-session'} };
async function waitFor(predicate) {
  for (let i = 0; i < 100 && !predicate(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(predicate(), 'timed out waiting for synthetic Core request');
}

test('real extension replaces parent credentials and revokes child token', async () => {
  const result = await tool.execute('test', {agent:'worker',task:'synthetic task'}, undefined, undefined, ctx);
  assert.ok(result.details.results.some((entry) => entry.status === 'completed'));
  const captured = JSON.parse(await fs.readFile(envCapture, 'utf8'));
  assert.equal(captured.token, 'synthetic-child-token');
  assert.notEqual(captured.token, process.env.CORTEX_INTERNAL_TOOL_TOKEN);
  assert.equal(captured.host, undefined);
  assert.equal(captured.capability, undefined);
  assert.equal(captured.kanban, undefined);
  assert.equal(captured.kanbanTask, undefined);
  assert.deepEqual(JSON.parse(captured.boundary), { toolMode: 'read_only' });
  assert.equal(issues[0].attempt, 1);
  assert.equal(issues[0].cwd, home);
  assert.ok(issues[0].taskId);
  await waitFor(() => revocations.length === 1);
  assert.equal(revocations[0].token, 'synthetic-child-token');
});

test('lease failure stops before starting a child', async () => {
  await fs.unlink(envCapture);
  deny = true;
  const result = await tool.execute('test2', {agent:'worker',task:'another synthetic task'}, undefined, undefined, ctx);
  assert.match(JSON.stringify(result), /authorization unavailable/);
  await assert.rejects(fs.stat(envCapture), {code:'ENOENT'});
  assert.equal(revocations.length, 1);
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : process.env[key] = value;
});
