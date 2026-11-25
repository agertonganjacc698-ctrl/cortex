import React, { useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import { imageUrl } from '../../lib/capabilities';
import { useProfileStore } from '../../store/useProfileStore';
import { GeneratedImageView } from '../workspace/GeneratedImageView';
import { requestWorkbenchSideChat } from '../../lib/workbenchSurface';
import { chatLinkAnchorProps } from '../../lib/chatLinks';
import remarkGfm from 'remark-gfm';
import { useChatStore } from '../../store/useChatStore';
import { useGoalRunStore } from '../../store/useGoalRunStore';
import { useSettingsStore } from '../../store/useSettingsStore';
import type { Message } from '../../types';
import { cortexEngine } from '../../lib/cortexEngine';
import {
  chatTurnContextKey,
  createChatTurnController,
  type ChatTurnContext,
  type ChatTurnController,
  type ChatTurnFailure,
} from './chatTurnActions';
import { TurnActivity } from './TurnActivity';
import { WorkingDots } from './TurnStepsCard';
import { formatElapsedDuration } from './ToolCallGroup';
import { TurnDeliverables } from './TurnDeliverables';
import { StartPage } from './StartPage';
import { RunPanel } from './RunPanel';
import {
  GoalFromMessage,
  GoalMessageActions,
  isGoalSourceMessage,
} from './GoalFromMessage';
import { AppErrorBoundary } from '../layout/AppErrorBoundary';

import { RichBlock, prepareFlow } from './RichBlock';
import { MindmapLite } from './MindmapLite';
import { MermaidDiagram } from './MermaidDiagram';
import {
  AnswerDisplayContext,
  answerDisplayPreference,
  mermaidFlowToText,
  resolveAnswerDisplayPreferences,
  useAnswerDisplayPreference,
} from './answerDisplay';

const SHELL_LANGUAGES = new Set([
  'bash',
  'sh',
  'zsh',
  'shell',
  'shellscript',
  'fish',
  'ksh',
  'dash',
  'cmd',
  'bat',
  'pwsh',
  'powershell',
]);

const PROCEDURE_CLASS = 'cortex-procedure';
const PROCEDURE_COMMAND_CLASS = 'cortex-procedure-command';
const STEP_COMMAND_CLASS = 'cortex-step-command';

// Special fences keep their dedicated renderers and never qualify a numbered
// step for the procedure card.
const SPECIAL_FENCE_LANGUAGES = new Set(['cortex-block', 'mermaid', 'mindmap']);
const PROSE_FENCE_LANGUAGES = new Set(['text', 'txt', 'plaintext']);

type MarkdownNode = {
  type?: string;
  ordered?: boolean;
  lang?: string | null;
  children?: MarkdownNode[];
  data?: {
    hName?: string;
    hProperties?: Record<string, unknown>;
  };
};

function firstLanguageToken(language: unknown): string | undefined {
  if (typeof language !== 'string') return undefined;
  const token = language.trim().split(/\s+/)[0];
  return token || undefined;
}

function normalizeLanguage(language: unknown): string | undefined {
  return firstLanguageToken(language)?.toLowerCase();
}

function isShellLanguage(language: unknown): boolean {
  const normalized = normalizeLanguage(language);
  return Boolean(normalized && SHELL_LANGUAGES.has(normalized));
}

function isSpecialFenceLanguage(language: unknown): boolean {
  const normalized = normalizeLanguage(language);
  return Boolean(normalized && SPECIAL_FENCE_LANGUAGES.has(normalized));
}

function fenceLanguageFromClassName(className: string): string | undefined {
  const match = /(?:^|\s)language-([^\s]+)/.exec(className);
  return match ? match[1] : undefined;
}

function hasClassName(className: string, target: string): boolean {
  return className.split(/\s+/).includes(target);
}

function collectStepCodeBlocks(
  node: MarkdownNode,
  codes: MarkdownNode[] = []
): MarkdownNode[] {
  for (const child of node.children ?? []) {
    // Nested lists keep their own step scope.
    if (child.type === 'list') continue;
    // `lang` is null for unlabeled fences; those are ordinary display code too.
    if (child.type === 'code' && !isSpecialFenceLanguage(child.lang)) {
      codes.push(child);
    }
    if (child.children?.length) {
      collectStepCodeBlocks(child, codes);
    }
  }
  return codes;
}

function markProcedureSteps(list: MarkdownNode): boolean {
  let hasOrdinaryCode = false;
  for (const item of list.children ?? []) {
    if (item.type !== 'listItem') continue;
    const codes = collectStepCodeBlocks(item);
    if (codes.length === 0) continue;
    hasOrdinaryCode = true;
    for (const code of codes) {
      const data = (code.data ||= {});
      const currentClass = data.hProperties?.className;
      const classes = Array.isArray(currentClass)
        ? currentClass.map((value) => String(value))
        : typeof currentClass === 'string'
          ? currentClass.split(/\s+/).filter(Boolean)
          : [];
      const languageToken = firstLanguageToken(code.lang);
      data.hProperties = {
        ...data.hProperties,
        // mdast-to-hast otherwise owns the language class, so preserve it.
        // Unlabeled fences have no language class to preserve.
        className: Array.from(
          new Set([
            ...(languageToken ? [`language-${languageToken}`] : []),
            ...classes,
            STEP_COMMAND_CLASS,
          ])
        ),
      };
    }
  }
  return hasOrdinaryCode;
}

// Group a top-level heading with the ordered list immediately below it when
// that list contains any ordinary fenced code step (including unlabeled code).
// The wrapper is only semantic data: the original heading, list start number,
// items, text, and code contents stay untouched.
function remarkProcedureGroups() {
  return (tree: any) => {
    const children = tree?.children as MarkdownNode[] | undefined;
    if (!Array.isArray(children)) return;
    let index = 0;
    while (index < children.length - 1) {
      const heading = children[index];
      const list = children[index + 1];
      if (
        heading?.type !== 'heading' ||
        list?.type !== 'list' ||
        !list.ordered ||
        !markProcedureSteps(list)
      ) {
        index += 1;
        continue;
      }
      children.splice(index, 2, {
        type: 'blockquote',
        children: [heading, list],
        data: {
          hName: 'section',
          hProperties: { className: [PROCEDURE_CLASS] },
        },
      });
      index += 1;
    }
  };
}

// Every ordinary fenced block is display data with one compact, light,
// default-collapsed disclosure. Shell fences use command wording; every other
// language and unlabeled fences use code wording. The same control renders
// inline inside a numbered procedure step so each step keeps its disclosure
// in place. Copy feedback and keyboard handling match the prior command card.
const CodeDisclosure: React.FC<{
  language?: string;
  value: string;
  variant?: 'default' | 'inline';
}> = ({ language, value, variant = 'default' }) => {
  const isInline = variant === 'inline';
  const isShell = isShellLanguage(language);
  const noun = isShell ? '命令' : '代码';
  const languageBadge = firstLanguageToken(language);
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const copyTimer = useRef<number | undefined>(undefined);
  const panelId = React.useId();

  useEffect(() => () => window.clearTimeout(copyTimer.current), []);

  const handleCopy = async () => {
    window.clearTimeout(copyTimer.current);
    setCopied(false);
    setCopyFailed(false);
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      copyTimer.current = window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopyFailed(true);
    }
  };

  const lineCount = value ? value.split('\n').length : 0;
  const firstLine = value
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean) || '';
  const collapsedPreview =
    !open && firstLine
      ? firstLine.length > 48
        ? `${firstLine.slice(0, 47)}…`
        : firstLine
      : '';

  return (
    <div
      className={
        isInline
          ? `${PROCEDURE_COMMAND_CLASS} my-1`
          : 'my-2 min-w-0'
      }
    >
      <div className="group flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <button
          type="button"
          onClick={() => setOpen((previous) => !previous)}
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          aria-label={open ? `收起${noun}` : `查看${noun}`}
          className={
            isInline
              ? 'inline-flex min-w-0 max-w-full items-center gap-1 text-[11px] font-medium text-blue-600 transition-colors hover:text-blue-700 cursor-pointer'
              : 'inline-flex min-w-0 max-w-full items-center gap-1.5 text-[11px] font-medium text-slate-500 transition-colors hover:text-slate-700 cursor-pointer'
          }
        >
          {isInline ? (
            <span
              aria-hidden="true"
              className={`material-symbols-outlined shrink-0 text-[15px] transition-transform ${
                open ? 'rotate-90' : ''
              }`}
              style={{ fontVariationSettings: "'FILL' 1" }}
            >
              play_arrow
            </span>
          ) : (
            <span
              aria-hidden="true"
              className="material-symbols-outlined shrink-0 text-[14px] text-slate-400"
            >
              {isShell ? 'terminal' : 'code'}
            </span>
          )}
          <span className="shrink-0">{open ? `收起${noun}` : `查看${noun}`}</span>
          {!isInline && (
            <>
              {languageBadge && (
                <span className="shrink-0 font-mono text-[9px] uppercase tracking-wide text-slate-400">
                  {languageBadge}
                </span>
              )}
              {collapsedPreview && (
                <span className="min-w-0 truncate font-mono text-[10px] font-normal text-slate-400">
                  {collapsedPreview}
                </span>
              )}
              {!open && lineCount > 1 && (
                <span className="shrink-0 font-mono text-[9.5px] font-normal text-slate-400">
                  ({lineCount} 行)
                </span>
              )}
              <span
                aria-hidden="true"
                className={`material-symbols-outlined shrink-0 text-[14px] text-slate-400 transition-transform ${
                  open ? 'rotate-180' : ''
                }`}
              >
                expand_more
              </span>
            </>
          )}
        </button>
        <button
          type="button"
          onClick={handleCopy}
          aria-label={copied ? `${noun}已复制` : `复制${noun}`}
          className={`inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] transition-all cursor-pointer ${
            copied
              ? 'bg-emerald-50 font-medium text-emerald-600'
              : open
                ? 'text-slate-500 hover:bg-slate-200/60 hover:text-slate-700'
                : 'text-slate-400 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:bg-slate-200/60 hover:text-slate-700'
          }`}
        >
          <span
            aria-hidden="true"
            className="material-symbols-outlined text-[13px]"
          >
            {copied ? 'check' : 'content_copy'}
          </span>
          <span aria-live="polite">{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      {open && (
        <pre
          id={panelId}
          tabIndex={0}
          className="cortex-reveal mt-1.5 max-h-64 max-w-full overflow-auto rounded-lg border border-slate-200/70 bg-slate-50 px-2.5 py-1.5 font-mono text-[11px] leading-relaxed text-slate-600 whitespace-pre select-text focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500/30"
        >
          <code>{value}</code>
        </pre>
      )}
      {open && copyFailed && (
        <p role="status" className="mt-1 text-xs text-slate-600">
          复制失败，请选中{noun}后手动复制。
        </p>
      )}
    </div>
  );
};

