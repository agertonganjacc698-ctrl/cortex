import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useUIStore } from '../../store/useUIStore';
import { useChatStore } from '../../store/useChatStore';
import { useBotsStore } from '../../store/useBotsStore';
import { cortexEngine } from '../../lib/cortexEngine';
import {
  approvalKindMeta,
  classifyApproval,
  decideApproval,
  describeApprovalSession,
  presentApprovals,
  type ApprovalKind,
  type ApprovalOutcome,
} from './approvalPresentation';
import type { ApprovalRequest } from '../../store/useUIStore';

const toneClass: Record<ApprovalKind, { card: string; badge: string; icon: string }> = {
  security: {
    card: 'border-rose-200 bg-rose-50/95 shadow-[0_10px_30px_rgba(190,18,60,0.10)]',
    badge: 'bg-rose-100 text-rose-700 border-rose-200',
    icon: 'text-rose-600',
  },
  permission: {
    card: 'border-blue-200 bg-white/95 shadow-[0_10px_30px_rgba(37,99,235,0.10)]',
    badge: 'bg-blue-50 text-blue-700 border-blue-200',
    icon: 'text-blue-600',
  },
  question: {
    card: 'border-indigo-200 bg-white/95 shadow-[0_10px_30px_rgba(79,70,229,0.10)]',
    badge: 'bg-indigo-50 text-indigo-700 border-indigo-200',
    icon: 'text-indigo-600',
  },
};

function isValueMethod(method: string | undefined) {
  return method === 'select' || method === 'input' || method === 'editor';
}

/**
 * Inline approval surface rendered above the composer.
 *
 * The whole app used to be covered by a fixed modal whenever an approval was
 * pending. This keeps the chat usable, answers the active session's request
 * in place, and lists pending requests from other sessions/Bot chats without
 * ever answering them automatically.
 */
