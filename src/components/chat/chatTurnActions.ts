import type { AttachmentFile, Message } from '../../types';

/**
 * Edit / regenerate turn orchestration.
 *
 * The component used to fire `rewindBeforeLastUser()` without awaiting it and
 * truncated the visible turn first. Extracting the flow here keeps the engine
 * and the rendered transcript in a single, testable order:
 *
 *   1. capture the active session + Profile + selected turn,
 *   2. hold a per-context pending guard,
 *   3. rewind the engine session,
 *   4. only then touch the captured transcript and send.
 *
 * `rewind()` resolves `false` when the engine session has no user entries.
 * That is the only proven "no engine context" path; a rejection means the
 * engine state is unknown and the visible turn must stay intact.
 *
 * Engine contract note: `rewindBeforeLastUser()` resolves its socket from the
 * *active* session for each RPC. The controller therefore hands the engine a
 * validity callback checked immediately before `fork`: leaving and returning
 * to the same conversation (A -> B -> A) changes only the UI epoch, so the
 * stale entry id must be rejected before it reaches Core. Completion still
 * re-checks the epoch before any store mutation or send.
 */

export type ChatTurnActionKind = 'edit' | 'regenerate';

export interface ChatTurnContext {
  sessionId: string | null;
  profileId: string;
  /**
   * Increases whenever the active conversation/profile changes. The pending
   * guard is keyed by session+Profile, but completion also requires the epoch
   * so switching away (even back to the same conversation) never commits a
   * rewind that may have run against a different engine socket.
   */
  epoch: number;
}

export type ChatTurnFailureReason =
  | 'rewind-unavailable'
  | 'conversation-changed'
  | 'send-failed';

export interface ChatTurnFailure {
  kind: ChatTurnActionKind;
  contextKey: string;
  reason: ChatTurnFailureReason;
  /** Concise, actionable text for the inline banner. */
  message: string;
  /** Raw engine error, kept for diagnostics and hover text only. */
  detail?: string;
}

export type ChatTurnIgnoredReason =
  | 'pending'
  | 'streaming'
  | 'missing-session'
  | 'not-last-turn'
  | 'no-user-message';

export type ChatTurnOutcome =
  | {
      status: 'completed';
      kind: ChatTurnActionKind;
      rewind: 'forked' | 'no-context';
    }
  | { status: 'ignored'; kind: ChatTurnActionKind; reason: ChatTurnIgnoredReason }
  | { status: 'cancelled'; kind: ChatTurnActionKind; reason: 'context-changed' }
  | { status: 'failed'; kind: ChatTurnActionKind; failure: ChatTurnFailure };

export interface ChatTurnDependencies {
  /** Read the live active conversation/profile and context epoch. */
  currentContext: () => ChatTurnContext;
  /** Messages currently stored for a captured session. */
  sessionMessages: (sessionId: string) => Message[] | undefined;
  isSessionStreaming: (sessionId: string) => boolean;
  /** Truncate the active session; callers must verify the captured context. */
  truncateMessagesFrom: (messageId: string) => void;
  setDraftPrompt: (text: string) => void;
  reasoningLevel: () => number;
  /**
   * `cortexEngine.rewindBeforeLastUser(1, isStillCurrent)`. Rejects when
   * unavailable. The engine calls `isStillCurrent` immediately before the
   * fork so a UI scope change during `get_entries` cannot fork stale context.
   */
  rewind: (isStillCurrent?: () => boolean) => Promise<boolean>;
  /** `cortexEngine.sendPrompt(...)`. */
  sendPrompt: (
    text: string,
    attachments: AttachmentFile[],
    reasoningLevel: number,
    options: { reuseUserMessage?: boolean }
  ) => Promise<unknown> | unknown;
}

export interface ChatTurnObserver {
  onPendingChange?: (contextKey: string, pending: boolean) => void;
  onFailure?: (failure: ChatTurnFailure) => void;
  /** Fired after the visible turn was actually truncated and rewritten. */
  onTurnCommitted?: (kind: ChatTurnActionKind) => void;
}

export interface ChatTurnController {
  isPending: (context?: Pick<ChatTurnContext, 'sessionId' | 'profileId'>) => boolean;
  editUserMessage: (message: Message) => Promise<ChatTurnOutcome>;
  regenerate: (message: Message) => Promise<ChatTurnOutcome>;
  pendingContextKeys: () => string[];
}