const CIRCLED_DIGITS = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳';

function normalizeCircledNumbers(source: string): string {
  let inFence = false;
  return source
    .split('\n')
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) {
        inFence = !inFence;
        return line;
      }
      if (inFence) return line;
      const match = line.match(/^(\s*)([①-⑳])\s*(.*)$/);
      if (!match) return line;
      const number = CIRCLED_DIGITS.indexOf(match[2]) + 1;
      return `${match[1]}${number}. ${match[3]}`;
    })
    .join('\n');
}

// Renderer identities stay module-stable so a stream-state flip never remounts
// the markdown tree (which would close code disclosures and reset mind-map
// views). The streaming flag travels per MarkdownContent instance through this
// context, so sibling messages never observe each other's stream state.
const MarkdownStreamingContext = React.createContext(false);

const TABLE_POSITIVE_STATUS = new Set([
  '允许',
  '通过',
  '已通过',
  '支持',
  '已完成',
  '可用',
  '正常',
  '已启用',
  '是',
  'Pass',
  'PASS',
  'Allowed',
  'Yes',
]);
const TABLE_NEGATIVE_STATUS = new Set([
  '禁止',
  '未通过',
  '失败',
  '不支持',
  '驳回',
  '异常',
  '禁用',
  '否',
  'Fail',
  'FAIL',
  'Denied',
  'No',
]);
const TABLE_WARNING_STATUS = new Set([
  '待确认',
  '待验收',
  '保留观察',
  '观察',
  '部分支持',
  '进行中',
  '待处理',
  'Pending',
]);