export const InlineApproval: React.FC<{
  sessionId?: string;
  /**
   * `integrated` keeps every control and decision path identical but drops the
   * standalone card chrome, so a composer can host the approval as one section
   * of its own capsule. The default preserves the BotChat standalone surface.
   */
  variant?: 'standalone' | 'integrated';
  /**
   * Integrated composers pass their draft input here. A keyboard answer that
   * removes the final request returns focus to it, but only when the user has
   * not moved focus to another panel or session in the meantime.
   */
  restoreFocusRef?: React.RefObject<HTMLElement | null>;
}> = ({ sessionId, variant = 'standalone', restoreFocusRef }) => {
  const integrated = variant === 'integrated';
  const pendingRequests = useUIStore((state) => state.pendingApprovals);
  const requests = useMemo(
    () => sessionId ? pendingRequests.filter((request) => request.sessionId === sessionId) : pendingRequests,
    [pendingRequests, sessionId]
  );
  const claimApproval = useUIStore((state) => state.claimApproval);
  const resolveApproval = useUIStore((state) => state.resolveApproval);
  const activeSessionId = useChatStore((state) => sessionId || state.activeSessionId);
  const sessions = useChatStore((state) => state.sessions);
  const bots = useBotsStore((state) => state.bots);

  const presentation = useMemo(
    () => presentApprovals(requests, activeSessionId),
    [requests, activeSessionId]
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [listOpen, setListOpen] = useState(false);
  const [custom, setCustom] = useState('');
  const [answeringId, setAnsweringId] = useState<string | null>(null);
  const mounted = useRef(true);
  const previousActiveSession = useRef(activeSessionId);
  // Integrated-composer focus return: remember whether the response came from
  // the keyboard (pointerdown clears it), then hand focus back after the final
  // request disappears only if focus did not move elsewhere meanwhile.
  const keyboardIntent = useRef(false);
  const shouldRestoreFocus = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // Switching conversations re-focuses the composer on the newly active
  // session; approvals from the old session remain in the pending list.
  useEffect(() => {
    if (previousActiveSession.current === activeSessionId) return;
    previousActiveSession.current = activeSessionId;
    setSelectedId(presentation.selectedId);
  }, [activeSessionId, presentation.selectedId]);

  // Keep the selection valid. New requests only auto-select for the active
  // session; foreign requests stay reachable through the pending list.
  useEffect(() => {
    if (selectedId && presentation.all.some((request) => request.id === selectedId)) return;
    setSelectedId(presentation.selectedId);
  }, [presentation, selectedId]);

  useEffect(() => {
    setCustom('');
  }, [selectedId]);

  const profileNames = useMemo(
    () => Object.fromEntries(bots.map((bot) => [bot.id, bot.title])) as Record<string, string>,
    [bots]
  );

  // The final keyboard answer unmounts the focused control, so focus falls to
  // <body>. Returning it to the composer is appropriate only then; any other
  // focus owner is a deliberate move to another panel/session and is kept.
  useLayoutEffect(() => {
    if (!integrated) return;
    if (presentation.total !== 0) {
      // A new/changed request arrived before the composer came back: the
      // earlier keyboard intent no longer applies to it.
      shouldRestoreFocus.current = false;
      return;
    }
    if (!shouldRestoreFocus.current) return;
    shouldRestoreFocus.current = false;
    const target = restoreFocusRef?.current;
    if (!target || !target.isConnected) return;
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    if (active && active !== document.body && active !== target) return;
    target.focus({ preventScroll: true });
  }, [integrated, presentation, restoreFocusRef]);

  if (!presentation.total) return null;

  const selected = selectedId
    ? presentation.all.find((request) => request.id === selectedId) ?? null
    : null;
  const selectedKind = selected ? classifyApproval(selected) : null;
  const selectedMeta = selectedKind ? approvalKindMeta(selectedKind) : null;
  const answering = Boolean(selected && answeringId === selected.id);
  const expanded = listOpen || (!selected && presentation.otherCount > 0);

  const sourceLabel = (request: ApprovalRequest) =>
    describeApprovalSession(request.sessionId, {
      activeSessionId,
      sessions,
      profileNames,
    });

  const canOpenSession = (request: ApprovalRequest) =>
    Boolean(
      request.sessionId &&
      request.sessionId !== activeSessionId &&
      !request.sessionId.startsWith('bot-') &&
      sessions.some((session) => session.id === request.sessionId)
    );

  /**
   * Single response path for every method. The store-wide claim is synchronous
   * and survives a remount, so double clicks/key repeats cannot send twice.
   */
  const send = (request: ApprovalRequest, outcome: ApprovalOutcome | null) => {
    if (!outcome) return;
    const viaKeyboard = integrated && keyboardIntent.current;
    keyboardIntent.current = false;
    if (!claimApproval(request.id)) return;
    shouldRestoreFocus.current =
      integrated && viaKeyboard && presentation.total === 1;
    setAnsweringId(request.id);
    try {
      if (outcome.cancelled) {
        if (request.respond) request.respond(undefined, undefined, true);
        else cortexEngine.cancelApproval(request.id);
      } else if (outcome.value !== undefined) {
        const approved = outcome.confirmed !== false;
        if (request.respond) request.respond(approved, outcome.value);
        else cortexEngine.respondApproval(request.id, approved, outcome.value);
      } else {
        const approved = outcome.confirmed === true;
        if (request.respond) request.respond(approved);
        else cortexEngine.respondApproval(request.id, approved);
      }
    } finally {
      // Engine methods also resolve; this keeps the store entry gone even for
      // socket-only responders and makes the UI idempotent.
      resolveApproval(request.id);
      if (mounted.current) {
        setAnsweringId(null);
        setCustom('');
      }
    }
  };

  const submitCustom = (request: ApprovalRequest) => {
    // Select answers historically trimmed free-form text; input/editor values
    // are passed through unchanged.
    const value = request.method === 'select' ? custom.trim() : custom;
    send(request, decideApproval(request, { kind: 'value', value }));
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented) return;
    if (event.nativeEvent?.isComposing) return;
    if (event.key === 'Escape' && selected && !answering) {
      event.preventDefault();
      send(selected, decideApproval(selected, { kind: 'cancel' }));
    }
  };

  const requestList = (
    <ul
      className={`m-0 list-none p-0 ${
        integrated ? 'max-h-[min(26vh,10rem)] overflow-y-auto overscroll-contain' : ''
      }`}
    >
      {presentation.all.map((request) => {
        const kind = classifyApproval(request);
        const meta = approvalKindMeta(kind);
        const active = request.id === selectedId;
        return (
          <li
            key={request.id}
            className={`flex flex-wrap items-center gap-2 border-t border-slate-200/80 px-2 py-1.5 first:border-t-0 ${
              active ? 'bg-white/80' : ''
            }`}
          >
            <span
              aria-hidden="true"
              className={`material-symbols-outlined text-[15px] ${toneClass[kind].icon}`}
            >
              {meta.icon}
            </span>
            <button
              type="button"
              onClick={() => {
                setSelectedId(request.id);
                setListOpen(false);
              }}
              className={`min-w-0 flex-1 truncate text-left text-[11px] font-medium text-slate-700 hover:text-blue-700 ${
                integrated
                  ? 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500/40'
                  : ''
              }`}
              title={request.title}
            >
              {request.title || meta.label}
            </button>
            <span className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[9px] font-semibold ${toneClass[kind].badge}`}>
              {meta.shortLabel}
            </span>
            <span className="max-w-[45%] shrink-0 truncate text-[10px] text-slate-500" title={sourceLabel(request)}>
              {sourceLabel(request)}
            </span>
            {canOpenSession(request) && (
              <button
                type="button"
                onClick={() => {
                  if (request.sessionId) useChatStore.getState().setActiveSession(request.sessionId);
                }}
                className={`shrink-0 rounded-lg border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] font-semibold text-slate-600 hover:bg-slate-50 ${
                  integrated
                    ? 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500/40'
                    : ''
                }`}
              >
                打开会话
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );

  return (
    <section
      aria-label="待批准请求"
      aria-live="polite"
      data-approval-count={presentation.total}
      data-approval-selected={selected?.id || undefined}
      data-approval-variant={variant}
      onKeyDownCapture={(event) => {
        if (!integrated) return;
        // Activation keys imply a keyboard response; navigation keys clear a
        // stale intent. Nothing is prevented here, so all existing behavior
        // (including IME composition and child handlers) stays intact.
        keyboardIntent.current =
          event.key === 'Enter' ||
          event.key === ' ' ||
          event.key === 'Spacebar' ||
          event.key === 'Escape';
      }}
      onPointerDownCapture={() => {
        keyboardIntent.current = false;
      }}
      onKeyDown={handleKeyDown}
      className={
        integrated
          ? 'w-full min-w-0 space-y-1.5'
          : 'mb-2 space-y-2'
      }
    >
      {presentation.total > 0 && (presentation.total > 1 || presentation.otherCount > 0 || !selected) && (
        <div
          className={`overflow-hidden ${
            integrated
              ? 'rounded-xl bg-slate-50/80'
              : 'rounded-2xl border border-slate-200/90 bg-slate-50/95 backdrop-blur-md'
          }`}
        >
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setListOpen((value) => !value)}
            className={`flex w-full flex-wrap items-center gap-2 text-left text-[11px] font-semibold text-slate-700 ${
              integrated
                ? 'px-2 py-1.5 hover:bg-slate-100/70'
                : 'px-3 py-2 hover:bg-white/70'
            }`}
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[15px] text-amber-600">
              pending_actions
            </span>
            <span>待批准 {presentation.total}</span>
            {presentation.otherCount > 0 && (
              <span className="rounded-full border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[9px] font-semibold text-amber-700">
                其他会话 / Bot {presentation.otherCount}
              </span>
            )}
            {presentation.securityCount > 0 && (
              <span className="rounded-full border border-rose-200 bg-rose-50 px-1.5 py-0.5 text-[9px] font-semibold text-rose-700">
                安全 {presentation.securityCount}
              </span>
            )}
            <span aria-hidden="true" className="material-symbols-outlined ml-auto text-[15px] text-slate-400">
              {expanded ? 'expand_less' : 'expand_more'}
            </span>
          </button>
          {expanded && requestList}
        </div>
      )}

      {selected && selectedKind && selectedMeta && (
        <div
          data-approval-id={selected.id}
          data-approval-kind={selectedKind}
          aria-busy={answering}
          className={
            integrated
              ? 'min-w-0 pt-0.5'
              : `rounded-2xl border p-3 backdrop-blur-xl ${toneClass[selectedKind].card}`
          }
        >
          <div className="flex items-start gap-2">
            <span
              aria-hidden="true"
              className={`material-symbols-outlined mt-0.5 text-[18px] ${toneClass[selectedKind].icon}`}
            >
              {selectedMeta.icon}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className={`rounded-full border px-1.5 py-0.5 text-[9px] font-semibold ${toneClass[selectedKind].badge}`}>
                  {selectedMeta.label}
                </span>
                {selectedKind === 'security' && (
                  <span className="rounded-full border border-rose-300 bg-white/70 px-1.5 py-0.5 text-[9px] font-semibold text-rose-700">
                    不会自动批准
                  </span>
                )}
                <span className="truncate text-[10px] text-slate-500" title={sourceLabel(selected)}>
                  {sourceLabel(selected)}
                </span>
                {canOpenSession(selected) && (
                  <button
                    type="button"
                    onClick={() => {
                      if (selected.sessionId) useChatStore.getState().setActiveSession(selected.sessionId);
                    }}
                    className="rounded-lg border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] font-semibold text-slate-600 hover:bg-slate-50"
                  >
                    打开会话
                  </button>
                )}
              </div>
              <h4 className="mt-1 text-xs font-bold text-slate-800">{selected.title}</h4>
              <p className="mt-0.5 text-[10px] leading-relaxed text-slate-500">{selectedMeta.description}</p>
            </div>
            <button
              type="button"
              onClick={() => send(selected, decideApproval(selected, { kind: 'cancel' }))}
              disabled={answering}
              className={`grid h-6 w-6 shrink-0 place-items-center rounded-full text-slate-400 disabled:opacity-40 ${
                integrated
                  ? 'hover:bg-slate-100 hover:text-slate-700'
                  : 'hover:bg-white/70 hover:text-slate-700'
              }`}
              title="取消并跳过此请求"
              aria-label="取消并跳过此请求"
            >
              <span aria-hidden="true" className="material-symbols-outlined text-[15px]">close</span>
            </button>
          </div>

          {selected.message && (
            <pre className="mt-2 max-h-[min(30vh,10rem)] overflow-auto whitespace-pre-wrap break-words rounded-xl border border-slate-200/80 bg-slate-50 p-2.5 font-mono text-[10px] leading-relaxed text-slate-700">
              {selected.message}
            </pre>
          )}

          {selected.method === 'select' && (
            <div className="mt-2 space-y-1.5">
              <div
                className={
                  integrated
                    ? 'max-h-[min(28vh,9.5rem)] space-y-1.5 overflow-y-auto overscroll-contain pr-0.5'
                    : 'space-y-1.5'
                }
              >
                {(selected.options || []).map((option, index) => (
                  <button
                    key={`${option}-${index}`}
                    type="button"
                    disabled={answering}
                    onClick={() => send(selected, decideApproval(selected, { kind: 'value', value: option }))}
                    className={`w-full rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-left text-[11px] text-slate-700 transition-colors hover:border-blue-300 hover:bg-blue-50 disabled:opacity-40 ${
                      integrated
                        ? 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500/40'
                        : ''
                    }`}
                  >
                    {option}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-2">
                <input
                  value={custom}
                  onChange={(event) => setCustom(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.nativeEvent?.isComposing || event.keyCode === 229) return;
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      if (!answering) submitCustom(selected);
                    }
                  }}
                  disabled={answering}
                  placeholder="其他答案..."
                  className="min-w-0 flex-1 rounded-xl border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] outline-none focus:ring-2 focus:ring-blue-500/30 disabled:opacity-50"
                />
                <button
                  type="button"
                  onClick={() => submitCustom(selected)}
                  disabled={answering || !custom.trim()}
                  className="rounded-xl bg-blue-600 px-3 py-1.5 text-[11px] font-semibold text-white disabled:opacity-40"
                >
                  提交
                </button>
              </div>
            </div>
          )}

          {(selected.method === 'input' || selected.method === 'editor') && (
            <textarea
              value={custom}
              onChange={(event) => setCustom(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent?.isComposing || event.keyCode === 229) return;
                if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  if (!answering) submitCustom(selected);
                }
              }}
              rows={selected.method === 'editor' ? 5 : 2}
              disabled={answering}
              placeholder="请输入内容..."
              className="mt-2 w-full resize-none rounded-xl border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] outline-none focus:ring-2 focus:ring-blue-500/30 disabled:opacity-50"
            />
          )}

          <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
            {answering && (
              <span role="status" className="mr-auto text-[10px] font-medium text-slate-500">
                正在提交…
              </span>
            )}
            {isValueMethod(selected.method) && (
              <button
                type="button"
                onClick={() => send(selected, decideApproval(selected, { kind: 'cancel' }))}
                disabled={answering}
                className="rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-[11px] font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-40"
              >
                取消
              </button>
            )}
            {!isValueMethod(selected.method) && (
              <button
                type="button"
                onClick={() => send(selected, decideApproval(selected, { kind: 'deny' }))}
                disabled={answering}
                className="rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-[11px] font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-40"
              >
                拒绝
              </button>
            )}
            {isValueMethod(selected.method) ? (
              <button
                type="button"
                onClick={() => submitCustom(selected)}
                disabled={answering || !custom.trim()}
                className="rounded-xl bg-blue-600 px-3 py-1.5 text-[11px] font-semibold text-white shadow-sm disabled:opacity-40"
              >
                提交
              </button>
            ) : (
              <button
                type="button"
                onClick={() => send(selected, decideApproval(selected, { kind: 'allow' }))}
                disabled={answering}
                className="rounded-xl bg-blue-600 px-3 py-1.5 text-[11px] font-semibold text-white shadow-sm disabled:opacity-40"
              >
                允许
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  );
};

export default InlineApproval;
