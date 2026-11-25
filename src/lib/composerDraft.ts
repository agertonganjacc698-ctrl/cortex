import type { AttachmentFile } from '../types';

export interface ComposerMention {
  id: string;
  title: string;
}

/** Live composer state belonging to one Profile + active session. */
export interface ComposerDraft {
  text: string;
  attachments: AttachmentFile[];
  mentions: ComposerMention[];
}

/** A one-shot prompt request captured for a specific composer scope. */
export interface DraftPromptRequest {
  text: string;
  profileId: string;
  sessionId: string | null;
}

/**
 * Exact Profile + session identity. Session ids can repeat across profiles, so
 * both parts are required. The separator is not legal in either id.
 */
export function composerDraftKey(
  profileId: string | null | undefined,
  sessionId: string | null | undefined
): string {
  return `${profileId || ''}\u0000${sessionId || ''}`;
}

export function emptyComposerDraft(): ComposerDraft {
  return { text: '', attachments: [], mentions: [] };
}

export function readComposerDraft(
  drafts: Map<string, ComposerDraft>,
  key: string
): ComposerDraft {
  const found = drafts.get(key);
  return found
    ? {
        text: found.text,
        attachments: [...found.attachments],
        mentions: [...found.mentions],
      }
    : emptyComposerDraft();
}

/** An empty snapshot removes the slot so stale drafts cannot accumulate. */
export function writeComposerDraft(
  drafts: Map<string, ComposerDraft>,
  key: string,
  draft: ComposerDraft
): void {
  if (!draft.text && draft.attachments.length === 0 && draft.mentions.length === 0) {
    drafts.delete(key);
    return;
  }
  drafts.set(key, {
    text: draft.text,
    attachments: [...draft.attachments],
    mentions: [...draft.mentions],
  });
}

/** A pending file read / delayed write may only land in its original scope. */
export function isSameComposerDraftScope(sourceKey: string, activeKey: string): boolean {
  return sourceKey === activeKey;
}

/**
 * Route a prompt request (starter prompt or edited user message) to the scope
 * that was active when it was requested. Returns true when that scope is
 * currently visible, so the caller can update the editable composer state;
 * otherwise the text is stored for its original chat only.
 */
export function applyDraftPromptRequest(
  drafts: Map<string, ComposerDraft>,
  request: DraftPromptRequest,
  activeKey: string
): boolean {
  const targetKey = composerDraftKey(request.profileId, request.sessionId);
  if (targetKey === activeKey) return true;
  const existing = readComposerDraft(drafts, targetKey);
  writeComposerDraft(drafts, targetKey, { ...existing, text: request.text });
  return false;
}