function tableStatusPillClass(children: React.ReactNode): string | null {
  if (typeof children !== 'string') return null;
  const trimmed = children.trim();
  if (!trimmed || trimmed.length > 12) return null;
  if (TABLE_POSITIVE_STATUS.has(trimmed)) {
    return 'inline-flex items-center rounded-full bg-emerald-50 px-2.5 py-0.5 text-[12px] font-medium text-emerald-700';
  }
  if (TABLE_NEGATIVE_STATUS.has(trimmed)) {
    return 'inline-flex items-center rounded-full bg-rose-50 px-2.5 py-0.5 text-[12px] font-medium text-rose-700';
  }
  if (TABLE_WARNING_STATUS.has(trimmed)) {
    return 'inline-flex items-center rounded-full bg-amber-50 px-2.5 py-0.5 text-[12px] font-medium text-amber-700';
  }
  return null;
}

// The pre entry point owns special-block routing and every ordinary fenced
// code block. It reads the raw hast props from the pending code element, so
// single-line, unlabeled, and non-shell fenced code all take the same path.
const MARKDOWN_COMPONENTS: Components = {
  // Chat links never navigate the main WebView. The shared resolver routes
  // localhost to the local workbench browser and web URLs to a manual tab;
  // anchors keep their in-page behavior.
  a({ children, href }) {
    return <a {...chatLinkAnchorProps(href)}>{children}</a>;
  },
  table({ children }) {
    return (
      <div className="cortex-table-wrap">
        <table>{children}</table>
      </div>
    );
  },
  td({ children }) {
    const preferProse = useAnswerDisplayPreference().preferProse;
    const pillClass = !preferProse ? tableStatusPillClass(children) : null;
    return (
      <td>
        {pillClass ? (
          <span className={pillClass} data-status-pill="true">
            {children}
          </span>
        ) : (
          children
        )}
      </td>
    );
  },
  pre({ children, node }) {
    const isStreaming = React.useContext(MarkdownStreamingContext);
    // Incidental mind maps in a prose message keep their labels but lose the
    // map surface, controls, and indentation tree.
    const preferProse = useAnswerDisplayPreference().preferProse;
    const child: any = React.Children.toArray(children)[0];
    if (!React.isValidElement(child)) return <pre>{children}</pre>;
    const childProps = child.props as any;
    const className = String(childProps?.className || '');
    const raw = String(childProps?.children ?? '').replace(/\n$/, '');
    const language = fenceLanguageFromClassName(className);
    const normalizedLanguage = normalizeLanguage(language);
    if (normalizedLanguage === 'cortex-block' || normalizedLanguage === 'cortex_block') {
      return (
        <RichBlock
          raw={raw}
          isStreaming={isStreaming}
          keyHint={
            childProps?.node?.position?.start?.line ??
            (node as any)?.position?.start?.line
          }
        />
      );
    }
    if (normalizedLanguage === 'mindmap') {
      return (
        <MindmapLite
          value={raw}
          streaming={isStreaming}
          plain={preferProse}
        />
      );
    }
    if (normalizedLanguage === 'mermaid') {
      // Mind maps use a connected native layout so they stream without
      // loading the heavy Mermaid engine.
      const codeMeta = String(childProps?.node?.data?.meta || '');
      if (/^\s*mindmap\b/i.test(raw) || /\bmindmap\b/i.test(codeMeta)) {
        return (
          <MindmapLite
            value={raw}
            streaming={isStreaming}
            plain={preferProse}
          />
        );
      }
      if (preferProse) {
        const lines = mermaidFlowToText(raw);
        if (lines.length > 0) {
          return (
            <ol className="cortex-answer-plain-flow-steps my-2 list-decimal space-y-1 pl-5 text-slate-700">
              {lines.map((line, index) => (
                <li key={`mermaid-plain-${index}`}>{line}</li>
              ))}
            </ol>
          );
        }
        return <CodeDisclosure language={language} value={raw} />;
      }
      return <MermaidDiagram value={prepareFlow(raw)} streaming={isStreaming} />;
    }
    if (preferProse && (!normalizedLanguage || PROSE_FENCE_LANGUAGES.has(normalizedLanguage))) {
      return <p className="whitespace-pre-wrap break-words">{raw}</p>;
    }
    // No language or type heuristics here: anything that is not a special
    // diagram/RichBlock fence is ordinary display code.
    return (
      <CodeDisclosure
        language={language}
        value={raw}
        variant={
          hasClassName(className, STEP_COMMAND_CLASS) ? 'inline' : 'default'
        }
      />
    );
  },
  code({ node, className, children, ...props }) {
    // mdast-to-hast appends a newline to fenced/indented code (except empty
    // blocks); inline code cannot contain one. That structural signal keeps
    // unlabeled single-line fences out of the inline renderer. Block routing
    // itself belongs to pre above.
    if (String(children).endsWith('\n')) {
      return <code className={className}>{children}</code>;
    }
    return (
      <code
        className="rounded-md bg-slate-100/80 px-1.5 py-0.5 font-mono text-[0.84em] text-slate-700"
        {...props}
      >
        {children}
      </code>
    );
  },
};

