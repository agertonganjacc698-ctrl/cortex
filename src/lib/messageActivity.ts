import type { Message, MessageActivity, ToolCall } from '../types';

/**
 * Pure helpers around `Message.activity`.
 *
 * Activity is position metadata only: text/thinking entries hold UTF-16
 * offsets into the existing aggregate strings, and tool/approval entries hold
 * ids of records that already exist elsewhere. Nothing here stores a second
 * copy of visible output.
 */

/**
 * Hard cap for the optional ordering sidecar. Exceeding it drops the sidecar
 * (the message then renders through the legacy aggregate fallback) instead of
 * persisting an unbounded amount of per-chunk metadata.
 */
export const MAX_MESSAGE_ACTIVITY_ENTRIES = 1000;

export type TextActivityKind = 'text' | 'thinking';
export type TextActivityEntry =
  | { kind: 'text'; start: number; end: number }
  | { kind: 'thinking'; start: number; end: number };

export function isTextActivityEntry(
  entry: MessageActivity
): entry is TextActivityEntry {
  return entry.kind === 'text' || entry.kind === 'thinking';
}

function isOffset(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 0
  );
}

/**
 * Merge adjacent same-stream ranges and drop duplicated/invalid markers.
 * Merging never crosses another activity entry, so event order is preserved.
 */
export function compactMessageActivity(
  entries: MessageActivity[]
): MessageActivity[] {
  const compacted: MessageActivity[] = [];
  const seenTools = new Set<string>();
  const seenApprovals = new Set<string>();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    if (isTextActivityEntry(entry)) {
      if (!isOffset(entry.start) || !isOffset(entry.end) || entry.end <= entry.start) {
        continue;
      }
      const previous = compacted[compacted.length - 1];
      const range =
        entry.kind === 'text'
          ? { kind: 'text' as const, start: entry.start, end: entry.end }
          : { kind: 'thinking' as const, start: entry.start, end: entry.end };
      if (
        previous &&
        isTextActivityEntry(previous) &&
        previous.kind === entry.kind &&
        previous.end === range.start
      ) {
        compacted[compacted.length - 1] =
          entry.kind === 'text'
            ? { kind: 'text', start: previous.start, end: range.end }
            : { kind: 'thinking', start: previous.start, end: range.end };
      } else {
        compacted.push(range);
      }
      continue;
    }
    if (entry.kind === 'tool') {
      if (!entry.toolId || seenTools.has(entry.toolId)) continue;
      seenTools.add(entry.toolId);
      compacted.push({ kind: 'tool', toolId: entry.toolId });
      continue;
    }
    if (entry.kind === 'approval') {
      if (!entry.approvalId || seenApprovals.has(entry.approvalId)) continue;
      seenApprovals.add(entry.approvalId);
      compacted.push({ kind: 'approval', approvalId: entry.approvalId });
    }
  }
  return compacted;
}

/**
 * Append one flushed text/thinking range, extending the previous range when it
 * is the same stream and exactly contiguous.
 */
export function addTextRange(
  activity: MessageActivity[] | undefined,
  kind: TextActivityKind,
  start: number,
  end: number
): MessageActivity[] | undefined {
  if (!isOffset(start) || !isOffset(end) || end <= start) return activity;
  const next = activity ? activity.slice() : [];
  const previous = next[next.length - 1];
  if (
    previous &&
    isTextActivityEntry(previous) &&
    previous.kind === kind &&
    previous.end === start
  ) {
    next[next.length - 1] =
      kind === 'text'
        ? { kind: 'text', start: previous.start, end }
        : { kind: 'thinking', start: previous.start, end };
    return next;
  }
  next.push(
    kind === 'text'
      ? { kind: 'text', start, end }
      : { kind: 'thinking', start, end }
  );
  return next;
}

/** Record a tool boundary once, in start order. */
export function addToolMarker(
  activity: MessageActivity[] | undefined,
  toolId: string
): MessageActivity[] | undefined {
  if (!toolId) return activity;
  if (activity?.some((entry) => entry.kind === 'tool' && entry.toolId === toolId)) {
    return activity;
  }
  return [...(activity || []), { kind: 'tool', toolId }];
}

/** Record an approval boundary once, in event order. */
export function addApprovalMarker(
  activity: MessageActivity[] | undefined,
  approvalId: string
): MessageActivity[] | undefined {
  if (!approvalId) return activity;
  if (
    activity?.some(
      (entry) => entry.kind === 'approval' && entry.approvalId === approvalId
    )
  ) {
    return activity;
  }
  return [...(activity || []), { kind: 'approval', approvalId }];
}

/**
 * `text_replace` rewrites `message.content` wholesale: every earlier text
 * range addresses discarded draft text and must be removed. Thinking/tool/
 * approval boundaries remain valid and keep their order.
 */
export function removeTextRanges(
  activity: MessageActivity[] | undefined
): MessageActivity[] | undefined {
  if (!activity?.length) return activity;
  if (!activity.some((entry) => entry.kind === 'text')) return activity;
  return compactMessageActivity(activity.filter((entry) => entry.kind !== 'text'));
}

export interface PreviousSourceLengths {
  content: number;
  thinking: number;
}

