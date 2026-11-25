import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { readJsonState, writeJsonState, restoreJsonState } from '../server/json-state-io.mjs';
import { createRunStore } from '../server/run-store.mjs';

const cases = [
  ['runs', x => !!x && !Array.isArray(x) && Array.isArray(x.runs), { runs: [{ id: 'r', action: { effect: 'unknown' }, verificationActions: [{ state: 'unknown' }] }], extra: true }, { runs: [] }],
  ['conversations', x => !!x && !Array.isArray(x) && Array.isArray(x.sessions), { sessions: [{ id: 'bot-1', messages: [{ id: 'm' }] }], deletedSessions: { old: 1 }, deletedProjects: { project: 1 } }, { sessions: [], activeSessionId: null }],
  ['session-map', x => !!x && typeof x === 'object' && !Array.isArray(x), { 'profile:alias': 'session', alias: 'session' }, {}],
];
const injected = (operation, predicate = () => true) => new Proxy(fs, { get(target, key) {
  if (key === operation) return (...args) => { if (predicate(...args)) throw Object.assign(new Error('injected failure'), { code: 'EACCES' }); return target[key](...args); };
  return target[key];
} });
for (const [name, validate, value, initial] of cases) {
  test(`${name}: missing, invalid, failed IO, interruption and restore`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-f05-'));
    const file = path.join(dir, `${name}.json`);
    const opts = { validate, initial: () => initial };
    assert.deepEqual(readJsonState(file, opts), initial);
    writeJsonState(file, value, opts);
    assert.deepEqual(readJsonState(file, opts), value);
    writeJsonState(file, value, opts);
    const original = fs.readFileSync(file, 'utf8');
    const backup = fs.readFileSync(`${file}.bak`, 'utf8');
    assert.throws(() => readJsonState(file, { ...opts, io: injected('readFileSync') }), { code: 'JSON_STATE_READ_FAILED' });
    assert.throws(() => writeJsonState(file, value, { ...opts, io: injected('readFileSync') }), { code: 'JSON_STATE_READ_FAILED' });
    assert.throws(() => writeJsonState(file, value, { ...opts, io: injected('renameSync', (_from, to) => to === file) }), { code: 'JSON_STATE_WRITE_FAILED' });
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    assert.equal(fs.readFileSync(`${file}.bak`, 'utf8'), backup);
    assert.throws(() => writeJsonState(file, value, { ...opts, io: injected('writeFileSync') }), { code: 'JSON_STATE_WRITE_FAILED' });
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    fs.writeFileSync(file, '{broken');
    assert.throws(() => readJsonState(file, opts), { code: 'JSON_STATE_CORRUPT' });
    assert.throws(() => writeJsonState(file, value, opts), { code: 'JSON_STATE_CORRUPT' });
    assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
    assert.equal(fs.readFileSync(`${file}.bak`, 'utf8'), backup);
    const restored = restoreJsonState(file, opts);
    assert.equal(fs.readFileSync(restored.preservedPath, 'utf8'), '{broken');
    assert.deepEqual(readJsonState(file, opts), value);
    fs.writeFileSync(file, '[]');
    assert.throws(() => readJsonState(file, opts), { code: 'JSON_STATE_INVALID' });
    assert.throws(() => writeJsonState(file, value, opts), { code: 'JSON_STATE_INVALID' });
    assert.equal(fs.readFileSync(file, 'utf8'), '[]');
    assert.equal(fs.readFileSync(`${file}.bak`, 'utf8'), backup);
  });
}
test('run store preserves fields and refuses to overwrite corrupt file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-f05-runs-'));
  const store = createRunStore(dir);
  const value = cases[0][2];
  store.saveRuns(value);
  assert.deepEqual(store.loadRuns(), value);
  fs.writeFileSync(path.join(dir, 'runs.json'), '{bad');
  assert.throws(() => store.saveRuns({ runs: [] }), { code: 'JSON_STATE_CORRUPT' });
  assert.equal(fs.readFileSync(path.join(dir, 'runs.json'), 'utf8'), '{bad');
});

test('process exit before commit leaves original and valid backup', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-f05-interrupt-'));
  const file = path.join(dir, 'runs.json');
  const validate = cases[0][1];
  const first = { runs: [{ id: 'old' }] };
  writeJsonState(file, first, { validate });
  const moduleUrl = pathToFileURL(path.resolve('server/json-state-io.mjs')).href;
  const source = `import fs from 'node:fs'; import { writeJsonState } from ${JSON.stringify(moduleUrl)};
    const io = new Proxy(fs, { get(t, k) { if (k === 'renameSync') return (from, to) => {
      if (to === process.argv[1]) process.exit(77); return t.renameSync(from, to); }; return t[k]; } });
    writeJsonState(process.argv[1], { runs: [{ id: 'new' }] }, { validate: x => !!x && Array.isArray(x.runs), io });`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', source, file], { env: { ...process.env, HOME: dir } });
  assert.equal(child.status, 77);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), first);
  assert.deepEqual(JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8')), first);
  assert.ok(fs.readdirSync(dir).some(name => name.endsWith('.tmp')));
  writeJsonState(file, { runs: [{ id: 'later' }] }, { validate });
  assert.deepEqual(JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8')), first);
});

test('recovery CLI diagnoses and restores without discarding damaged bytes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-f05-cli-'));
  const file = path.join(dir, 'runs.json');
  const opts = { validate: cases[0][1] };
  writeJsonState(file, { runs: [{ id: 'old' }] }, opts);
  writeJsonState(file, { runs: [{ id: 'new' }] }, opts);
  fs.writeFileSync(file, '{damaged');
  const run = action => spawnSync(process.execPath, ['scripts/f05-recover-json.mjs', action, 'runs', file], { encoding: 'utf8', env: { ...process.env, HOME: dir } });
  const inspect = run('inspect');
  assert.equal(inspect.status, 1);
  assert.match(inspect.stdout, /JSON_STATE_CORRUPT/);
  assert.match(inspect.stdout, /\.bak: valid/);
  const restore = run('restore');
  assert.equal(restore.status, 0);
  const result = JSON.parse(restore.stdout);
  assert.equal(fs.readFileSync(result.preservedPath, 'utf8'), '{damaged');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { runs: [{ id: 'old' }] });
});

test('session search reports a corrupt session map instead of indexing an empty map', async () => {
  const { createSessionSearch } = await import('../server/session-search.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-f05-search-'));
  const conversationsPath = path.join(dir, 'conversations.json');
  fs.writeFileSync(conversationsPath, JSON.stringify({ sessions: [] }));
  fs.writeFileSync(path.join(dir, 'session-map.json'), '{bad');
  const search = createSessionSearch({ dbPath: ':memory:', conversationsPath, sessionsDir: dir });
  const result = search.indexAll();
  assert.equal(result.success, false);
  assert.equal(result.error.code, 'JSON_STATE_CORRUPT');
  search.close();
});
