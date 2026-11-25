/**
 * T007 regression suite for memory autoDream consolidation, versioned memory
 * backups/restore, `/learn` skill drafts, and curator archive rollback.
 *
 * Run: node --test scripts/test-memory-skill-evolution.mjs
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  absolutizeRelativeDates,
  createMemoryBackupStore,
  readAutoDreamState,
  runMemoryAutoDream,
} from '../server/memory-autodream.mjs';
import { createMemoryStore } from '../server/memory-store.mjs';
import {
  buildLearnPrompt,
  createSkillCuratorStore,
} from '../server/skill-curator.mjs';

test('autoDream: deduplicates entries, absolutizes relative dates, backs up first, and supports reversible restore', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-autodream-'));
  try {
    const fixedNow = Date.parse('2026-11-24T10:00:00Z');
    const store = createMemoryStore({ memoryDir: tmp });
    store.add('memory', 'Yesterday we fixed the build pipeline.');
    store.add('memory', 'yesterday we fixed the build pipeline'); // near duplicate
    store.add('user', '今天确认优先使用中文输出。');

    const res1 = runMemoryAutoDream(tmp, { now: () => fixedNow });
    assert.equal(res1.ran, true);
    assert.equal(res1.summary.removedDuplicates, 1);
    assert.ok(res1.summary.absolutizedDates >= 2);
    assert.equal(res1.summary.changedTargets, 2);

    const memAfter = store.read('memory');
    assert.equal(memAfter.entries.length, 1);
    assert.match(memAfter.entries[0], /2026-11-23/);

    const userAfter = store.read('user');
    assert.match(userAfter.entries[0], /2026-11-24/);

    // Re-running within 24h without force skips cleanly
    const skipped = runMemoryAutoDream(tmp, { now: () => fixedNow + 3_600_000 });
    assert.equal(skipped.ran, false);
    assert.equal(skipped.skippedReason, 'within_interval');
    assert.equal(readAutoDreamState(tmp).runCount, 1);

    // Pre-consolidation backup exists and restores cleanly (taking a pre-restore safety backup too!)
    const backups = createMemoryBackupStore(tmp);
    const memBackups = backups.listBackups('memory');
    assert.equal(memBackups.length, 1);
    assert.equal(memBackups[0].reason, 'autoDream');

    const restored = backups.restoreBackup(memBackups[0].id);
    assert.equal(restored.ok, true);
    assert.ok(restored.safetyBackupId);
    assert.equal(store.read('memory').entries.length, 2);

    // Date absolutization is idempotent on already-anchored dates
    const again = absolutizeRelativeDates('昨天（2026-11-23）已完成', fixedNow);
    assert.equal(again.replacements, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('SkillCurator & /learn: enforces authoring rules, publishes with auto-archive, respects pins, and rolls back cleanly', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-curator-'));
  try {
    const prompt = buildLearnPrompt('自动化发布检查清单');
    assert.match(prompt, /<=60 字符/);
    assert.match(prompt, /author`：固定写 `Cortex`/);

    const curator = createSkillCuratorStore({ skillsDir: tmp });

    // Rejects invalid slug, overly long description (>60 chars), and secret tokens
    assert.throws(
      () => curator.createDraft({ name: 'Bad Name!', description: 'Short.', content: '# Hi' }),
      /技能标识必须是/
    );
    assert.throws(
      () =>
        curator.createDraft({
          name: 'too-long-desc',
          description: 'A'.repeat(65),
          content: '# Hi',
        }),
      /超过 60 字符上限/
    );
    assert.throws(
      () =>
        curator.createDraft({
          name: 'secret-leak',
          description: 'Run deploy checks.',
          content: 'Use token sk-proj-1234567890abcdefghijklmnop in header.',
        }),
      /未通过安全检查/
    );

    // Create and publish v1 draft
    const d1 = curator.createDraft({
      name: 'release-check',
      description: 'Run build and smoke verification before release.',
      content: '# Release Check\n\n## Procedure\n1. Run verify:core v1.',
      tags: ['Release', 'QA'],
    });
    assert.equal(curator.listDrafts().length, 1);
    const pub1 = curator.publishDraft(d1.id);
    assert.equal(pub1.ok, true);
    assert.equal(pub1.previousArchiveId, null);
    assert.equal(curator.listDrafts().length, 0);
    assert.match(fs.readFileSync(pub1.liveFile, 'utf8'), /verify:core v1/);

    // Publish v2 over v1 -> automatically archives v1 before overwriting!
    const d2 = curator.createDraft({
      name: 'release-check',
      description: 'Run build, tests, and smoke verification.',
      content: '# Release Check v2\n\n## Procedure\n1. Run verify:core v2.',
    });
    const pub2 = curator.publishDraft(d2.id);
    assert.equal(pub2.ok, true);
    assert.ok(pub2.previousArchiveId);
    assert.match(fs.readFileSync(pub2.liveFile, 'utf8'), /verify:core v2/);

    // Roll back to archived v1 -> v2 is archived automatically too!
    const restored = curator.restoreArchive(pub2.previousArchiveId);
    assert.equal(restored.ok, true);
    assert.ok(restored.previousArchiveId);
    assert.match(fs.readFileSync(pub2.liveFile, 'utf8'), /verify:core v1/);

    // Usage tracking & pinned exemption
    const now = Date.parse('2026-11-24T00:00:00Z');
    curator.recordUsage('release-check', { at: now - 40 * 86_400_000 });
    let states = curator.evaluateLifecycle({ skillNames: ['release-check'], now: () => now });
    assert.equal(states[0].lifecycle, 'archive_candidate');

    curator.setPinned('release-check', true);
    states = curator.evaluateLifecycle({ skillNames: ['release-check'], now: () => now });
    assert.equal(states[0].lifecycle, 'pinned');
    assert.equal(curator.archiveSkill('release-check', { reason: 'auto_inactive' }).archived, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