export function chatTurnContextKey(
  context: Pick<ChatTurnContext, 'sessionId' | 'profileId'>
): string {
  return `${context.profileId || 'default'}::${context.sessionId || ''}`;
}

function sameContext(a: ChatTurnContext, b: ChatTurnContext): boolean {
  return (
    a.sessionId === b.sessionId &&
    a.profileId === b.profileId &&
    a.epoch === b.epoch
  );
}

function isLastUserTurn(messages: Message[], selectedId: string): boolean {
  const index = messages.findIndex((message) => message.id === selectedId);
  if (index < 0) return false;
  // The engine can only fork the last round; earlier turns still exist in the
  // model's memory, so editing them would desynchronise the transcript.
  return !messages.slice(index + 1).some((message) => message.role === 'user');
}

function rewindFailureMessage(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : '';
  if (/未连接|连接|超时|断开|WebSocket|ECONN|network/i.test(raw)) {
    return '无法回滚上一条消息：核心引擎未连接或连接已断开。请检查连接后重试，原对话已保留。';
  }
  return '无法回滚上一条消息，原对话已保留。请稍后重试。';
}

function ignored(
  kind: ChatTurnActionKind,
  reason: ChatTurnIgnoredReason
): ChatTurnOutcome {
  return { status: 'ignored', kind, reason };
}

/**
 * Serialize edit / regenerate per conversation+Profile. The rewind is awaited
 * before the visible turn (and, for regenerate, the engine prompt) is touched,
 * so a rejected rewind cannot delete an answer or replay stale context.
 */
