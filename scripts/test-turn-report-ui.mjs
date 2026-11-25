import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  MAX_COLLAPSED_FILE_CHANGES,
  applyTurnFileReport,
  bindTurnFileReport,
  fileBasename,
  fileLineCountView,
  fileTypeBadge,
  fileTypeLabel,
  formatLineCountLabel,
  isDeliverableArtifact,
  joinWorkspacePath,
  normalizeTurnFileReport,
  normalizeWorkspaceRelativePath,
  selectDeliverableArtifacts,
  visibleFileChanges,
  workspaceRelativeArtifactPath,
} from '../src/lib/turnDeliverables.ts';

test('normalizes a turn report: portable paths, real counts, dedupe, omissions', () => {
  const report = normalizeTurnFileReport({
    type: 'turn_file_report',
    rootDir: '/work',
    changes: [
      { path: 'src\\engine.ts', kind: 'modified', additions: 2, deletions: 1 },
      { path: 'docs/report.csv', kind: 'added', additions: 0, deletions: 0 },
      { path: 'bin/tool', kind: 'modified', binary: true },
      { path: 'bad/../escape.ts', kind: 'added', additions: 9 },
      { path: '/abs.ts', kind: 'added', additions: 9 },
      { path: 'nope.ts', kind: 'renamed', additions: 9 },
      { path: 'docs/report.csv', kind: 'added', additions: 5, deletions: 3 },
      { path: 'maybe.ts', kind: 'added', additions: -1, deletions: 1.5 },
      null,
    ],
    omitted: 2,
  });

  assert.deepEqual(
    report.changes.map((change) => change.path),
    ['src/engine.ts', 'docs/report.csv', 'bin/tool', 'maybe.ts']
  );
  // Duplicate path keeps the first row position with the latest net result.
  assert.deepEqual(report.changes[1], {
    path: 'docs/report.csv',
    kind: 'added',
    additions: 5,
    deletions: 3,
  });
  // Invalid counts are absent, never guessed as zero.
  assert.equal('additions' in report.changes[3], false);
  assert.equal('deletions' in report.changes[3], false);
  assert.equal(report.omitted, 2);
  assert.equal(report.rootDir, '/work');
});

test('rejects malformed report envelopes instead of inventing rows', () => {
  assert.equal(normalizeTurnFileReport(null), null);
  assert.equal(normalizeTurnFileReport({ rootDir: '', changes: [] }), null);
  assert.equal(normalizeTurnFileReport({ rootDir: '/work' }), null);
  const empty = normalizeTurnFileReport({ rootDir: '/work', changes: [] });
  assert.deepEqual(empty, { rootDir: '/work', changes: [] });
  const zeroOmitted = normalizeTurnFileReport({
    rootDir: '/work',
    changes: [],
    omitted: 0,
  });
  assert.equal(zeroOmitted.omitted, 0);
  const invalidOmitted = normalizeTurnFileReport({
    rootDir: '/work',
    changes: [],
    omitted: -3,
  });
  assert.equal('omitted' in invalidOmitted, false);
});

test('binds a report frame only to the exact explicit live run and assistant message', () => {
  const run = { runId: 'run-1', sessionId: 'session-1', assistantMsgId: 'asst-1' };
  assert.deepEqual(bindTurnFileReport(run, { runId: 'run-1' }), {
    sessionId: 'session-1',
    messageId: 'asst-1',
  });
  // Unbound or empty runIds never bind, even on the active connection.
  assert.equal(bindTurnFileReport(run, {}), null);
  assert.equal(bindTurnFileReport(run, null), null);
  assert.equal(bindTurnFileReport(run, { runId: '' }), null);
  assert.equal(bindTurnFileReport(run, { runId: '   ' }), null);
  assert.equal(bindTurnFileReport(run, { runId: 'run-2' }), null);
  assert.equal(bindTurnFileReport(null, { runId: 'run-1' }), null);
  assert.equal(bindTurnFileReport({ ...run, runId: '' }, { runId: 'run-1' }), null);
  assert.equal(
    bindTurnFileReport({ ...run, assistantMsgId: '' }, { runId: 'run-1' }),
    null
  );
});

