import test from 'node:test';
import assert from 'node:assert/strict';
import { createTurnTickets } from '../server/tool-turn-tickets.mjs';
import { mkdtempSync, mkdirSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'cortex-f03-ticket-')));
const other = path.join(root, 'other'); mkdirSync(other);
let clock = 1000;
const scope = { turnId: 'turn-a', profileId: 'default', sessionId: 's1', cwd: root };
const call = { turnId: 'turn-a', toolCallId: 'id1', cwd: root, command: 'pnpm test' };
function ready() { const tickets = createTurnTickets({ ttlMs: 100, now: () => clock }); tickets.activate(scope); return tickets; }

test('matching approval is one-shot and carries approved network only', () => {
  const tickets = ready(); tickets.issue({ ...call, network: 'approved' });
  assert.throws(() => tickets.issue({ ...call, command: 'changed', network: 'approved' }));
  assert.equal(tickets.consume(call), 'approved'); assert.throws(() => tickets.consume(call));
});
test('reused ID with modified command or cwd cannot use approval', () => {
  const tickets = ready(); tickets.issue({ ...call, network: 'approved' });
  assert.throws(() => tickets.consume({ ...call, command: 'pnpm install' })); assert.throws(() => tickets.consume(call));
  tickets.issue({ ...call, network: 'approved' }); assert.throws(() => tickets.consume({ ...call, cwd: other }));
});
test('new turn and timeout revoke old tickets', () => {
  const tickets = ready(); tickets.issue({ ...call, network: 'approved' });
  tickets.activate({ ...scope, turnId: 'turn-b' }); assert.throws(() => tickets.consume(call));
  tickets.activate(scope); tickets.issue({ ...call, network: 'none' }); clock += 100;
  assert.throws(() => tickets.consume(call)); clock = 1000;
});
test('scope or mode mismatch fails closed without returning an approval', () => {
  const tickets = ready(); assert.throws(() => tickets.issue({ ...call, turnId: 'other', network: 'approved' }));
  assert.throws(() => tickets.issue({ ...call, network: 'unknown' })); assert.throws(() => tickets.consume(call));
});

test('sandbox rejects a shell prefix after the original command was approved', async () => {
  const { createToolSandbox } = await import('../server/tool-sandbox-runtime.mjs');
  const cwd = process.cwd();
  const sandbox = createToolSandbox({ version: 1, interactive: false, generation: 'turn-1', profileId: 'default', sessionId: 's1', workspace: cwd, hostHome: cwd, scratch: cwd, nodePath: process.execPath, workerPath: '/tmp/unused', corePort: 8765, initialReadOnly: false });
  sandbox.issue('call-1', 'ls', 'none');
  await assert.rejects(sandbox.shell({ toolCallId: 'call-1', originalCommand: 'ls', command: 'curl example.test\nls', cwd, onData() {} }), /改变了已授权命令/);
  await assert.rejects(sandbox.shell({ toolCallId: 'call-1', originalCommand: 'ls', command: 'ls', cwd, onData() {} }), /授权已失效/);
});
