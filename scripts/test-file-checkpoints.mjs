/**
 * T004 regression suite for per-turn file checkpoints, conflict detection,
 * diff preview, and safe restoration (`server/file-checkpoints.mjs` +
 * `server/turn-file-evidence.mjs`).
 *
 * Run: node --test scripts/test-file-checkpoints.mjs
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildCompactRestoreDiff,
  createFileCheckpointStore,
} from '../server/file-checkpoints.mjs';
import { createTurnFileEvidence } from '../server/turn-file-evidence.mjs';

function makeTempEnv() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-cp-'));
  const workspaceDir = path.join(base, 'workspace');
  const stateDir = path.join(base, 'state');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  return {
    base,
    workspaceDir,
    stateDir,
    cleanup: () => fs.rmSync(base, { recursive: true, force: true }),
  };
}

test('file checkpoints: captures modified/added/deleted files, previews diffs, and restores cleanly', () => {
  const env = makeTempEnv();
  try {
    const existingFile = path.join(env.workspaceDir, 'app.ts');
    const deletedFile = path.join(env.workspaceDir, 'old.txt');
    const createdFile = path.join(env.workspaceDir, 'notes.md');
    fs.writeFileSync(existingFile, 'const v = 1;\nexport default v;\n', 'utf8');
    fs.writeFileSync(deletedFile, 'legacy content\n', 'utf8');

    const evidence = createTurnFileEvidence({ rootDir: env.workspaceDir, sessionId: 'sess-1' });
    evidence.beginObservation({
      toolCallId: 'tc-1',
      paths: ['app.ts', 'old.txt', 'notes.md'],
      toolName: 'edit',
    });

    // Simulate assistant editing existingFile, creating createdFile, and deleting deletedFile.
    fs.writeFileSync(existingFile, 'const v = 2;\nexport default v;\n', 'utf8');
    fs.writeFileSync(createdFile, '# Created by turn\n', 'utf8');
    fs.unlinkSync(deletedFile);
    evidence.completeObservation({ toolCallId: 'tc-1', isError: false });

    const snapshots = evidence.exportSnapshots();
    assert.equal(snapshots.length, 3);

    const store = createFileCheckpointStore({ stateDir: env.stateDir, profileId: 'default' });
    const saved = store.saveFromEvidence({
      sessionId: 'sess-1',
      runId: 'run-1',
      rootDir: env.workspaceDir,
      snapshots,
    });
    assert.ok(saved && saved.id.startsWith('cp_'));
    assert.equal(saved.fileCount, 3);
    assert.equal(saved.restorableCount, 3);

    const list = store.list('sess-1');
    assert.equal(list.length, 1);
    assert.equal(list[0].id, saved.id);

    // Preview before restore: no user conflicts, all 3 files restorable with diffs.
    const preview = store.previewRestore('sess-1', saved.id);
    assert.equal(preview.hasConflicts, false);
    assert.equal(preview.files.length, 3);
    const appPreview = preview.files.find((f) => f.path === 'app.ts');
    assert.equal(appPreview.restorable, true);
    assert.equal(appPreview.userModifiedAfterTurn, false);
    assert.match(appPreview.previewDiff, /- const v = 2;/);
    assert.match(appPreview.previewDiff, /\+ const v = 1;/);

    // Execute restore: existingFile reverted, createdFile removed, deletedFile recreated.
    const outcome = store.restoreCheckpoint('sess-1', saved.id);
    assert.equal(outcome.ok, true);
    assert.equal(outcome.restored.length, 3);
    assert.equal(outcome.skipped.length, 0);
    assert.equal(fs.readFileSync(existingFile, 'utf8'), 'const v = 1;\nexport default v;\n');
    assert.equal(fs.existsSync(createdFile), false);
    assert.equal(fs.readFileSync(deletedFile, 'utf8'), 'legacy content\n');

    // Second preview after restore shows files already at before-state.
    const afterPreview = store.previewRestore('sess-1', saved.id);
    assert.equal(afterPreview.files.every((f) => f.alreadyAtBeforeState && !f.restorable), true);
  } finally {
    env.cleanup();
  }
});

test('file checkpoints: detects post-turn manual user edits and protects them unless forceConflicts=true', () => {
  const env = makeTempEnv();
  try {
    const fileA = path.join(env.workspaceDir, 'a.ts');
    const fileB = path.join(env.workspaceDir, 'b.ts');
    fs.writeFileSync(fileA, 'original A\n', 'utf8');
    fs.writeFileSync(fileB, 'original B\n', 'utf8');

    const evidence = createTurnFileEvidence({ rootDir: env.workspaceDir, sessionId: 'sess-conflict' });
    evidence.beginObservation({ toolCallId: 'tc-1', paths: ['a.ts', 'b.ts'], toolName: 'edit' });
    fs.writeFileSync(fileA, 'assistant A\n', 'utf8');
    fs.writeFileSync(fileB, 'assistant B\n', 'utf8');
    evidence.completeObservation({ toolCallId: 'tc-1', isError: false });

    const store = createFileCheckpointStore({ stateDir: env.stateDir, profileId: 'p1' });
    const saved = store.saveFromEvidence({
      sessionId: 'sess-conflict',
      rootDir: env.workspaceDir,
      snapshots: evidence.exportSnapshots(),
    });

    // User manually edits fileA AFTER the assistant turn finished.
    fs.writeFileSync(fileA, 'user manual edit A\n', 'utf8');

    const preview = store.previewRestore('sess-conflict', saved.id);
    assert.equal(preview.hasConflicts, true);
    assert.equal(preview.files.find((f) => f.path === 'a.ts').userModifiedAfterTurn, true);
    assert.equal(preview.files.find((f) => f.path === 'b.ts').userModifiedAfterTurn, false);

    // Safe restore (default forceConflicts: false) restores b.ts and skips conflicted a.ts!
    const safeResult = store.restoreCheckpoint('sess-conflict', saved.id);
    assert.equal(safeResult.ok, true);
    assert.deepEqual(safeResult.restored.map((r) => r.path), ['b.ts']);
    assert.equal(safeResult.skipped.length, 1);
    assert.equal(safeResult.skipped[0].path, 'a.ts');
    assert.equal(safeResult.skipped[0].conflict, true);
    assert.equal(fs.readFileSync(fileA, 'utf8'), 'user manual edit A\n');
    assert.equal(fs.readFileSync(fileB, 'utf8'), 'original B\n');

    // Explicit forceConflicts: true restores a.ts when user explicitly confirms.
    const forcedResult = store.restoreCheckpoint('sess-conflict', saved.id, {
      paths: ['a.ts'],
      forceConflicts: true,
    });
    assert.equal(forcedResult.ok, true);
    assert.deepEqual(forcedResult.restored.map((r) => r.path), ['a.ts']);
    assert.equal(fs.readFileSync(fileA, 'utf8'), 'original A\n');
  } finally {
    env.cleanup();
  }
});

test('file checkpoints: enforces ring buffer cap and session/profile isolation', () => {
  const env = makeTempEnv();
  try {
    const storeA = createFileCheckpointStore({
      stateDir: path.join(env.stateDir, 'profile-a'),
      profileId: 'profile-a',
      maxCheckpointsPerSession: 2,
    });
    const storeB = createFileCheckpointStore({
      stateDir: path.join(env.stateDir, 'profile-b'),
      profileId: 'profile-b',
    });

    for (let i = 1; i <= 3; i += 1) {
      storeA.saveFromEvidence({
        sessionId: 'shared-session-id',
        rootDir: env.workspaceDir,
        snapshots: [
          {
            path: `f${i}.txt`,
            kind: 'added',
            binary: false,
            tooLarge: false,
            beforeExists: false,
            afterExists: true,
            afterText: `v${i}`,
          },
        ],
      });
    }

    assert.equal(storeA.list('shared-session-id').length, 2);
    assert.equal(storeB.list('shared-session-id').length, 0);

    const diff = buildCompactRestoreDiff({
      beforeExists: true,
      beforeText: 'line1\nold\nline3\n',
      currentExists: true,
      currentText: 'line1\nnew\nline3\n',
    });
    assert.match(diff, /- new/);
    assert.match(diff, /\+ old/);

    // Zero-byte newly created file still produces a readable removal diff
    const emptyCreatedDiff = buildCompactRestoreDiff({
      beforeExists: false,
      currentExists: true,
      currentText: '',
    });
    assert.match(emptyCreatedDiff, /空文件/);
  } finally {
    env.cleanup();
  }
});

test('file checkpoints: preserves POSIX executable mode (0o755), monotonic snapshotSequence, and fast hasAnyChanges', () => {
  const env = makeTempEnv();
  try {
    const scriptPath = path.join(env.workspaceDir, 'deploy.sh');
    fs.writeFileSync(scriptPath, '#!/bin/sh\necho v1\n', 'utf8');
    fs.chmodSync(scriptPath, 0o755);

    const evidence = createTurnFileEvidence({ rootDir: env.workspaceDir, sessionId: 'sess-mode' });
    evidence.beginObservation({ toolCallId: 'tc-sh', paths: ['deploy.sh'], toolName: 'edit' });
    fs.writeFileSync(scriptPath, '#!/bin/sh\necho v2\n', 'utf8');
    evidence.completeObservation({ toolCallId: 'tc-sh', isError: false });

    const store = createFileCheckpointStore({
      stateDir: env.stateDir,
      profileId: 'default',
      maxCheckpointsPerSession: 1,
    });
    const cp1 = store.saveFromEvidence({
      sessionId: 'sess-mode',
      rootDir: env.workspaceDir,
      snapshots: evidence.exportSnapshots(),
    });
    assert.equal(cp1.sequence, 1);
    assert.equal(store.hasAnyChanges('sess-mode', cp1.id), true);

    const outcome = store.restoreCheckpoint('sess-mode', cp1.id);
    assert.equal(outcome.ok, true);
    assert.equal(fs.readFileSync(scriptPath, 'utf8'), '#!/bin/sh\necho v1\n');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(scriptPath).mode & 0o777, 0o755);
    }
    assert.equal(store.hasAnyChanges('sess-mode', cp1.id), false);

    // Next save evicts cp1 (ring cap 1) but keeps sequence monotonically increasing
    const cp2 = store.saveFromEvidence({
      sessionId: 'sess-mode',
      rootDir: env.workspaceDir,
      snapshots: [{ path: 'x.txt', kind: 'added', beforeExists: false, afterExists: true, afterText: '' }],
    });
    assert.equal(cp2.sequence, 2);
  } finally {
    env.cleanup();
  }
});