export function createChatTurnController(
  deps: ChatTurnDependencies,
  observer: ChatTurnObserver = {}
): ChatTurnController {
  const pending = new Set<string>();

  const isPending = (
    context: Pick<ChatTurnContext, 'sessionId' | 'profileId'> = deps.currentContext()
  ) => pending.has(chatTurnContextKey(context));

  const commitFailure = (
    kind: ChatTurnActionKind,
    key: string,
    reason: ChatTurnFailureReason,
    message: string,
    detail?: string
  ): ChatTurnFailure => {
    const failure: ChatTurnFailure = { kind, contextKey: key, reason, message, detail };
    observer.onFailure?.(failure);
    return failure;
  };

  const run = async (
    kind: ChatTurnActionKind,
    message: Message
  ): Promise<ChatTurnOutcome> => {
    const context = deps.currentContext();
    if (!context.sessionId) return ignored(kind, 'missing-session');
    if (deps.isSessionStreaming(context.sessionId)) {
      return ignored(kind, 'streaming');
    }

    const key = chatTurnContextKey(context);
    // A second click before the first rewind settles is a no-op. The guard is
    // scoped to this conversation+Profile, so other chats stay usable.
    if (pending.has(key)) return ignored(kind, 'pending');

    const messages = deps.sessionMessages(context.sessionId);
    if (!messages) return ignored(kind, 'missing-session');

    const index = messages.findIndex((item) => item.id === message.id);
    if (index < 0 || !isLastUserTurn(messages, message.id)) {
      return ignored(kind, 'not-last-turn');
    }
    const selected = messages[index];
    if (kind === 'edit' && selected.role !== 'user') {
      return ignored(kind, 'not-last-turn');
    }
    if (kind === 'regenerate' && selected.role !== 'assistant') {
      return ignored(kind, 'not-last-turn');
    }

    let userMessage: Message | undefined;
    if (kind === 'edit') {
      userMessage = selected;
    } else {
      userMessage = messages
        .slice(0, index)
        .reverse()
        .find((item) => item.role === 'user');
      if (!userMessage) return ignored(kind, 'no-user-message');
    }

    // Snapshot the turn and never read the rendered closure again: the user may
    // switch conversations/Profile while the rewind RPC is in flight.
    const capturedContent = userMessage.content;
    const selectedId = selected.id;

    pending.add(key);
    observer.onPendingChange?.(key, true);

    try {
      let rewound = false;
      try {
        // The engine re-checks this synchronously right before `fork`. It is
        // the only place that can observe an A -> B -> A epoch bump in time.
        rewound = await deps.rewind(() =>
          sameContext(deps.currentContext(), context)
        );
      } catch (error) {
        const current = deps.currentContext();
        if (!sameContext(current, context)) {
          // The rewind may have failed because the context was torn down.
          // Never surface that as a failure in the conversation the user is
          // now looking at. If they came back to the captured conversation,
          // explain why nothing changed.
          if (
            current.sessionId === context.sessionId &&
            current.profileId === context.profileId
          ) {
            commitFailure(
              kind,
              key,
              'conversation-changed',
              '操作已取消：等待回滚期间切换过对话，原消息已保留。'
            );
          }
          return { status: 'cancelled', kind, reason: 'context-changed' };
        }
        const detail = error instanceof Error ? error.message : String(error ?? '');
        return {
          status: 'failed',
          kind,
          failure: commitFailure(
            kind,
            key,
            'rewind-unavailable',
            rewindFailureMessage(error),
            detail || undefined
          ),
        };
      }

      const current = deps.currentContext();
      if (!sameContext(current, context)) {
        // Coming back to the same conversation is still a cancelled action: the
        // rewind RPC may have run against a different engine socket while the
        // user was away. Tell the user only when they are back on the captured
        // conversation; otherwise stay silent in the new conversation.
        if (
          current.sessionId === context.sessionId &&
          current.profileId === context.profileId
        ) {
          commitFailure(
            kind,
            key,
            'conversation-changed',
            '操作已取消：等待回滚期间切换过对话，原消息已保留。'
          );
        }
        return { status: 'cancelled', kind, reason: 'context-changed' };
      }

      // A composer send can start while the rewind is pending. The composer
      // owns its send path, so the rewind cannot be cancelled here; refuse to
      // truncate or replay on top of the already-started turn instead.
      if (deps.isSessionStreaming(context.sessionId)) {
        return {
          status: 'failed',
          kind,
          failure: commitFailure(
            kind,
            key,
            'conversation-changed',
            '对话已开始新的回复，本次操作已取消，原消息已保留。'
          ),
        };
      }

      const freshMessages = deps.sessionMessages(context.sessionId);
      if (
        !freshMessages ||
        !isLastUserTurn(freshMessages, selectedId) ||
        freshMessages.find((item) => item.id === selectedId)?.role !== selected.role
      ) {
        return {
          status: 'failed',
          kind,
          failure: commitFailure(
            kind,
            key,
            'conversation-changed',
            '对话内容已更新，本次操作已取消，原消息已保留。'
          ),
        };
      }

      // `false` is the engine's explicit "this session has no user entries"
      // answer: there is no stale context to remove, so a fresh send is safe.
      const rewind = rewound ? 'forked' : 'no-context';

      if (kind === 'edit') {
        // Only fill the editor after the rewind succeeded, otherwise an
        // immediate Enter would send while the engine is still forking.
        deps.truncateMessagesFrom(selectedId);
        deps.setDraftPrompt(capturedContent);
        observer.onTurnCommitted?.('edit');
        return { status: 'completed', kind, rewind };
      }

      deps.truncateMessagesFrom(selectedId);
      observer.onTurnCommitted?.('regenerate');

      let sendResult: Promise<unknown> | unknown = undefined;
      try {
        sendResult = deps.sendPrompt(capturedContent, [], deps.reasoningLevel(), {
          reuseUserMessage: true,
        });
      } catch (error) {
        commitFailure(
          kind,
          key,
          'send-failed',
          '回滚完成，但重新发送没有启动。请检查连接后重试。',
          error instanceof Error ? error.message : String(error ?? '')
        );
        return { status: 'completed', kind, rewind };
      }
      void Promise.resolve(sendResult).catch((error) => {
        commitFailure(
          kind,
          key,
          'send-failed',
          '回滚完成，但重新发送没有启动。请检查连接后重试。',
          error instanceof Error ? error.message : String(error ?? '')
        );
      });
      return { status: 'completed', kind, rewind };
    } finally {
      pending.delete(key);
      observer.onPendingChange?.(key, false);
    }
  };

  return {
    isPending,
    editUserMessage: (message) => run('edit', message),
    regenerate: (message) => run('regenerate', message),
    pendingContextKeys: () => Array.from(pending),
  };
}