/**
 * Validate persisted order metadata against the aggregate strings.
 *
 * A sidecar is accepted only when it addresses the current strings exactly
 * (every text/thinking range in order, contiguous and covering the whole
 * aggregate). Anything else — sanitization that changed a source length,
 * malformed offsets, stale orphan tool ids, over-cap metadata — returns
 * `undefined`, which selects the legacy fallback and therefore never hides
 * surviving text.
 */
export function normalizeMessageActivity(
  activity: MessageActivity[] | undefined,
  content: string,
  thinkingContent: string | undefined,
  previousLengths?: PreviousSourceLengths,
  toolCalls?: ToolCall[]
): MessageActivity[] | undefined {
  if (!Array.isArray(activity) || activity.length === 0) return undefined;
  const text = typeof content === 'string' ? content : '';
  const thinking =
    typeof thinkingContent === 'string' ? thinkingContent : '';
  // Sanitization rewrote at least one source string and changed its length, so
  // the persisted offsets no longer describe the same UTF-16 units.
  if (
    previousLengths &&
    (previousLengths.content !== text.length ||
      previousLengths.thinking !== thinking.length)
  ) {
    return undefined;
  }

  const knownTools = new Set((toolCalls || []).map((tool) => tool.id));
  const validated = compactMessageActivity(activity).filter(
    (entry) => entry.kind !== 'tool' || knownTools.has(entry.toolId)
  );
  if (validated.length === 0) return undefined;

  let expectedText = 0;
  let expectedThinking = 0;
  for (const entry of validated) {
    if (entry.kind === 'text') {
      if (entry.start !== expectedText || entry.end > text.length) {
        return undefined;
      }
      expectedText = entry.end;
    } else if (entry.kind === 'thinking') {
      if (entry.start !== expectedThinking || entry.end > thinking.length) {
        return undefined;
      }
      expectedThinking = entry.end;
    }
  }
  // Missing ranges would make a rich renderer omit surviving text/thinking.
  if (expectedText !== text.length || expectedThinking !== thinking.length) {
    return undefined;
  }
  if (validated.length > MAX_MESSAGE_ACTIVITY_ENTRIES) return undefined;
  return validated;
}

/** One renderable item from a projected live/ordered assistant message. */
export type MessageActivitySegment =
  | { kind: 'text'; start: number; end: number; text: string }
  | { kind: 'thinking'; start: number; end: number; text: string }
  | { kind: 'tool'; toolId: string; tool: ToolCall | undefined }
  | { kind: 'approval'; approvalId: string };

/**
 * Projected message: either ordered segments, or the compact legacy fallback
 * whose fields carry no claim of ordering between old visible paragraphs.
 */
export type MessageActivityProjection =
  | { legacy: false; segments: MessageActivitySegment[] }
  | {
      legacy: true;
      content: string;
      thinking: string;
      toolCalls: ToolCall[];
    };

export function projectMessageActivity(
  message: Pick<Message, 'content' | 'thinking' | 'toolCalls' | 'activity'>
): MessageActivityProjection {
  const content = typeof message.content === 'string' ? message.content : '';
  const thinking = message.thinking?.content || '';
  const toolCalls = Array.isArray(message.toolCalls)
    ? message.toolCalls.slice()
    : [];
  const activity = normalizeMessageActivity(
    message.activity,
    content,
    thinking,
    undefined,
    toolCalls
  );
  if (!activity) {
    // Legacy/inconsistent history: return the aggregates separately so the UI
    // can use its previous layout without inventing an interleaving order.
    return {
      legacy: true,
      content,
      thinking,
      toolCalls,
    };
  }
  const toolsById = new Map<string, ToolCall>();
  for (const tool of toolCalls) toolsById.set(tool.id, tool);
  const segments: MessageActivitySegment[] = [];
  for (const entry of activity) {
    if (entry.kind === 'text') {
      segments.push({
        kind: 'text',
        start: entry.start,
        end: entry.end,
        text: content.slice(entry.start, entry.end),
      });
    } else if (entry.kind === 'thinking') {
      segments.push({
        kind: 'thinking',
        start: entry.start,
        end: entry.end,
        text: thinking.slice(entry.start, entry.end),
      });
    } else if (entry.kind === 'tool') {
      segments.push({
        kind: 'tool',
        toolId: entry.toolId,
        tool: toolsById.get(entry.toolId),
      });
    } else if (entry.kind === 'approval') {
      segments.push({ kind: 'approval', approvalId: entry.approvalId });
    }
    // Unknown persisted kinds are skipped defensively; valid activity is
    // normalized before it reaches this loop.
  }
  return { legacy: false, segments };
}

/**
 * Persistence/hydration migration entry point. `previousLengths` are the
 * source lengths captured before sanitization; a changed length invalidates
 * offsets and selects the legacy fallback rather than dropping text.
 */
export function migrateMessageActivity(
  message: Pick<Message, 'content' | 'thinking' | 'toolCalls' | 'activity'>,
  previousLengths?: PreviousSourceLengths
): MessageActivity[] | undefined {
  return normalizeMessageActivity(
    message.activity,
    message.content || '',
    message.thinking?.content || '',
    previousLengths,
    message.toolCalls
  );
}