const PROSE_REMARK_PLUGINS = [remarkGfm];
const RICH_REMARK_PLUGINS = [remarkGfm, remarkProcedureGroups];

const STREAMING_PARTIAL_SPECIAL_FENCE_RE =
  /(?:^|\n)[ \t]*```[ \t]*(?:c(?:o(?:r(?:t(?:e(?:x(?:[-_](?:b(?:l(?:o(?:c(?:k)?)?)?)?)?)?)?)?)?)?)?|m(?:e(?:r(?:m(?:a(?:i(?:d)?)?)?)?)?|i(?:n(?:d(?:m(?:a(?:p)?)?)?)?)?)?)[ \t]*$/i;

export const MarkdownContent = React.memo(function MarkdownContent({
  content,
  isStreaming = false,
  preferProse = false,
}: {
  content: string;
  isStreaming?: boolean;
  /**
   * Message-scoped presentation preference from the owning user turn. When
   * true, incidental rich blocks keep their semantic text but drop card/map
   * surfaces. The provider value is one of two frozen singletons, so token
   * streaming never changes its identity.
   */
  preferProse?: boolean;
}) {
  const displayPreference = answerDisplayPreference(preferProse);
  const fenceMatches = [
    ...content.matchAll(/(?:^|\n)[ \t]*```[ \t]*(mermaid|cortex-block|mindmap)\b/gi),
  ];
  const lastFence = fenceMatches[fenceMatches.length - 1];
  const hasOpenFence =
    Boolean(lastFence) &&
    !content.slice((lastFence.index || 0) + lastFence[0].length).includes('```');
  const displayContent = preferProse ? content : normalizeCircledNumbers(content);
  let renderContent: string;
  if (hasOpenFence) {
    // Strip partial closing backticks (1-2 ticks) while the closing ``` streams in
    // so RichBlock/Mermaid/Mindmap raw payload stays clean and never collapses mid-close.
    const cleanOpenBody = displayContent.replace(/\n[ \t]*`{1,2}[ \t]*$/, '');
    renderContent = `${cleanOpenBody}\n\`\`\``;
  } else if (
    isStreaming &&
    STREAMING_PARTIAL_SPECIAL_FENCE_RE.test(displayContent) &&
    (displayContent.match(/(?:^|\n)[ \t]*```/g)?.length ?? 0) % 2 === 1
  ) {
    // Hold back a half-streamed ```cortex-block / ```mermaid / ```mindmap opener
    // so it does not flash as a plain code box before switching to the rich renderer.
    renderContent = displayContent.replace(STREAMING_PARTIAL_SPECIAL_FENCE_RE, '');
  } else {
    renderContent = displayContent;
  }
  return (
    <div className="cortex-answer text-slate-800">
      <MarkdownStreamingContext.Provider value={isStreaming}>
        <AnswerDisplayContext.Provider value={displayPreference}>
          <ReactMarkdown
            remarkPlugins={preferProse ? PROSE_REMARK_PLUGINS : RICH_REMARK_PLUGINS}
            components={MARKDOWN_COMPONENTS}
          >
            {renderContent}
          </ReactMarkdown>
        </AnswerDisplayContext.Provider>
      </MarkdownStreamingContext.Provider>
    </div>
  );
});

const EMPTY_MESSAGES: Message[] = [];

// FloatingInput publishes the dock's measured height on the shared chat parent
// (see its dockRef effect). Both scrollers reserve exactly that much bottom
// space and equivalent scroll padding; 11rem matches the previous pb-44
// baseline until the observer reports (and when no dock is mounted).
const FLOATING_DOCK_BOTTOM_SPACE: React.CSSProperties = {
  paddingBottom: 'var(--cortex-floating-dock-height, 11rem)',
  scrollPaddingBottom: 'var(--cortex-floating-dock-height, 11rem)',
};

export const ChatContainer: React.FC = () => {
  // Derive messages from the active session. A store-level `messages` getter
  // is copied by value on every setState and never updates React.
  const activeSessionId = useChatStore((s) => s.activeSessionId);
  const profileId = useProfileStore((s) => s.currentProfileId);
  const messages = useChatStore(
    (s) =>
      s.sessions.find((session) => session.id === s.activeSessionId)?.messages ??
      EMPTY_MESSAGES
  );
  // One preference per assistant message, paired with its own latest user
  // turn in this session. Historical/imported turns stay default; the last prompt is
  // never applied retroactively. Recomputing on a new message array is cheap
  // and still yields the same singleton values for unchanged turns.
  const answerDisplayPreferences = useMemo(
    () => resolveAnswerDisplayPreferences(messages),
    [messages]
  );
  const isStreaming = useChatStore((s) =>
    Boolean(s.activeSessionId && s.streamingSessions[s.activeSessionId])
  );
  const streamingStartedAt = useChatStore((s) =>
    s.activeSessionId ? s.streamingStartedAt[s.activeSessionId] || 0 : 0
  );
  const isStreamingRef = useRef(isStreaming);
  isStreamingRef.current = isStreaming;
  const setIsScrolledUp = useChatStore((s) => s.setIsScrolledUp);

  const containerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const userScrolledUpRef = useRef(false);
  const lastScrollTopRef = useRef(0);
  const isProgrammaticScrollRef = useRef(false);
  const isSmoothScrollingRef = useRef(false);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [selection, setSelection] = useState('');
  const [pendingTurnKeys, setPendingTurnKeys] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const [turnFailure, setTurnFailure] = useState<ChatTurnFailure | null>(null);
  const [goalFormMessageId, setGoalFormMessageId] = useState<string | null>(null);
  const contextEpochRef = useRef(0);
  const lastContextKeyRef = useRef<string>(
    chatTurnContextKey({
      sessionId: activeSessionId,
      profileId: profileId || 'default',
    })
  );
  const turnControllerRef = useRef<ChatTurnController | null>(null);

  const getCurrentTurnContext = (): ChatTurnContext => {
    const chat = useChatStore.getState();
    return {
      sessionId: chat.activeSessionId,
      profileId: useProfileStore.getState().currentProfileId || 'default',
      epoch: contextEpochRef.current,
    };
  };

  // Completion of a rewind must never touch a conversation the user switched
  // to (or switched away from and back to) while the RPC was in flight. Track
  // an epoch for the active session+Profile pair, independent of React render
  // timing so a switch immediately before/after a click is still observed.
  useEffect(() => {
    const readContextKey = () =>
      chatTurnContextKey({
        sessionId: useChatStore.getState().activeSessionId,
        profileId: useProfileStore.getState().currentProfileId || 'default',
      });
    lastContextKeyRef.current = readContextKey();
    const bumpEpochOnContextChange = () => {
      const nextKey = readContextKey();
      if (nextKey === lastContextKeyRef.current) return;
      lastContextKeyRef.current = nextKey;
      contextEpochRef.current += 1;
    };
    const unsubscribeChat = useChatStore.subscribe(bumpEpochOnContextChange);
    const unsubscribeProfile = useProfileStore.subscribe(bumpEpochOnContextChange);
    return () => {
      unsubscribeChat();
      unsubscribeProfile();
    };
  }, []);

  const clearTurnFailure = () => {
    const key = chatTurnContextKey(getCurrentTurnContext());
    setTurnFailure((previous) =>
      previous && previous.contextKey === key ? null : previous
    );
  };

  // An open inline goal form belongs to one message in one profile+session.
  // Close it (and thereby drop its captured scope) on any context switch;
  // in-flight confirmations also check the epoch, so a switch-away-and-back
  // can never publish a stale result.
  useEffect(() => {
    setGoalFormMessageId(null);
  }, [activeSessionId, profileId]);

  useEffect(() => {
    const readSelection = () => {
      const range = window.getSelection();
      setSelection(range?.anchorNode && range.focusNode && contentRef.current?.contains(range.anchorNode)
        && contentRef.current.contains(range.focusNode) ? range.toString().trim().slice(0, 8000) : '');
    };
    document.addEventListener('selectionchange', readSelection);
    return () => document.removeEventListener('selectionchange', readSelection);
  }, []);

  const activeGoal = useGoalRunStore((s) => s.goal);
  const ACTIVE_GOAL_LIVE_STATUSES = useMemo(
    () => new Set(['draft', 'planning', 'running', 'verifying']),
    []
  );
  const isGoalActiveForScope = Boolean(
    activeGoal &&
      activeGoal.sessionId === activeSessionId &&
      activeGoal.profileId === profileId &&
      ACTIVE_GOAL_LIVE_STATUSES.has(activeGoal.status)
  );

  useEffect(() => {
    if (!isStreaming && !isGoalActiveForScope) {
      setElapsedSeconds(0);
      return;
    }
    const goalStartMs = activeGoal?.startedAt ? Date.parse(activeGoal.startedAt) : NaN;
    const startedAt = isStreaming
      ? streamingStartedAt || Date.now()
      : Number.isFinite(goalStartMs)
        ? goalStartMs
        : Date.now();
    const update = () => {
      setElapsedSeconds(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    };
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [isStreaming, isGoalActiveForScope, activeGoal?.startedAt, activeSessionId, streamingStartedAt]);

  const prevMessagesLenRef = useRef(messages.length);
  const prevSessionIdRef = useRef(activeSessionId);
  // Snapshot message ids that already existed when entering a session so
  // switching between conversations never replays bubble entrance animations
  // across the entire history.
  const initialSessionIdsRef = useRef<{ sessionId: string | null; ids: Set<string> }>({
    sessionId: activeSessionId,
    ids: new Set(messages.map((m) => m.id)),
  });
  if (initialSessionIdsRef.current.sessionId !== activeSessionId) {
    initialSessionIdsRef.current = {
      sessionId: activeSessionId,
      ids: new Set(messages.map((m) => m.id)),
    };
  }

  const handleCopyMessage = (msgId: string, text: string) => {
    navigator.clipboard.writeText(text);
    setCopiedMsgId(msgId);
    setTimeout(() => setCopiedMsgId(null), 1800);
  };

  const editUserMessage = (message: Message) => {
    clearTurnFailure();
    void turnControllerRef.current?.editUserMessage(message);
  };

  const regenerate = (message: Message) => {
    clearTurnFailure();
    void turnControllerRef.current?.regenerate(message);
  };

  const scrollToBottom = (behavior: ScrollBehavior = 'instant') => {
    const el = containerRef.current;
    if (!el) return;
    if (behavior === 'smooth') {
      isSmoothScrollingRef.current = true;
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    } else {
      isProgrammaticScrollRef.current = true;
      el.scrollTop = el.scrollHeight;
      lastScrollTopRef.current = el.scrollTop;
      requestAnimationFrame(() => {
        isProgrammaticScrollRef.current = false;
      });
    }
  };

  // Reset scroll lock & snap to bottom
  const snapToBottom = (smooth = false) => {
    userScrolledUpRef.current = false;
    setIsScrolledUp(false);
    scrollToBottom(smooth ? 'smooth' : 'instant');
  };

  if (!turnControllerRef.current) {
    turnControllerRef.current = createChatTurnController(
      {
        currentContext: getCurrentTurnContext,
        sessionMessages: (sessionId) =>
          useChatStore
            .getState()
            .sessions.find((session) => session.id === sessionId)?.messages,
        isSessionStreaming: (sessionId) =>
          Boolean(useChatStore.getState().streamingSessions[sessionId]),
        truncateMessagesFrom: (messageId) =>
          useChatStore.getState().truncateMessagesFrom(messageId),
        setDraftPrompt: (text) => useChatStore.getState().setDraftPrompt(text),
        reasoningLevel: () => useSettingsStore.getState().reasoningLevel ?? 1,
        rewind: (isStillCurrent) =>
          cortexEngine.rewindBeforeLastUser(1, isStillCurrent),
        sendPrompt: (text, attachments, reasoningLevel, options) =>
          cortexEngine.sendPrompt(text, attachments, reasoningLevel, options),
      },
      {
        onPendingChange: (contextKey, pending) => {
          setPendingTurnKeys((previous) => {
            const next = new Set(previous);
            if (pending) next.add(contextKey);
            else next.delete(contextKey);
            return next;
          });
        },
        onFailure: (failure) => setTurnFailure(failure),
        onTurnCommitted: (kind) => {
          if (kind === 'regenerate') snapToBottom(false);
        },
      }
    );
  }

  // Listen for global force scroll / send events
  useEffect(() => {
    const handleForceScroll = (e: Event) => {
      const isSmooth = Boolean((e as CustomEvent)?.detail?.smooth);
      snapToBottom(isSmooth);
    };
    window.addEventListener('cortex-chat-scroll-to-bottom', handleForceScroll);
    return () => window.removeEventListener('cortex-chat-scroll-to-bottom', handleForceScroll);
  }, []);

  // When switching sessions or message count increases, force snap to bottom
  useEffect(() => {
    const isNewSession = activeSessionId !== prevSessionIdRef.current;
    prevSessionIdRef.current = activeSessionId;

    const isLengthIncreased = messages.length > prevMessagesLenRef.current;
    prevMessagesLenRef.current = messages.length;

    if (isNewSession || isLengthIncreased) {
      snapToBottom(false);
      return;
    }

    // Normal streaming output update: keep pinned to bottom if user hasn't scrolled up
    if (!userScrolledUpRef.current) {
      scrollToBottom('instant');
    }
  }, [messages, activeSessionId, isStreaming]);

  const hasUserMessages = messages.some((m) => m.role === 'user');
  const currentTurnKey = chatTurnContextKey({
    sessionId: activeSessionId,
    profileId: profileId || 'default',
  });
  const turnActionPending = pendingTurnKeys.has(currentTurnKey);
  const visibleTurnFailure =
    turnFailure && turnFailure.contextKey === currentTurnKey
      ? turnFailure
      : null;

  // ResizeObserver tracks streaming content growth only. When idle, expanding
  // a process drawer, thinking block, code block, or mindmap must never yank
  // the user's scroll position back to the bottom.
  useEffect(() => {
    const contentEl = contentRef.current;
    if (!contentEl) return;

    const resizeObserver = new ResizeObserver(() => {
      if (isStreamingRef.current && !userScrolledUpRef.current) {
        scrollToBottom('instant');
      }
    });

    resizeObserver.observe(contentEl);
    return () => resizeObserver.disconnect();
  }, [hasUserMessages, activeSessionId]);

  const handleScroll = () => {
    const el = containerRef.current;
    if (!el) return;

    const currentScrollTop = el.scrollTop;
    const distanceToBottom = el.scrollHeight - currentScrollTop - el.clientHeight;

    // If this was our own programmatic scroll, ignore
    if (isProgrammaticScrollRef.current) {
      lastScrollTopRef.current = currentScrollTop;
      return;
    }

    // Reached bottom
    if (distanceToBottom <= 40) {
      isSmoothScrollingRef.current = false;
      userScrolledUpRef.current = false;
      setIsScrolledUp(false);
    } else if (!isSmoothScrollingRef.current) {
      // If scrollTop decreased, user explicitly scrolled UP
      if (currentScrollTop < lastScrollTopRef.current - 5) {
        userScrolledUpRef.current = true;
        setIsScrolledUp(true);
      }
    }

    lastScrollTopRef.current = currentScrollTop;
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    const el = containerRef.current;
    if (!el) return;
    // Ignore wheel scrolling that is being handled by an inner scrollable view
    // (e.g., mindmap canvas, mermaid viewport, expanded thinking/code panel).
    let node = e.target as HTMLElement | null;
    while (node && node !== el) {
      if (node.scrollHeight > node.clientHeight + 2) {
        const style = window.getComputedStyle(node);
        if (style.overflowY === 'auto' || style.overflowY === 'scroll') {
          const canScrollUp = e.deltaY < 0 && node.scrollTop > 0;
          const canScrollDown =
            e.deltaY > 0 &&
            node.scrollTop + node.clientHeight < node.scrollHeight - 1;
          if (canScrollUp || canScrollDown) return;
        }
      }
      node = node.parentElement;
    }

    if (e.deltaY < 0 && el.scrollHeight > el.clientHeight + 2) {
      // User wheel scrolled up to read history
      isSmoothScrollingRef.current = false;
      userScrolledUpRef.current = true;
      setIsScrolledUp(true);
    } else if (e.deltaY > 0) {
      const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (distanceToBottom <= 40) {
        isSmoothScrollingRef.current = false;
        userScrolledUpRef.current = false;
        setIsScrolledUp(false);
      }
    }
  };

  return (
    <div className="relative flex-1 min-h-0 flex flex-col overflow-hidden">
      {hasUserMessages && selection && <button type="button" onMouseDown={(event) => event.preventDefault()}
        className="absolute right-4 top-2 z-20 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-blue-700 shadow-sm hover:bg-blue-50"
        onClick={() => {
          requestWorkbenchSideChat('', selection);
          window.getSelection()?.removeAllRanges();
          setSelection('');
        }}>用所选内容问侧聊</button>}
      <div
        ref={containerRef}
        onScroll={hasUserMessages ? handleScroll : undefined}
        onWheel={hasUserMessages ? handleWheel : undefined}
        style={FLOATING_DOCK_BOTTOM_SPACE}
        className="cortex-chat-scroll flex-1 overflow-y-auto flex flex-col no-scrollbar select-text bg-transparent"
      >
        {!hasUserMessages ? (
          <StartPage />
        ) : (
        /* Symmetrically aligned with max-w-3xl mx-auto px-4 */
        <div ref={contentRef} className="w-full max-w-3xl mx-auto px-4 pt-6 flex flex-col gap-6">
        {messages.map((msg, idx) => {
          const isUser = msg.role === 'user';

          if (isUser) {
            const isFreshMessage = !initialSessionIdsRef.current.ids.has(msg.id);
            return (
              <div
                key={msg.id}
                id={`cortex-user-message-${msg.id}`}
                className={`flex flex-col items-end self-end max-w-[80%] ml-auto gap-1.5 ${
                  isFreshMessage ? 'ios-message-spring' : ''
                }`}
              >
                <div className="bg-[#f4f4f4] rounded-2xl px-4 py-2.5 text-slate-800 text-sm leading-relaxed border border-slate-200/60 shadow-xs">
                  <p className="whitespace-pre-wrap">{msg.content}</p>
                  {msg.attachments && msg.attachments.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {msg.attachments.map((attachment) => (
                        <span
                          key={attachment.id}
                          className="inline-flex items-center gap-1 rounded-lg bg-white/80 border border-slate-200 px-2 py-0.5 text-[10px] text-slate-600"
                        >
                          <span className="material-symbols-outlined text-[12px] text-blue-500">
                            {attachment.type?.startsWith('image') ? 'image' : 'description'}
                          </span>
                          <span className="max-w-[160px] truncate">{attachment.name}</span>
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                {/* Action icons below user message */}
                <div className="flex items-center gap-1 text-slate-400 text-xs">
                  <button
                    type="button"
                    onClick={() => handleCopyMessage(msg.id, msg.content)}
                    aria-label={copiedMsgId === msg.id ? '已复制' : '复制消息'}
                    className={`rounded-md px-1.5 py-1 transition-colors cursor-pointer ios-spring-press-subtle flex items-center gap-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 ${
                      copiedMsgId === msg.id
                        ? 'bg-emerald-50 text-emerald-600 font-medium'
                        : 'hover:bg-slate-100/90 hover:text-slate-700'
                    }`}
                    title={copiedMsgId === msg.id ? '已复制' : '复制'}
                  >
                    <span className="material-symbols-outlined text-[15px] animate-in fade-in zoom-in-75 duration-150">
                      {copiedMsgId === msg.id ? 'check' : 'content_copy'}
                    </span>
                    {copiedMsgId === msg.id && (
                      <span className="text-[10px] animate-in fade-in slide-in-from-left-1 duration-150">已复制</span>
                    )}
                  </button>
                  <GoalMessageActions
                    message={msg}
                    sessionId={activeSessionId}
                    onOpen={() => setGoalFormMessageId(msg.id)}
                  />
                  {!messages
                    .slice(idx + 1)
                    .some((item) => item.role === 'user') && (
                    <button
                      type="button"
                      onClick={() => editUserMessage(msg)}
                      disabled={isStreaming || turnActionPending}
                      aria-label="编辑并重新发送"
                      className="rounded-md px-1.5 py-1 hover:bg-slate-100/90 hover:text-slate-700 transition-colors cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed ios-spring-press-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30"
                      title={
                        turnActionPending ? '正在回滚会话，请稍候' : '编辑并重新发送'
                      }
                    >
                      <span className="material-symbols-outlined text-[15px]">edit</span>
                    </button>
                  )}
                </div>

                {/* Inline goal confirmation lives in this message's own column,
                    right below its action row. Opening it makes no requests. */}
                {goalFormMessageId === msg.id &&
                  activeSessionId &&
                  isGoalSourceMessage(msg) && (
                  <GoalFromMessage
                    message={msg}
                    sessionId={activeSessionId}
                    epochRef={contextEpochRef}
                    onClose={() => setGoalFormMessageId(null)}
                  />
                )}
              </div>
            );
          }

          // Absent means unpaired/unknown, which keeps current behavior.
          const displayPreference = answerDisplayPreferences.get(msg.id);
          const isFreshAssistant = !initialSessionIdsRef.current.ids.has(msg.id);
          const msgGoalRunId =
            msg.goalRunId ||
            (msg.id.startsWith('goal-run-') ? msg.id.slice('goal-run-'.length) : undefined);
          const isGoalLive = Boolean(
            msgGoalRunId &&
              ((activeGoal &&
                activeGoal.id === msgGoalRunId &&
                activeGoal.sessionId === activeSessionId &&
                activeGoal.profileId === profileId &&
                ACTIVE_GOAL_LIVE_STATUSES.has(activeGoal.status)) ||
                (!activeGoal &&
                  msg.goalPhaseStatus &&
                  ACTIVE_GOAL_LIVE_STATUSES.has(msg.goalPhaseStatus)))
          );
          const isMessageLive = (isStreaming && idx === messages.length - 1) || isGoalLive;

          return (
            <div
              key={msg.id}
              data-goal-run-message={msgGoalRunId || undefined}
              data-goal-live={isGoalLive ? 'true' : undefined}
              className={`flex flex-col gap-3 w-full text-slate-800 text-sm leading-relaxed ${
                isFreshAssistant ? 'ios-message-spring' : ''
              }`}
            >
              {/* Immediate activity state: the core may buffer text until the
                  output gate passes, so never leave an empty bubble with no
                  indication that the model is working. */}
              {isMessageLive &&
                !msg.content &&
                !msg.thinking?.content &&
                (!msg.steps || msg.steps.length === 0) &&
                (!msg.toolCalls || msg.toolCalls.length === 0) &&
                (!msg.subagents || msg.subagents.length === 0) && (
                  <div className="flex w-fit items-center gap-1.5 py-1 text-[12.5px] text-slate-600">
                    <WorkingDots />
                    <span className="font-mono text-[12px] tabular-nums text-slate-500">
                      {elapsedSeconds > 0 ? formatElapsedDuration(elapsedSeconds * 1000) : '0s'}
                    </span>
                    <span className="text-slate-400">·</span>
                    <span className="font-medium text-slate-700">
                      {msg.goalLiveActivity || (isGoalLive ? '正在推进目标' : '模型正在响应')}
                    </span>
                  </div>
                )}

              {/* Unified Codex-style turn process drawer + final answer. */}
              <TurnActivity
                message={msg}
                sessionId={activeSessionId || undefined}
                isLiveStream={isMessageLive}
                elapsedSeconds={isMessageLive ? elapsedSeconds : undefined}
                renderMarkdown={(content, streaming) => (
                  <MarkdownContent
                    content={content}
                    isStreaming={streaming}
                    preferProse={displayPreference?.preferProse ?? false}
                  />
                )}
              />

              {/* Message-level artifacts stay outside the folded activity. */}
              {activeSessionId && msg.artifacts?.map((artifact) => artifact.imageId ? (
                <GeneratedImageView key={artifact.imageId}
                  src={imageUrl({ profileId, sessionId: activeSessionId }, artifact.imageId)} label={artifact.name} />
              ) : null)}

              {/* Deliverable cards and the completed-turn file report stay on
                  the exact owning assistant message, after its final output. */}
              <TurnDeliverables
                message={msg}
                sessionId={activeSessionId || undefined}
              />

              {msg.content && !isMessageLive && (
                <div className="flex items-center gap-1 text-slate-400 text-xs -mt-1 -ml-1.5">
                  <button
                    type="button"
                    onClick={() => handleCopyMessage(msg.id, msg.content)}
                    aria-label={copiedMsgId === msg.id ? '已复制回复' : '复制回复'}
                    className={`rounded-md px-1.5 py-1 transition-colors cursor-pointer ios-spring-press-subtle flex items-center gap-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 ${
                      copiedMsgId === msg.id
                        ? 'bg-emerald-50 text-emerald-600 font-medium'
                        : 'hover:bg-slate-100/90 hover:text-slate-700'
                    }`}
                    title={copiedMsgId === msg.id ? '已复制' : '复制回复'}
                  >
                    <span className="material-symbols-outlined text-[15px] animate-in fade-in zoom-in-75 duration-150">
                      {copiedMsgId === msg.id ? 'check' : 'content_copy'}
                    </span>
                    {copiedMsgId === msg.id && (
                      <span className="text-[10px] animate-in fade-in slide-in-from-left-1 duration-150">已复制</span>
                    )}
                  </button>
                  {!messages
                    .slice(idx + 1)
                    .some((item) => item.role === 'user') && (
                    <button
                      type="button"
                      onClick={() => regenerate(msg)}
                      disabled={isStreaming || turnActionPending}
                      className="rounded-md px-1.5 py-1 hover:bg-slate-100/90 hover:text-slate-700 transition-colors cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed ios-spring-press-subtle flex items-center gap-1 group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30"
                      title={turnActionPending ? '正在回滚会话，请稍候' : '重新生成'}
                    >
                      <span className="material-symbols-outlined text-[15px] transition-transform duration-300 group-hover:rotate-180">refresh</span>
                      <span className="text-[10px]">重新生成</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}

        {visibleTurnFailure && (
          <div
            role="alert"
            title={visibleTurnFailure.detail}
            className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50/90 px-3 py-2 text-xs text-rose-700"
          >
            <span
              aria-hidden="true"
              className="material-symbols-outlined text-[16px] shrink-0"
            >
              error
            </span>
            <span className="flex-1 break-words">{visibleTurnFailure.message}</span>
            <button
              type="button"
              onClick={() => setTurnFailure(null)}
              aria-label="关闭错误提示"
              className="shrink-0 rounded p-0.5 text-rose-500 transition-colors hover:bg-rose-100 hover:text-rose-700 cursor-pointer"
            >
              <span aria-hidden="true" className="material-symbols-outlined text-[14px]">
                close
              </span>
            </button>
          </div>
        )}

        {turnActionPending && (
          <div
            role="status"
            className="flex items-center gap-2 rounded-xl border border-blue-200 bg-blue-50/80 px-3 py-2 text-xs text-blue-700"
          >
            <WorkingDots size="sm" />
            <span className="flex-1">正在回滚会话，完成后才会更新当前对话。</span>
          </div>
        )}
        </div>
        )}

        {/* Single persistent RunPanel mount: owns the /api/runs poll loop,
            renders inline only for Plan/Normal runs, and renders Goal details
            in a portaled SideDrawer on demand. */}
        <div className="w-full max-w-3xl mx-auto px-4">
          <AppErrorBoundary compact title="运行面板加载失败">
            <RunPanel />
          </AppErrorBoundary>
        </div>
      </div>
    </div>
  );
};

export default ChatContainer;