test('applies the report to the owning message without touching other fields', () => {
  const original = {
    id: 'asst-1',
    role: 'assistant',
    content: 'final answer',
    timestamp: '10:00',
  };
  const report = normalizeTurnFileReport({
    rootDir: '/work',
    changes: [{ path: 'src/a.ts', kind: 'modified', additions: 1, deletions: 2 }],
  });
  const next = applyTurnFileReport(original, report);
  assert.notEqual(next, original);
  assert.equal(next.content, 'final answer');
  assert.equal(next.fileReport.rootDir, '/work');
  assert.notEqual(next.fileReport.changes, report.changes);
  assert.equal(original.fileReport, undefined);
});

test('collapsed report shows at most four rows; expanded shows every row', () => {
  const changes = Array.from({ length: 7 }, (_, index) => ({
    path: `src/file-${index}.ts`,
    kind: 'modified',
  }));
  assert.equal(MAX_COLLAPSED_FILE_CHANGES, 4);
  assert.deepEqual(
    visibleFileChanges(changes, false).map((change) => change.path),
    ['src/file-0.ts', 'src/file-1.ts', 'src/file-2.ts', 'src/file-3.ts']
  );
  assert.equal(visibleFileChanges(changes, true).length, 7);
  assert.deepEqual(visibleFileChanges(changes.slice(0, 2), false), changes.slice(0, 2));
  assert.deepEqual(visibleFileChanges(undefined, true), []);
});

test('line counts stay honest for zero, partial, binary and missing values', () => {
  assert.deepEqual(fileLineCountView({ additions: 0, deletions: 0 }), {
    kind: 'counts',
    additions: 0,
    deletions: 0,
  });
  assert.deepEqual(fileLineCountView({ additions: 3 }), {
    kind: 'counts',
    additions: 3,
    deletions: null,
  });
  assert.deepEqual(
    fileLineCountView({ binary: true, additions: 10, deletions: 2 }),
    { kind: 'binary' }
  );
  assert.deepEqual(fileLineCountView({}), { kind: 'unavailable' });
  assert.deepEqual(fileLineCountView({ additions: -2, deletions: 1.25 }), {
    kind: 'unavailable',
  });
  assert.equal(formatLineCountLabel(0, 'additions'), '+0');
  assert.equal(formatLineCountLabel(4, 'deletions'), '−4');
  assert.equal(formatLineCountLabel(null, 'additions'), '新增不可用');
  assert.equal(formatLineCountLabel(null, 'deletions'), '删除不可用');
});

test('relative paths fail closed; absolute artifact paths must stay under the root', () => {
  assert.equal(normalizeWorkspaceRelativePath('src/app.ts'), 'src/app.ts');
  assert.equal(normalizeWorkspaceRelativePath('src\\app.ts'), 'src/app.ts');
  assert.equal(normalizeWorkspaceRelativePath('../escape.ts'), null);
  assert.equal(normalizeWorkspaceRelativePath('src/../escape.ts'), null);
  assert.equal(normalizeWorkspaceRelativePath('./src/app.ts'), null);
  assert.equal(normalizeWorkspaceRelativePath('/etc/passwd'), null);
  assert.equal(normalizeWorkspaceRelativePath('C:\\Windows\\x'), null);
  assert.equal(normalizeWorkspaceRelativePath('a//b'), null);
  assert.equal(normalizeWorkspaceRelativePath('a\u0000b'), null);
  assert.equal(normalizeWorkspaceRelativePath(''), null);

  assert.equal(
    workspaceRelativeArtifactPath('/work/src/app.ts', '/work'),
    'src/app.ts'
  );
  assert.equal(
    workspaceRelativeArtifactPath('/work/docs/report.csv', '/work/'),
    'docs/report.csv'
  );
  // Prefix-sharing sibling roots are not inside the workspace.
  assert.equal(workspaceRelativeArtifactPath('/work-other/a.ts', '/work'), null);
  assert.equal(workspaceRelativeArtifactPath('/workspace/file.ts', '/work'), null);
  assert.equal(workspaceRelativeArtifactPath('/work', '/work'), null);
  assert.equal(
    workspaceRelativeArtifactPath('C:\\work\\docs\\a.txt', 'C:\\work'),
    'docs/a.txt'
  );
  assert.equal(
    workspaceRelativeArtifactPath('docs/a.md', '/work'),
    'docs/a.md'
  );

  assert.equal(joinWorkspacePath('/work', 'src/app.ts'), '/work/src/app.ts');
  assert.equal(joinWorkspacePath('/work', '../app.ts'), null);
  assert.equal(joinWorkspacePath('/', 'app.ts'), null);
});

