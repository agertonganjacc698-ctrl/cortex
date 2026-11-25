/**
 * Composer draft isolation regression tests.
 *
 * Run: node --test scripts/test-composer-draft-scope.mjs
 *
 * Scope: live drafts are keyed by exact Profile + session, keep text/files/
 * mentions associated, do not clear other chats on send, and a delayed draft
 * request never lands in a newer chat or Profile. No disk or Core is involved.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier) && context.parentURL) {
      for (const suffix of ['.ts', '.tsx', '/index.ts', '/index.tsx']) {
        const url = new URL(specifier + suffix, context.parentURL);
        if (fs.existsSync(fileURLToPath(url))) return nextResolve(url.href, context);
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith('file:') && /\.tsx?$/.test(new URL(url).pathname)) {
      const file = fileURLToPath(url);
      const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
        fileName: file,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
          esModuleInterop: true,
        },
      });
      return { format: 'module', source: outputText, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const {
  applyDraftPromptRequest,
  composerDraftKey,
  emptyComposerDraft,
  isSameComposerDraftScope,
  readComposerDraft,
  writeComposerDraft,
} = await import('../src/lib/composerDraft.ts');
const { useChatStore } = await import('../src/store/useChatStore.ts');
const { useProfileStore } = await import('../src/store/useProfileStore.ts');

const attachmentA = {
  id: 'att-a',
  name: 'notes.txt',
  size: 12,
  type: 'text/plain',
  content: 'hello',
  hasContent: true,
};
const attachmentB = { id: 'att-b', name: 'other.txt', size: 3, type: 'text/plain' };

test('live drafts are isolated by exact Profile and session and keep their associations', () => {
  const drafts = new Map();
  const defaultA = composerDraftKey('default', 'session-a');
  const workA = composerDraftKey('work', 'session-a');
  const defaultB = composerDraftKey('default', 'session-b');

  writeComposerDraft(drafts, defaultA, {
    text: 'draft A',
    attachments: [attachmentA],
    mentions: [{ id: 'session-2', title: '窗口 2' }],
  });
  writeComposerDraft(drafts, workA, {
    text: 'work profile draft',
    attachments: [],
    mentions: [],
  });

  assert.deepEqual(readComposerDraft(drafts, defaultA), {
    text: 'draft A',
    attachments: [attachmentA],
    mentions: [{ id: 'session-2', title: '窗口 2' }],
  });
  // The same session id under another Profile is a different draft.
  assert.equal(readComposerDraft(drafts, workA).text, 'work profile draft');
  assert.deepEqual(readComposerDraft(drafts, workA).attachments, []);
  // A newly active chat starts empty.
  assert.deepEqual(readComposerDraft(drafts, defaultB), emptyComposerDraft());
  assert.notEqual(defaultA, workA);
  assert.notEqual(defaultA, defaultB);
});

test('sending from one chat clears only that chat and no other draft', () => {
  const drafts = new Map();
  const defaultA = composerDraftKey('default', 'session-a');
  const defaultB = composerDraftKey('default', 'session-b');
  writeComposerDraft(drafts, defaultA, {
    text: 'same project context',
    attachments: [attachmentA],
    mentions: [{ id: 'session-2', title: '窗口 2' }],
  });
  writeComposerDraft(drafts, defaultB, {
    text: 'keep me',
    attachments: [attachmentB],
    mentions: [],
  });

  // Normal send / explicit clear of the active draft.
  writeComposerDraft(drafts, defaultA, emptyComposerDraft());

  assert.deepEqual(readComposerDraft(drafts, defaultA), emptyComposerDraft());
  assert.deepEqual(readComposerDraft(drafts, defaultB), {
    text: 'keep me',
    attachments: [attachmentB],
    mentions: [],
  });
});

test('a delayed draft prompt stays in the scope where it was requested', () => {
  const drafts = new Map();
  const defaultA = composerDraftKey('default', 'session-a');
  const defaultB = composerDraftKey('default', 'session-b');
  writeComposerDraft(drafts, defaultA, {
    text: 'old A text',
    attachments: [attachmentA],
    mentions: [{ id: 'session-2', title: '窗口 2' }],
  });
  writeComposerDraft(drafts, defaultB, {
    text: 'B draft',
    attachments: [attachmentB],
    mentions: [],
  });

  const request = { text: 'edited message A', profileId: 'default', sessionId: 'session-a' };
  // The UI is already showing B when the request is consumed.
  assert.equal(applyDraftPromptRequest(drafts, request, defaultB), false);
  assert.deepEqual(readComposerDraft(drafts, defaultA), {
    text: 'edited message A',
    attachments: [attachmentA],
    mentions: [{ id: 'session-2', title: '窗口 2' }],
  });
  assert.equal(readComposerDraft(drafts, defaultB).text, 'B draft');

  // While A is visible the caller applies it locally instead of writing a copy.
  assert.equal(applyDraftPromptRequest(drafts, { ...request, text: 'again' }, defaultA), true);
  assert.equal(readComposerDraft(drafts, defaultA).text, 'edited message A');
});

test('a pending attachment read may only write to its original Profile + session', () => {
  const source = composerDraftKey('default', 'session-a');
  assert.equal(isSameComposerDraftScope(source, composerDraftKey('default', 'session-a')), true);
  assert.equal(isSameComposerDraftScope(source, composerDraftKey('default', 'session-b')), false);
  assert.equal(isSameComposerDraftScope(source, composerDraftKey('work', 'session-a')), false);
  assert.equal(isSameComposerDraftScope(source, composerDraftKey('default', null)), false);
});

test('draftPrompt requests capture the Profile and session active at request time', () => {
  const defaultA = composerDraftKey('default', 'session-a');
  useProfileStore.setState({ currentProfileId: 'default' });
  useChatStore.setState({ activeSessionId: 'session-a', draftPrompt: null });

  useChatStore.getState().setDraftPrompt('starter prompt');
  assert.deepEqual(useChatStore.getState().draftPrompt, {
    text: 'starter prompt',
    profileId: 'default',
    sessionId: 'session-a',
  });

  // A switch happens before FloatingInput consumes the request; the request
  // still targets the original Profile + session and must not be cleared.
  useProfileStore.setState({ currentProfileId: 'work' });
  useChatStore.getState().setActiveSession('session-a');
  const request = useChatStore.getState().draftPrompt;
  assert.deepEqual(request, {
    text: 'starter prompt',
    profileId: 'default',
    sessionId: 'session-a',
  });

  const drafts = new Map();
  const workA = composerDraftKey('work', 'session-a');
  assert.equal(applyDraftPromptRequest(drafts, request, workA), false);
  assert.equal(readComposerDraft(drafts, defaultA).text, 'starter prompt');
  assert.deepEqual(readComposerDraft(drafts, workA), emptyComposerDraft());

  useChatStore.getState().setDraftPrompt('');
  assert.equal(useChatStore.getState().draftPrompt, null);
  useProfileStore.setState({ currentProfileId: 'default' });
});
