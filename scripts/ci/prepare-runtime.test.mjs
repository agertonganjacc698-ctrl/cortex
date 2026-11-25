import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { applyDesktopPatch, catalogFiles } from './prepare-runtime.mjs';

function archive(name, type = '0', payload = 'data') {
  const header = Buffer.alloc(512);
  header.write(name, 0);
  header.write(payload.length.toString(8).padStart(11, '0'), 124);
  header.write(type, 156);
  const data = Buffer.alloc(512);
  data.write(payload);
  return gzipSync(Buffer.concat([header, data, Buffer.alloc(1024)]));
}

test('extracts only regular catalog files and rejects traversal, links and empty input', () => {
  const prefix = 'package/dist/providers/data/';
  assert.equal(catalogFiles(archive(`${prefix}test.json`)).get('test.json').toString(), 'data');
  assert.throws(() => catalogFiles(archive(`${prefix}../escape`)), /unsafe/);
  assert.throws(() => catalogFiles(archive(`${prefix}link`, '2')), /unsafe/);
  assert.throws(() => catalogFiles(archive('package/other')), /missing/);
  assert.throws(() => catalogFiles(gzipSync(Buffer.alloc(512))), /missing/);
});

test('refuses the active checkout without an isolated root', () => {
  const env = { ...process.env, CI: 'false' };
  for (const args of [[], ['--root', process.cwd()]]) {
    const result = spawnSync(process.execPath, ['scripts/ci/prepare-runtime.mjs', ...args], { env, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /requires CI=true|isolated checkout/);
  }
});

test('rejects a successful no-op patch command', () => {
  assert.throws(() => applyDesktopPatch('runtime', fileURLToPath(import.meta.url), 'unused.patch', () => {}), /did not produce/);
});
