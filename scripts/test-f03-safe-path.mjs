import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolvePathWithMissingLeaf, isPathWithin } from '../server/safe-path-resolution.mjs';

const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'cortex-f03-helper-')));
const workspace = path.join(base, 'work space');
const outside = path.join(base, 'outside');
mkdirSync(workspace); mkdirSync(outside);
writeFileSync(path.join(workspace, 'existing'), 'fixture');
symlinkSync(outside, path.join(workspace, 'escape'));
symlinkSync(path.join(base, 'missing-target'), path.join(workspace, 'dangling'));
symlinkSync('loop-b', path.join(workspace, 'loop-a'));
symlinkSync('loop-a', path.join(workspace, 'loop-b'));

test('resolves existing and missing workspace descendants', () => {
  assert.equal(resolvePathWithMissingLeaf(path.join(workspace, 'existing')), path.join(workspace, 'existing'));
  const candidate = resolvePathWithMissingLeaf(path.join(workspace, 'missing', 'new.txt'));
  assert.equal(candidate, path.join(workspace, 'missing', 'new.txt'));
  assert.equal(isPathWithin(workspace, candidate), true);
});
test('resolves a nonexistent symlink descendant outside workspace', () => {
  const candidate = resolvePathWithMissingLeaf(path.join(workspace, 'escape', 'new-dir', 'new.txt'));
  assert.equal(candidate, path.join(outside, 'new-dir', 'new.txt'));
  assert.equal(isPathWithin(workspace, candidate), false);
});
test('rejects dangling, looped, and nondirectory ancestors', () => {
  assert.throws(() => resolvePathWithMissingLeaf(path.join(workspace, 'dangling', 'new')));
  assert.throws(() => resolvePathWithMissingLeaf(path.join(workspace, 'loop-a', 'new')));
  assert.throws(() => resolvePathWithMissingLeaf(path.join(workspace, 'existing', 'new')));
});
test('enforces path-component containment and absolute inputs', () => {
  assert.equal(isPathWithin(workspace, workspace), true);
  assert.equal(isPathWithin(workspace, `${workspace}-other/file`), false);
  assert.equal(isPathWithin(workspace, 'relative/file'), false);
  assert.throws(() => resolvePathWithMissingLeaf('relative/file'));
});

test('integrated policy rejects new file below symlinked outside parent', async () => {
  const { classifyPath } = await import('../server/security-policy.mjs');
  const decision = classifyPath({ path: path.join(workspace, 'escape', 'new-file'), cwd: workspace, home: base, activeProfileHome: path.join(base, 'profile'), operation: 'write', mode: 'unattended' });
  assert.equal(decision.action, 'block');
  assert.equal(decision.code, 'WORKSPACE_ESCAPE_UNATTENDED');
});

test('full parity cannot bypass credential or unattended network hard denials', async () => {
  const { default: extension } = await import('../server/extensions/cortex-security.js');
  const names = ['CORTEX_SECURITY_MODULE', 'CORTEX_RUN_APPROVAL_MODE', 'CORTEX_UNATTENDED', 'CORTEX_PROFILE_HOME', 'CORTEX_PURGE_PARITY', 'HOME'];
  const original = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    process.env.CORTEX_SECURITY_MODULE = path.resolve('server/security-policy.mjs');
    process.env.CORTEX_RUN_APPROVAL_MODE = 'full';
    process.env.CORTEX_UNATTENDED = '1';
    process.env.CORTEX_PURGE_PARITY = '1';
    process.env.CORTEX_PROFILE_HOME = path.join(base, 'home', '.cortex');
    process.env.HOME = path.join(base, 'home');
    const handlers = new Map();
    await extension({ registerFlag() {}, getFlag() {}, on(name, callback) { handlers.set(name, callback); } });
    const call = handlers.get('tool_call');
    const ctx = { cwd: workspace, hasUI: false };
    const secret = await call({ toolName: 'read', input: { path: path.join(base, 'home', '.cortex', 'runtime', 'workbench-ui.token') } }, ctx);
    const network = await call({ toolName: 'bash', input: { command: 'curl https://example.invalid' } }, ctx);
    assert.equal(secret?.block, true);
    assert.equal(network?.block, true);
  } finally {
    for (const name of names) original[name] === undefined ? delete process.env[name] : process.env[name] = original[name];
  }
});