test('deliverable cards require actual artifacts and never repeat generated images', () => {
  const csv = {
    name: 'report.csv',
    path: '/work/report.csv',
    rootDir: '/work',
    type: 'code',
    purpose: 'deliverable',
  };
  const historicalMarkdown = {
    name: 'summary.md',
    path: '/work/summary.md',
    rootDir: '/work',
    type: 'code',
  };
  const historicalPackage = {
    name: 'bundle.zip',
    path: '/work/bundle.zip',
    rootDir: '/work',
    type: 'doc',
  };
  const ordinarySource = {
    name: 'engine.ts',
    path: '/work/engine.ts',
    rootDir: '/work',
    type: 'code',
  };
  const generatedImage = {
    name: 'render.png',
    path: '/work/render.png',
    rootDir: '/work',
    type: 'image',
    imageId: 'image-1',
    purpose: 'deliverable',
  };
  const historicalImage = {
    name: 'old.png',
    path: '/work/old.png',
    rootDir: '/work',
    type: 'image',
  };
  const explicitOther = {
    name: 'other.pdf',
    path: '/work/other.pdf',
    rootDir: '/work',
    type: 'doc',
    purpose: 'other',
  };
  const changedMarkdown = {
    name: 'edited.md',
    path: '/work/edited.md',
    rootDir: '/work',
    type: 'code',
    purpose: 'change',
  };
  const changedPackage = {
    name: 'package.json',
    path: '/work/package.json',
    rootDir: '/work',
    type: 'code',
    purpose: 'change',
  };
  const explicitDeliverableMarkdown = {
    name: 'delivered.md',
    path: '/work/delivered.md',
    rootDir: '/work',
    type: 'code',
    purpose: 'deliverable',
  };

  assert.equal(isDeliverableArtifact(csv), true);
  assert.equal(isDeliverableArtifact(historicalMarkdown), true);
  assert.equal(isDeliverableArtifact(historicalPackage), true);
  assert.equal(isDeliverableArtifact(ordinarySource), false);
  assert.equal(isDeliverableArtifact(generatedImage), false);
  assert.equal(isDeliverableArtifact(historicalImage), false);
  assert.equal(isDeliverableArtifact(explicitOther), false);
  // An explicit 'change' purpose suppresses the card even for a card-shaped
  // extension; an explicit 'deliverable' purpose still produces one.
  assert.equal(isDeliverableArtifact(changedMarkdown), false);
  assert.equal(isDeliverableArtifact(changedPackage), false);
  assert.equal(isDeliverableArtifact(explicitDeliverableMarkdown), true);
  assert.equal(isDeliverableArtifact({ ...csv, rootDir: '' }), false);

  const latestCsv = { ...csv, name: 'report-final.csv' };
  const selected = selectDeliverableArtifacts([
    csv,
    ordinarySource,
    generatedImage,
    historicalMarkdown,
    latestCsv,
    historicalPackage,
    changedMarkdown,
    changedPackage,
    explicitDeliverableMarkdown,
  ]);
  assert.deepEqual(
    selected.map((artifact) => artifact.name),
    ['report-final.csv', 'summary.md', 'bundle.zip', 'delivered.md']
  );
});

test('file type labels and short badges come from the real path', () => {
  assert.equal(fileTypeLabel('/work/docs/report.csv'), 'CSV');
  assert.equal(fileTypeLabel('/work/sheet.xlsx'), 'Excel 表格');
  assert.equal(fileTypeLabel('/work/unknown.custom'), 'CUSTOM');
  assert.equal(fileTypeLabel('/work/Makefile'), '文件');
  assert.equal(fileTypeBadge('/work/sheet.xlsx'), 'XLSX');
  assert.equal(fileTypeBadge('/work/report.csv'), 'CSV');
  assert.equal(fileTypeBadge('/work/README.markdown'), 'MD');
  assert.equal(fileTypeBadge('/work/Makefile'), 'FILE');
  assert.equal(fileBasename('C:\\work\\docs\\a.txt'), 'a.txt');
});
