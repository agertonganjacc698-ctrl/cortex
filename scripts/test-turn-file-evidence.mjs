import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createTurnFileEvidence,
  countLineChanges,
  deliverablePurposeForPath,
  deliverableTypeForPath,
  isDeniedWorkspacePath,
  resolveDeliverableFile,
  resolveWorkspaceFile,
  toTurnFileReportEvent,
} from '../server/turn-file-evidence.mjs';

const tempDirs = [];

function makeWorkspace(label = 'workspace') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cortex-${label}-`));
  tempDirs.push(dir);
  return { dir, root: fs.realpathSync(dir) };
}

function writeFixture(root, relativePath, content) {
  const absolute = path.join(root, ...relativePath.split('/'));
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content);
  return absolute;
}

function changeMap(report) {
  assert.ok(report, 'expected a file report');
  return new Map(report.changes.map((change) => [change.path, change]));
}

function observe(tracker, id, paths, mutate, options = {}) {
  const result = tracker.beginObservation({ toolCallId: id, paths, toolName: options.toolName || 'write' });
  if (typeof mutate === 'function') mutate();
  tracker.completeObservation({ toolCallId: id, isError: options.isError === true });
  return result;
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

test('before-to-final counts: add/modify/delete, dedupe repeated writes, skip identical', () => {
  const { root } = makeWorkspace('counts');
  writeFixture(root, 'modify.txt', 'alpha\nbeta\ngamma\n');
  writeFixture(root, 'shrink.txt', 'one\ntwo\nthree\n');
  writeFixture(root, 'delete.txt', 'a\nb\n');
  writeFixture(root, 'repeat.txt', 'start\n');
  writeFixture(root, 'same.txt', 'same\n');

  const tracker = createTurnFileEvidence({ rootDir: root });

  // Addition: 3 -> 4 lines.
  observe(tracker, 'modify-1', ['modify.txt'], () => {
    writeFixture(root, 'modify.txt', 'alpha\nbeta\ngamma\ndelta\n');
  });
  // Pure deletion inside a modified file.
  observe(tracker, 'shrink-1', ['shrink.txt'], () => {
    writeFixture(root, 'shrink.txt', 'one\nthree\n');
  });
  // File deletion.
  observe(tracker, 'delete-1', ['delete.txt'], () => {
    fs.rmSync(path.join(root, 'delete.txt'));
  });
  // Two successful writes to the same path collapse into one net change.
  observe(tracker, 'repeat-1', ['repeat.txt'], () => {
    writeFixture(root, 'repeat.txt', 'start\nextra\n');
  });
  observe(tracker, 'repeat-2', ['repeat.txt'], () => {
    writeFixture(root, 'repeat.txt', 'start\nextra\nmore\n');
  });
  // Identical rewrite is not a change.
  observe(tracker, 'same-1', ['same.txt'], () => {
    writeFixture(root, 'same.txt', 'same\n');
  });

  const report = tracker.finalize();
  assert.equal(report.rootDir, root);
  const changes = changeMap(report);

  assert.equal(report.changes.length, 4);
  assert.deepEqual(changes.get('modify.txt'), {
    path: 'modify.txt', kind: 'modified', additions: 1, deletions: 0,
  });
  assert.deepEqual(changes.get('shrink.txt'), {
    path: 'shrink.txt', kind: 'modified', additions: 0, deletions: 1,
  });
  assert.deepEqual(changes.get('delete.txt'), {
    path: 'delete.txt', kind: 'deleted', additions: 0, deletions: 2,
  });
  assert.deepEqual(changes.get('repeat.txt'), {
    path: 'repeat.txt', kind: 'modified', additions: 2, deletions: 0,
  });
  assert.equal(changes.has('same.txt'), false);

  for (const change of report.changes) {
    assert.equal(path.isAbsolute(change.path), false);
    assert.equal(change.path.includes('\\'), false);
    assert.equal(change.path.includes(root), false);
  }
});

test('new text files are added with bounded counts; empty files count zero', () => {
  const { root } = makeWorkspace('added');
  writeFixture(root, 'empty.txt', '');
  const tracker = createTurnFileEvidence({ rootDir: root });
  observe(tracker, 'empty-1', ['empty.txt'], () => {});
  observe(tracker, 'new-md-1', ['notes/readme.md'], () => {
    writeFixture(root, 'notes/readme.md', '# Title\n\nBody\n');
  });

  const changes = changeMap(tracker.finalize());
  assert.deepEqual(changes.get('notes/readme.md'), {
    path: 'notes/readme.md', kind: 'added', additions: 3, deletions: 0,
  });
  // empty.txt was created before the observation, so before === after.
  assert.equal(changes.has('empty.txt'), false);
});

test('binary files carry binary:true and omit counts', () => {
  const { root } = makeWorkspace('binary');
  const before = Buffer.from([0, 1, 2, 3, 0, 255]);
  const after = Buffer.from([0, 1, 2, 3, 0, 254]);
  writeFixture(root, 'blob.bin', before);
  const tracker = createTurnFileEvidence({ rootDir: root });
  observe(tracker, 'binary-1', ['blob.bin'], () => {
    writeFixture(root, 'blob.bin', after);
  });
  const change = changeMap(tracker.finalize()).get('blob.bin');
  assert.equal(change.kind, 'modified');
  assert.equal(change.binary, true);
  assert.equal(Object.hasOwn(change, 'additions'), false);
  assert.equal(Object.hasOwn(change, 'deletions'), false);
});

test('large text and over-budget LCS omit counts without a binary flag', () => {
  const { root } = makeWorkspace('large');
  writeFixture(root, 'big.txt', `${'line\n'.repeat(80)}`);
  const largeTracker = createTurnFileEvidence({
    rootDir: root, maxTextBytes: 64, maxHashBytes: 4096, maxLcsCells: 1000,
  });
  observe(largeTracker, 'large-1', ['big.txt'], () => {
    writeFixture(root, 'big.txt', `${'line\n'.repeat(81)}`);
  });
  const largeChange = changeMap(largeTracker.finalize()).get('big.txt');
  assert.equal(largeChange.kind, 'modified');
  assert.equal(largeChange.binary, undefined);
  assert.equal(Object.hasOwn(largeChange, 'additions'), false);
  assert.equal(Object.hasOwn(largeChange, 'deletions'), false);

  const smallBefore = Array.from({ length: 12 }, (_, index) => `v${index}`).join('\n') + '\n';
  const smallAfter = Array.from({ length: 13 }, (_, index) => `v${index}`).join('\n') + '\n';
  writeFixture(root, 'budget.txt', smallBefore);
  const budgetTracker = createTurnFileEvidence({
    rootDir: root, maxTextBytes: 4096, maxLcsCells: 100,
  });
  observe(budgetTracker, 'budget-1', ['budget.txt'], () => {
    writeFixture(root, 'budget.txt', smallAfter);
  });
  const budgetChange = changeMap(budgetTracker.finalize()).get('budget.txt');
  assert.equal(budgetChange.kind, 'modified');
  assert.equal(Object.hasOwn(budgetChange, 'additions'), false);
  assert.equal(Object.hasOwn(budgetChange, 'deletions'), false);

  assert.equal(countLineChanges('a\nb\n', 'a\nb\nc\n', 100).additions, 1);
  assert.equal(countLineChanges('a\nb\n', 'a\nb\nc\n', 1), null);
});

test('failed, aborted, and incomplete writes never appear', () => {
  const { root } = makeWorkspace('failed');
  writeFixture(root, 'failed.txt', 'before\n');
  writeFixture(root, 'aborted.txt', 'before\n');
  writeFixture(root, 'pending.txt', 'before\n');
  const tracker = createTurnFileEvidence({ rootDir: root });

  observe(tracker, 'failed-1', ['failed.txt'], () => {
    writeFixture(root, 'failed.txt', 'after\n');
  }, { isError: true });

  tracker.beginObservation({ toolCallId: 'aborted-1', paths: ['aborted.txt'], toolName: 'edit' });
  writeFixture(root, 'aborted.txt', 'after\n');
  tracker.abortObservation({ toolCallId: 'aborted-1' });

  tracker.beginObservation({ toolCallId: 'pending-1', paths: ['pending.txt'], toolName: 'write' });
  writeFixture(root, 'pending.txt', 'after\n');

  const report = tracker.finalize();
  assert.equal(report, null);
  assert.equal(tracker.finalize(), null, 'finalize is idempotent');
});

test('out-of-root, symlink, and directory paths are rejected', () => {
  const { dir: outsideDir, root: outsideRoot } = makeWorkspace('outside');
  const outsideFile = path.join(outsideRoot, 'outside.txt');
  fs.writeFileSync(outsideFile, 'outside\n');
  const { root } = makeWorkspace('paths');
  writeFixture(root, 'inside.txt', 'one\n');
  writeFixture(root, 'target.txt', 'target\n');
  writeFixture(root, 'sub/nested.md', 'nested\n');
  writeFixture(root, 'folder/child.txt', 'child\n');

  fs.symlinkSync(outsideFile, path.join(root, 'link-out.txt'));
  fs.symlinkSync(path.join(root, 'target.txt'), path.join(root, 'link-in.txt'));

  assert.throws(() => resolveWorkspaceFile(root, '../outside.txt'), { code: 'OUTSIDE_ROOT' });
  assert.throws(() => resolveWorkspaceFile(root, outsideFile), { code: 'OUTSIDE_ROOT' });
  assert.throws(() => resolveWorkspaceFile(root, 'link-out.txt'), { code: 'SYMLINK_PATH' });
  assert.throws(() => resolveWorkspaceFile(root, 'link-in.txt'), { code: 'SYMLINK_PATH' });
  assert.throws(() => resolveWorkspaceFile(root, 'folder'), { code: 'NOT_A_FILE' });

  const tracker = createTurnFileEvidence({ rootDir: root });
  const before = tracker.beginObservation({
    toolCallId: 'mixed-1',
    paths: ['../outside.txt', outsideFile, 'link-out.txt', 'folder', 'sub\\nested.md'],
    toolName: 'write',
  });
  assert.equal(before.observed, 1, 'only the valid portable path is observed');
  writeFixture(root, 'sub/nested.md', 'nested changed\n');
  tracker.completeObservation({ toolCallId: 'mixed-1', isError: false });

  const change = changeMap(tracker.finalize()).get('sub/nested.md');
  assert.equal(change.kind, 'modified');
  assert.equal(change.additions, 1);
  assert.equal(change.deletions, 1);

  // The outside directory is untouched by evidence snapshots.
  assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'outside\n');
  assert.ok(fs.existsSync(outsideDir));
});

test('internal and secret paths are rejected by evidence and publishing', () => {
  const { root } = makeWorkspace('secrets');
  const denied = [
    '.env',
    '.env.local',
    '.git/config',
    'secrets.json',
    'credentials.json',
    '.ssh/id_rsa',
    'node_modules/pkg/index.js',
    'certs/server.pem',
    'keys/private.key',
  ];
  for (const relativePath of denied) {
    assert.equal(isDeniedWorkspacePath(relativePath), true, relativePath);
    assert.throws(
      () => resolveWorkspaceFile(root, relativePath, { mustExist: false }),
      { code: 'DENIED_PATH' },
      relativePath
    );
  }
  assert.equal(isDeniedWorkspacePath('src/app.ts'), false);
  assert.equal(isDeniedWorkspacePath('reports/summary.csv'), false);

  for (const relativePath of denied) writeFixture(root, relativePath, 'synthetic\n');
  const tracker = createTurnFileEvidence({ rootDir: root });
  for (const [index, relativePath] of denied.entries()) {
    observe(tracker, `secret-${index}`, [relativePath], () => {
      writeFixture(root, relativePath, 'changed\n');
    });
  }
  assert.equal(tracker.finalize(), null);
});

test('deliverable allowlist accepts CSV/docs/packages and rejects source/executables', () => {
  const { root } = makeWorkspace('deliverables');
  writeFixture(root, 'report.csv', 'name,total\nalpha,1\n');
  writeFixture(root, 'notes.md', '# Notes\n');
  writeFixture(root, 'data.json', '{"ok":true}\n');
  writeFixture(root, 'sheet.xlsx', 'synthetic xlsx');
  writeFixture(root, 'document.pdf', 'synthetic pdf');
  writeFixture(root, 'index.html', '<p>ok</p>\n');
  writeFixture(root, 'bundle.zip', 'synthetic zip');
  writeFixture(root, 'package.tar.gz', 'synthetic archive');
  writeFixture(root, 'app.ts', 'export const value = 1;\n');
  writeFixture(root, 'run.sh', 'echo hi\n');
  writeFixture(root, 'tool.exe', 'MZ synthetic\n');
  writeFixture(root, 'README', 'no extension\n');
  writeFixture(root, 'folder.md/child.txt', 'child\n');
  fs.symlinkSync(path.join(root, 'report.csv'), path.join(root, 'alias.csv'));

  const csv = resolveDeliverableFile(root, 'report.csv');
  assert.equal(csv.artifact.name, 'report.csv');
  assert.equal(csv.artifact.rootDir, root);
  assert.equal(csv.artifact.purpose, 'deliverable');
  assert.equal(csv.artifact.type, 'doc');
  assert.equal(csv.relPath, 'report.csv');
  assert.equal(path.isAbsolute(csv.artifact.path), true);
  assert.equal(resolveDeliverableFile(root, path.join(root, 'report.csv')).relPath, 'report.csv');

  assert.equal(resolveDeliverableFile(root, 'index.html').artifact.type, 'html');
  for (const relativePath of ['notes.md', 'data.json', 'sheet.xlsx', 'document.pdf', 'bundle.zip', 'package.tar.gz']) {
    assert.equal(resolveDeliverableFile(root, relativePath).artifact.purpose, 'deliverable', relativePath);
  }

  for (const relativePath of ['app.ts', 'run.sh', 'tool.exe', 'README']) {
    assert.throws(() => resolveDeliverableFile(root, relativePath), { code: 'UNSUPPORTED_DELIVERABLE' }, relativePath);
  }
  assert.throws(() => resolveDeliverableFile(root, 'missing.csv'), { code: 'NOT_FOUND' });
  assert.throws(() => resolveDeliverableFile(root, 'folder.md'), { code: 'NOT_A_FILE' });
  assert.throws(() => resolveDeliverableFile(root, 'alias.csv'), { code: 'SYMLINK_PATH' });
  assert.throws(() => resolveDeliverableFile(root, '../outside.csv'), { code: 'OUTSIDE_ROOT' });
  assert.throws(() => resolveDeliverableFile(root, '.env'), { code: 'DENIED_PATH' });

  assert.equal(deliverableTypeForPath('a.TAR.GZ'), 'doc');
  assert.equal(deliverableTypeForPath('a.tgz'), null);
  assert.equal(deliverableTypeForPath('a.ts'), null);
  assert.equal(deliverablePurposeForPath('report.csv'), 'deliverable');
  assert.equal(deliverablePurposeForPath('notes.md'), 'deliverable');
  assert.equal(deliverablePurposeForPath('app.ts'), null);
  assert.equal(deliverablePurposeForPath('package.json'), null);
  assert.equal(deliverablePurposeForPath('bundle.zip'), null);
});

test('reset clears prior evidence and there is no leakage between trackers/runs', () => {
  const { root } = makeWorkspace('reset');
  const tracker = createTurnFileEvidence({ rootDir: root });
  observe(tracker, 'one-1', ['one.txt'], () => writeFixture(root, 'one.txt', 'one\n'));
  const first = tracker.finalize();
  assert.deepEqual(first.changes.map((change) => change.path), ['one.txt']);
  assert.equal(tracker.finalize(), first, 'finalize caches exactly one report');
  assert.equal(tracker.beginObservation({ toolCallId: 'late', paths: ['late.txt'], toolName: 'write' }).observed, 0);

  tracker.reset();
  observe(tracker, 'two-1', ['two.txt'], () => writeFixture(root, 'two.txt', 'two\n'));
  const second = tracker.finalize();
  assert.deepEqual(second.changes.map((change) => change.path), ['two.txt']);

  const empty = createTurnFileEvidence({ rootDir: root });
  assert.equal(empty.finalize(), null, 'a fresh turn with no writes has no report');

  const replacement = createTurnFileEvidence({ rootDir: root });
  observe(replacement, 'three-1', ['three.txt'], () => writeFixture(root, 'three.txt', 'three\n'));
  assert.deepEqual(replacement.finalize().changes.map((change) => change.path), ['three.txt']);
  assert.equal(second.changes.some((change) => change.path === 'three.txt'), false);
});

test('wire event shaping: exact contract fields, relative portable paths, omitted count', () => {
  const { root } = makeWorkspace('wire');
  const tracker = createTurnFileEvidence({ rootDir: root, maxChanges: 1 });
  observe(tracker, 'alpha-1', ['alpha.md'], () => writeFixture(root, 'alpha.md', 'a\n'));
  observe(tracker, 'beta-1', ['sub\\beta.txt'], () => writeFixture(root, 'sub/beta.txt', 'b\n'));
  const report = tracker.finalize();
  assert.equal(report.changes.length, 1);
  assert.equal(report.omitted, 1);

  const event = toTurnFileReportEvent(report);
  assert.deepEqual(Object.keys(event).sort(), ['changes', 'omitted', 'rootDir', 'type']);
  assert.equal(event.type, 'turn_file_report');
  assert.equal(event.rootDir, root);
  assert.equal(event.omitted, 1);
  assert.equal(event.changes.length, 1);
  assert.deepEqual(Object.keys(event.changes[0]).sort(), ['additions', 'deletions', 'kind', 'path']);
  assert.equal(event.changes[0].path, 'alpha.md');
  assert.equal(path.isAbsolute(event.changes[0].path), false);
  assert.equal(event.changes[0].path.includes('\\'), false);
  assert.equal(
    event.changes.every((change) => !change.path.includes(root)),
    true,
    'change paths never contain the root'
  );

  const binaryTracker = createTurnFileEvidence({ rootDir: root });
  observe(binaryTracker, 'binary-1', ['bin.dat'], () => writeFixture(root, 'bin.dat', Buffer.from([1, 0, 2])));
  const binaryEvent = toTurnFileReportEvent(binaryTracker.finalize());
  assert.deepEqual(Object.keys(binaryEvent.changes[0]).sort(), ['binary', 'kind', 'path']);
  assert.equal(binaryEvent.changes[0].binary, true);

  const portableTracker = createTurnFileEvidence({ rootDir: root });
  observe(portableTracker, 'portable-1', ['sub\\portable.txt'], () => writeFixture(root, 'sub/portable.txt', 'p\n'));
  assert.equal(toTurnFileReportEvent(portableTracker.finalize()).changes[0].path, 'sub/portable.txt');

  assert.equal(toTurnFileReportEvent(null), null);
  assert.equal(toTurnFileReportEvent({ rootDir: root, changes: [] }), null);
});

test('delegated Workbench changes: session-scoped, kind-safe, duplicate-free', () => {
  const { root } = makeWorkspace('delegated');
  writeFixture(root, 'exact.txt', 'before\n');
  writeFixture(root, 'agent.txt', 'agent output\n');
  const tracker = createTurnFileEvidence({ rootDir: root, sessionId: 'session-a' });
  observe(tracker, 'exact-1', ['exact.txt'], () => {
    writeFixture(root, 'exact.txt', 'before\nafter\n');
  });

  const accepted = tracker.addDelegatedChanges([
    { path: 'exact.txt', kind: 'modified' },
    { path: 'agent.txt', kind: 'modified' },
    { path: 'gone.txt', kind: 'deleted' },
    { path: 'new-agent.txt', kind: 'added' },
    { path: '../escape.txt', kind: 'modified' },
    { path: '.env', kind: 'modified' },
  ], { sessionId: 'session-a', rootDir: root });
  assert.equal(accepted.accepted, 2);
  assert.equal(
    tracker.addDelegatedChanges([{ path: 'agent.txt', kind: 'modified' }], { sessionId: 'session-b' }).accepted,
    0,
    'a different session cannot claim changes'
  );

  const changes = changeMap(tracker.finalize());
  assert.deepEqual(changes.get('exact.txt'), {
    path: 'exact.txt', kind: 'modified', additions: 1, deletions: 0,
  });
  assert.deepEqual(changes.get('agent.txt'), { path: 'agent.txt', kind: 'modified' });
  assert.deepEqual(changes.get('gone.txt'), { path: 'gone.txt', kind: 'deleted' });
  assert.equal(changes.has('new-agent.txt'), false, 'unknown added kind is omitted');
  assert.equal(changes.has('../escape.txt'), false);
  assert.equal(changes.has('.env'), false);
});
