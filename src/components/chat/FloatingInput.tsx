import React, { useState, useRef, useEffect, useMemo, useId, useLayoutEffect } from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence } from 'framer-motion';
import { useChatStore } from '../../store/useChatStore';
import { useProfileStore } from '../../store/useProfileStore';
import { useShallow } from 'zustand/react/shallow';
import { useSettingsStore } from '../../store/useSettingsStore';
import { useUIStore } from '../../store/useUIStore';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { useGoalRunStore } from '../../store/useGoalRunStore';
import { cortexEngine } from '../../lib/cortexEngine';
import { DEFAULT_PROFILE_ID } from '../../lib/profiles';
import {
  canApplyQueueDrop,
  canReorderQueueEntry,
  drainQueue,
  isLocalOnlyQueueText,
  moveQueueEntryByStep,
  reorderQueueEntryToGap,
  type QueueDispatchOutcome,
  type QueueDragSnapshot,
} from '../../lib/chatQueue';
import { AttachmentFile, ApprovalMode } from '../../types';
import { SessionContextButton } from './SessionContextButton';
import { ImageComposer } from './ImageComposer';
import { PendingModeChip } from './PendingModeChip';
import { GoalStatusStrip } from './GoalStatusStrip';
import {
  applyModeDraftInput,
  clearModeDraft,
  MODE_PLACEHOLDERS,
  parseModeDraft,
  selectModeDraft,
  type PendingMode,
} from '../../lib/modeDraft';
import { requestWorkbenchSideChat } from '../../lib/workbenchSurface';
import {
  applyDraftPromptRequest,
  composerDraftKey,
  emptyComposerDraft,
  isSameComposerDraftScope,
  readComposerDraft,
  writeComposerDraft,
  type ComposerDraft,
} from '../../lib/composerDraft';
import { InlineApproval } from '../approval/InlineApproval';
import { presentApprovals } from '../approval/approvalPresentation';

interface QueuedMessage {
  id: string;
  sessionId: string;
  profileId: string;
  text: string;
  attachments: AttachmentFile[];
  reasoningLevel: number;
  thinkingLevel?: string;
  mentions: Array<{ id: string; title: string }>;
  createdAt: number;
  steering?: 'sending' | 'unconfirmed';
}

/** Profile id + generation captured when a request is launched. */
interface ProfileScope {
  profileId: string;
  epoch: number;
}

type CommandItem = {
  name: string;
  description: string;
  source: string;
  path?: string;
  /** Extra names (for example English aliases) matched by the palette filter. */
  aliases?: string[];
  /** Material symbol shown for built-in rows. */
  icon?: string;
  /** Routes a built-in row to its local action instead of inserting text. */
  builtin?: 'goal' | 'plan' | 'bot' | 'side';
};

const commandKey = (name: string) => name.replace(/^\//, '').trim().toLowerCase();

// Local built-ins stay available even when the core has not loaded remote
// skills/templates yet, or when that fetch fails or is not configured.
// Internal maintenance commands stay callable if typed, but never show up in the
// slash-command palette: their names/descriptions expose internal payload terms.
const HIDDEN_COMMAND_NAMES = new Set(['purge', 'skill:redteam-setup']);

const BUILTIN_COMMANDS: CommandItem[] = [
  {
    name: '目标',
    description: '设置长期目标并启动运行（/goal）',
    source: 'builtin',
    aliases: ['goal'],
    icon: 'flag',
    builtin: 'goal',
  },
  {
    name: '计划',
    description: '只读计划或启动计划运行（/plan）',
    source: 'builtin',
    aliases: ['plan'],
    icon: 'checklist',
    builtin: 'plan',
  },
  {
    name: 'bot',
    description: 'Bots：打开机器人管理面板',
    source: 'builtin',
    icon: 'smart_toy',
    builtin: 'bot',
  },
  {
    name: 'side',
    description: '带着当前对话上下文打开侧边聊天',
    source: 'builtin',
    aliases: ['侧聊', '侧边聊天'],
    icon: 'forum',
    builtin: 'side',
  },
  {
    name: 'learn',
    description: '把当前流程或资料提炼为可复用 Skill 草案',
    source: 'builtin',
    aliases: ['学习', '提炼技能'],
    icon: 'school',
  },
];

// Remote commands sharing a built-in name or alias would render duplicate
// rows; keep the built-in and drop the remote copy.
const BUILTIN_COMMAND_KEYS = new Set(
  BUILTIN_COMMANDS.flatMap((command) => [
    commandKey(command.name),
    ...(command.aliases || []).map(commandKey),
  ])
);

// Goal/plan commands accept the Chinese name plus an English alias. Chinese
// keeps its legacy no-space form (`/目标任务`); English aliases require a
// whitespace/end boundary so remote skills such as `/goals` or `/planning`
// are not mistaken for these commands.
const MODE_COMMAND_RE = /^\/(?:(?:目标|计划)\s*|(?:goal|plan)(?:\s|$))/i;
const GOAL_COMMAND_RE = /^\/(?:目标\s*|goal(?:\s+|$))([\s\S]*)$/i;
const PLAN_COMMAND_RE = /^\/(?:计划\s*|plan(?:\s+|$))([\s\S]*)$/i;
const BOT_COMMAND_RE = /^\/bot(?:\s|$)/i;
const SIDE_COMMAND_RE = /^\/(?:side|侧聊|侧边聊天)(?:\s+([\s\S]*))?$/i;

export const FloatingInput: React.FC = () => {
  const [inputVal, setInputVal] = useState('');
  // Attachments belong to the live composer draft, not to the engine. Keeping
  // them here lets the exact Profile + session own them while the window lives.
  const [draftAttachments, setDraftAttachments] = useState<AttachmentFile[]>([]);
  const [showAttachmentMenu, setShowAttachmentMenu] = useState(false);
  const [imageComposerOpen, setImageComposerOpen] = useState(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [attachmentsLoading, setAttachmentsLoading] = useState(0);
  const [showModelPopover, setShowModelPopover] = useState(false);
  const [showPermissionPopover, setShowPermissionPopover] = useState(false);
  const plusMenuRef = useRef<HTMLDivElement>(null);
  const [showPermissionBanner, setShowPermissionBanner] = useState(() => {
    try {
      return localStorage.getItem('cortex-hide-permission-banner') !== '1';
    } catch {
      return true;
    }
  });
  const [popoverView, setPopoverView] = useState<'reasoning' | 'models'>('reasoning');
  const [navDirection, setNavDirection] = useState<'forward' | 'backward'>('forward');

  // Remote Cortex slash commands (skills + prompt templates); built-ins are
  // merged into the palette separately so they never depend on this fetch.
  const [commands, setCommands] = useState<CommandItem[]>([]);
  const [commandIndex, setCommandIndex] = useState(0);
  const [commandDismissed, setCommandDismissed] = useState(false);
  const [isFileDragging, setIsFileDragging] = useState(false);
  const [zoomedImage, setZoomedImage] = useState<{ url: string; name: string } | null>(null);
  const [modelPillPulse, setModelPillPulse] = useState(false);
  const [modePillPulse, setModePillPulse] = useState(false);
  const [isComposingInput, setIsComposingInput] = useState(false);
  const [queue, setQueueState] = useState<QueuedMessage[]>([]);
  const [queueCollapsed, setQueueCollapsed] = useState(false);
  const [editingQueueId, setEditingQueueId] = useState<string | null>(null);
  const [editingQueueText, setEditingQueueText] = useState('');
  // The snippet below is rendered as an insertion marker between rows while a
  // grip drag is over the panel. `gapIndex` is the slot (0..scope length).
  const [queueDrag, setQueueDrag] = useState<{ itemId: string; gapIndex: number | null } | null>(null);
  const [queueAnnouncement, setQueueAnnouncement] = useState('');
  const queueRef = useRef<QueuedMessage[]>([]);
  const queueDragRef = useRef<QueueDragSnapshot | null>(null);
  const queueGapRef = useRef<number | null>(null);
  const queueDrainRef = useRef(false);
  const queueHintId = useId();
  const setQueue = (update: (items: QueuedMessage[]) => QueuedMessage[]) => {
    const next = update(queueRef.current);
    queueRef.current = next;
    setQueueState(next);
  };
  const skipAutoSendRef = useRef(false);
  // Bumped on every selected-profile change (including a batched A -> B -> A
  // that leaves the id at A again) and on unmount, so a late engine response
  // cannot mutate a session that now belongs to another profile.
  const profileEpochRef = useRef(0);

  useEffect(() => {
    const unsubscribe = useProfileStore.subscribe((state, previous) => {
      const next = state.currentProfileId || DEFAULT_PROFILE_ID;
      const prev = previous.currentProfileId || DEFAULT_PROFILE_ID;
      if (next === prev) return;
      profileEpochRef.current += 1;
    });
    return () => {
      unsubscribe();
      profileEpochRef.current += 1;
    };
  }, []);

  // @-mention: reference sibling windows of the same project (code sessions only).
  const [mentions, setMentions] = useState<Array<{ id: string; title: string }>>([]);
  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionQuery, setMentionQuery] = useState('');
  const [mentionIndex, setMentionIndex] = useState(0);
  const chatSessionMetaKey = useChatStore((s) =>
    s.sessions
      .map(
        (session) =>
          `${session.id}:${session.title}:${session.projectId || ''}:${session.isArchived ? 1 : 0}`
      )
      .join('|')
  );
  const chatSessions = useMemo(
    () =>
      useChatStore.getState().sessions.map((session) => ({
        id: session.id,
        title: session.title,
        projectId: session.projectId,
        isArchived: session.isArchived,
      })),
    [chatSessionMetaKey]
  );
  const activeSessionId = useChatStore((s) => s.activeSessionId);
  // The integrated presenter below still renders the global pending list, but
  // the capsule only auto-hosts it for requests owned by the active session.
  // Foreign requests stay reachable through the normal toolbar's 待处理
  // button; the normal composer stays mounted but hidden while the approval
  // body is active so its draft survives.
  const pendingApprovals = useUIStore((state) => state.pendingApprovals);
  const approvalScope = useMemo(
    () => presentApprovals(pendingApprovals, activeSessionId),
    [pendingApprovals, activeSessionId]
  );
  const hasOwnPendingApproval = approvalScope.currentCount > 0;
  const hasForeignPendingApprovals = approvalScope.otherCount > 0;
  // Voluntary review belongs to the session it was opened in. A session
  // switch or the loss of the last foreign request closes it; changing the
  // view never answers or cancels a request.
  const [voluntaryReviewSessionId, setVoluntaryReviewSessionId] = useState<
    string | null
  >(null);
  const voluntaryReviewActive =
    Boolean(activeSessionId) &&
    voluntaryReviewSessionId === activeSessionId &&
    hasForeignPendingApprovals;
  const showApprovalOnly = hasOwnPendingApproval || voluntaryReviewActive;
  useEffect(() => {
    if (voluntaryReviewSessionId === null) return;
    if (
      voluntaryReviewSessionId === activeSessionId &&
      hasForeignPendingApprovals
    ) {
      return;
    }
    setVoluntaryReviewSessionId(null);
  }, [activeSessionId, hasForeignPendingApprovals, voluntaryReviewSessionId]);
  const composerProfileId =
    useProfileStore((s) => s.currentProfileId) || DEFAULT_PROFILE_ID;
  const projects = useWorkspaceStore((s) => s.projects);
  const mentionCandidates = useMemo(() => {
    const session = chatSessions.find((s) => s.id === activeSessionId);
    if (!session) return [];
    const project = projects.find((p) => p.id === session.projectId);
    const kind = project?.folderKind ?? (project?.folderPath ? 'code' : 'work');
    if (kind !== 'code') return [];
    return chatSessions
      .filter(
        (s) => s.projectId === session.projectId && s.id !== session.id && !s.isArchived
      )
      .map((s) => ({ id: s.id, title: s.title || '未命名' }));
  }, [chatSessions, activeSessionId, projects]);
  const filteredMentions = useMemo(
    () =>
      mentionCandidates
        .filter((m) => m.title.includes(mentionQuery) || m.id.includes(mentionQuery))
        .slice(0, 8),
    [mentionCandidates, mentionQuery]
  );

  // The draft keeps its canonical slash prefix (`/目标 `, `/计划 `) so the
  // pending mode travels with the existing draft scope; only the body is shown.
  // Do not turn an in-flight IME candidate into a chip.
  const parsedModeDraft = parseModeDraft(inputVal);
  const modeDraft =
    isComposingInput && !parsedModeDraft.mode
      ? { mode: null as PendingMode | null, body: inputVal }
      : parsedModeDraft;
  const visibleInput = modeDraft.mode ? modeDraft.body : inputVal;
  // The raw draft keeps the mode prefix, so it is never blank while the chip
  // is visible. Submission is keyed off the visible body instead: submitting
  // an empty chip would make applyModeCommand toggle Core planning.
  const hasVisibleBody = Boolean(visibleInput.trim());
  const isPendingModeEmpty = Boolean(modeDraft.mode) && !hasVisibleBody;
  const canSubmitDraft =
    (hasVisibleBody || draftAttachments.length > 0) && !isPendingModeEmpty;

  const handleInputChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const value = e.target.value;
    const next = applyModeDraftInput(
      inputVal,
      value,
      e.target.selectionStart ?? value.length,
      e.target.selectionEnd ?? value.length,
      Boolean((e.nativeEvent as InputEvent | undefined)?.isComposing)
    );
    setInputVal(next.raw);
    if (next.converted) {
      // The prefix vanished from the visible value; keep the caret on the body.
      const { selectionStart, selectionEnd } = next;
      requestAnimationFrame(() => {
        textareaRef.current?.setSelectionRange(selectionStart, selectionEnd);
      });
    }
    const atMatch = next.body.match(/@([^\s@]*)$/);
    if (atMatch && mentionCandidates.length > 0) {
      setMentionQuery(atMatch[1]);
      setMentionOpen(true);
      setMentionIndex(0);
    } else {
      setMentionOpen(false);
    }
  };

  const pickMention = (m: { id: string; title: string }) => {
    setMentions((prev) => (prev.some((x) => x.id === m.id) ? prev : [...prev, m]));
    setInputVal((v) => v.replace(/@[^\s@]*$/, `@${m.title}`));
    setMentionOpen(false);
    setMentionQuery('');
  };

  const removeMention = (id: string) => {
    setMentions((prev) => prev.filter((m) => m.id !== id));
  };

  // Reasoning intensity level: 0: 轻度, 1: 中度, 2: 深度, 3: max, 4: ultra
  const reasoningLabelMap: Record<string, string> = {
    off: '关闭', low: '轻度', medium: '中度', high: '深度', xhigh: 'max', max: 'ultra',
  };

  const starParticles = [
    { left: '10%', top: '36%', size: 2.5, delay: '0s', duration: '2.4s', glow: false },
    { left: '16%', top: '68%', size: 1.5, delay: '0.4s', duration: '1.8s', glow: false },
    { left: '21%', top: '26%', size: 2, delay: '0.9s', duration: '2.1s', glow: false },
    { left: '32%', top: '62%', size: 1.5, delay: '1.2s', duration: '2.6s', glow: false },
    { left: '44%', top: '30%', size: 3, delay: '0.2s', duration: '2.0s', glow: true },
    { left: '48%', top: '38%', size: 2, delay: '1.5s', duration: '1.9s', glow: false },
    { left: '51%', top: '72%', size: 1.5, delay: '0.7s', duration: '2.3s', glow: false },
    { left: '55%', top: '44%', size: 2.5, delay: '1.1s', duration: '2.5s', glow: false },
    { left: '58%', top: '74%', size: 1.5, delay: '0.5s', duration: '1.7s', glow: false },
    { left: '68%', top: '48%', size: 3, delay: '0.8s', duration: '2.2s', glow: true },
    { left: '80%', top: '42%', size: 2, delay: '1.3s', duration: '2.0s', glow: false },
    { left: '87%', top: '66%', size: 1.5, delay: '0.3s', duration: '2.4s', glow: false },
  ];

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // The dock is absolutely positioned over the chat scroller; its measured
  // height is published so the scroller can reserve exactly that space.
  const dockRef = useRef<HTMLDivElement>(null);
  // The approval surface is a permanent child of the composer capsule. It and
  // the normal composer share one measured body viewport: both stay mounted,
  // only one is laid out, and the single ResizeObserver below publishes the
  // active body's height so the capsule animates smoothly between the two
  // mutually exclusive states instead of snapping.
  const approvalContentRef = useRef<HTMLDivElement>(null);
  const normalComposerRef = useRef<HTMLDivElement>(null);
  const composerBodyHeightRef = useRef(0);
  const composerBodyModeRef = useRef<'approval' | 'compose' | null>(null);
  const publishComposerBodyHeightRef = useRef<() => void>(() => {});
  const composerBodySettleTimerRef = useRef<number | null>(null);
  const [composerBodyHeight, setComposerBodyHeight] = useState<number | null>(null);
  const [composerBodyAnimating, setComposerBodyAnimating] = useState(false);
  const showApprovalOnlyRef = useRef(showApprovalOnly);
  showApprovalOnlyRef.current = showApprovalOnly;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const permissionPopoverRef = useRef<HTMLDivElement>(null);
  const planModeSyncSeqRef = useRef<Record<string, number>>({});
  const trackRef = useRef<HTMLDivElement>(null);
  const maxStepRef = useRef(4);

  // Live draft slots are keyed by the exact Profile + active session. They are
  // deliberately window-local: never written to localStorage or to Core.
  const draftScopeKey = composerDraftKey(composerProfileId, activeSessionId);
  const draftsRef = useRef<Map<string, ComposerDraft>>(new Map());
  const draftScopeRef = useRef(draftScopeKey);
  const latestDraftRef = useRef<ComposerDraft>(emptyComposerDraft());
  latestDraftRef.current = { text: inputVal, attachments: draftAttachments, mentions };

  // Switching chats/profiles must swap the whole composer draft (text, files
  // and @-mentions together). A snapshot is saved under the scope we leave so
  // returning to it in this window restores it. Layout (not passive) effects
  // run before paint so the previous chat's text is never shown in the new one.
  useLayoutEffect(() => {
    const previousKey = draftScopeRef.current;
    if (previousKey === draftScopeKey) return;
    writeComposerDraft(draftsRef.current, previousKey, latestDraftRef.current);
    // A conversation deleted inside this Profile must not resurrect its draft
    // on a later id reuse. Drafts of other Profiles are kept for a round trip.
    const separator = previousKey.indexOf('\u0000');
    const previousProfileId = previousKey.slice(0, separator);
    const previousSessionId = previousKey.slice(separator + 1);
    if (
      previousProfileId === composerProfileId &&
      previousSessionId &&
      !useChatStore.getState().sessions.some((session) => session.id === previousSessionId)
    ) {
      draftsRef.current.delete(previousKey);
    }
    draftScopeRef.current = draftScopeKey;
    const next = readComposerDraft(draftsRef.current, draftScopeKey);
    setInputVal(next.text);
    setDraftAttachments(next.attachments);
    setMentions(next.mentions);
    setMentionOpen(false);
    setMentionQuery('');
  }, [draftScopeKey, composerProfileId]);

  // Keep the owning scope up to date as the user edits. `draftOwnerKey` is the
  // scope the rendered local state belongs to; on the render where the active
  // scope changes it is still the previous scope, so a value typed just before
  // the switch is saved under its own chat instead of the newly opened one.
  const draftOwnerKey = draftScopeRef.current;
  useEffect(() => {
    writeComposerDraft(draftsRef.current, draftOwnerKey, {
      text: inputVal,
      attachments: draftAttachments,
      mentions,
    });
  }, [inputVal, draftAttachments, mentions, draftOwnerKey]);

  const addDraftAttachment = (attachment: AttachmentFile) => {
    setDraftAttachments((current) => [...current, attachment]);
  };
  const removeDraftAttachment = (id: string) => {
    setDraftAttachments((current) => current.filter((attachment) => attachment.id !== id));
  };
  const clearDraftAttachments = () => setDraftAttachments([]);
  const currentDraftScopeKey = () =>
    composerDraftKey(
      useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID,
      useChatStore.getState().activeSessionId
    );

  const [isDragging, setIsDragging] = useState(false);
  const [dragRatio, setDragRatio] = useState<number | null>(null);

  const updateDrag = (clientX: number) => {
    if (!trackRef.current) return;
    const rect = trackRef.current.getBoundingClientRect();
    const usableWidth = rect.width - 28;
    const offsetX = clientX - rect.left - 14;
    const clampedX = Math.max(0, Math.min(usableWidth, offsetX));
    const ratio = clampedX / usableWidth;
    setDragRatio(ratio);
  };

  useEffect(() => {
    if (!isDragging) return;

    const handleMouseMove = (e: MouseEvent) => {
      updateDrag(e.clientX);
    };

    const handleMouseUp = (e: MouseEvent) => {
      if (trackRef.current) {
        const rect = trackRef.current.getBoundingClientRect();
        const usableWidth = rect.width - 28;
        const offsetX = e.clientX - rect.left - 14;
        const clampedX = Math.max(0, Math.min(usableWidth, offsetX));
        const ratio = clampedX / usableWidth;
        const finalStep = Math.round(ratio * maxStepRef.current);
        setReasoningLevel(finalStep);
      }
      setIsDragging(false);
      setDragRatio(null);
    };

    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
  }, [isDragging]);

  const {
    isStreaming,
    stopStreaming,
    draftPrompt,
    setDraftPrompt,
  } = useChatStore(
    useShallow((state) => ({
      isStreaming: Boolean(state.activeSessionId && state.streamingSessions[state.activeSessionId]),
      stopStreaming: state.stopStreaming,
      draftPrompt: state.draftPrompt,
      setDraftPrompt: state.setDraftPrompt,
    }))
  );

  const isScrolledUp = useChatStore((s) => s.isScrolledUp);
  const activeSession = useChatStore(useShallow((s) => {
    const session = s.sessions.find((item) => item.id === s.activeSessionId);
    return { goal: session?.goal, planMode: session?.planMode, approvalMode: session?.approvalMode };
  }));
  const hasMessages = useChatStore((s) => (s.sessions.find((x) => x.id === s.activeSessionId)?.messages.length || 0) > 0);
  const [isScrollBtnHovered, setIsScrollBtnHovered] = useState(false);

  const handleScrollToBottom = () => {
    window.dispatchEvent(new CustomEvent('cortex-chat-scroll-to-bottom', { detail: { smooth: true } }));
  };

  useEffect(() => {
    if (!draftPrompt) return;
    const request = draftPrompt;
    setDraftPrompt('');
    // Requests carry the scope they were created in; a request that arrives
    // after a switch is stored for that original chat instead of this one.
    if (typeof request.text !== 'string') return;
    const appliesHere = applyDraftPromptRequest(
      draftsRef.current,
      request,
      draftScopeRef.current
    );
    if (!appliesHere) return;
    setInputVal(request.text);
    if (textareaRef.current) {
      textareaRef.current.focus();
      textareaRef.current.style.height = 'auto';
      textareaRef.current.style.height = `${Math.min(textareaRef.current.scrollHeight, 128)}px`;
    }
  }, [draftPrompt, setDraftPrompt]);

  const {
    models,
    setDefaultModel,
    approvalMode: defaultApprovalMode,
    setApprovalMode,
    reasoningLevel,
    setReasoningLevel,
  } = useSettingsStore();
  const approvalMode = activeSession.approvalMode || defaultApprovalMode;
  const { setSettingsOpen, setSettingsActiveTab, setBotsOpen } = useUIStore();

  const activeModel =
    models.find((m) => m.isDefault && m.enabled && m.isConfigured) ||
    models.find((m) => m.isConfigured && m.enabled) ||
    models.find((m) => m.isConfigured);
  const isModelConfigured = Boolean(activeModel && activeModel.isConfigured);
  const thinkingLevels =
    activeModel?.thinkingLevels && activeModel.thinkingLevels.length > 0
      ? activeModel.thinkingLevels
      : activeModel?.reasoning
        ? ['low', 'medium', 'high', 'max']
        : ['off'];
  const reasoningLabels = thinkingLevels.map((level) => reasoningLabelMap[level] || level);
  const maxStep = Math.max(0, thinkingLevels.length - 1);
  const queueProfileId = useProfileStore((state) => state.currentProfileId) || DEFAULT_PROFILE_ID;
  const activeQueue = queue.filter((item) =>
    item.sessionId === (activeSessionId ?? 'default') && item.profileId === queueProfileId
  );
  const steeringPending = activeQueue.some((item) => item.steering === 'sending');
  maxStepRef.current = maxStep;

  const queueScopeKey = `${activeSessionId ?? 'default'}::${queueProfileId}`;
  const announceQueue = (message: string) => setQueueAnnouncement(message);
  const isQueueDragForActiveScope = (snapshot: QueueDragSnapshot) =>
    snapshot.scope.sessionId === (activeSessionId ?? 'default') &&
    snapshot.scope.profileId === queueProfileId &&
    snapshot.epoch === profileEpochRef.current;

  // Drag and keyboard reorder are intentionally isolated from dispatch: these
  // handlers only permute queueRef and update the marker/announcement state.
  const startQueueDrag = (
    event: React.DragEvent<HTMLButtonElement>,
    item: QueuedMessage,
    canReorder: boolean
  ) => {
    if (!canReorder) {
      event.preventDefault();
      return;
    }
    queueDragRef.current = {
      itemId: item.id,
      scope: { sessionId: item.sessionId, profileId: item.profileId },
      epoch: profileEpochRef.current,
    };
    queueGapRef.current = null;
    setQueueDrag({ itemId: item.id, gapIndex: null });
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      try {
        event.dataTransfer.setData('text/plain', item.id);
      } catch {}
    }
    announceQueue('正在调整排队顺序');
  };

  const handleQueueRowDragOver = (
    event: React.DragEvent<HTMLDivElement>,
    index: number
  ) => {
    const snapshot = queueDragRef.current;
    if (!snapshot) return;
    // A drag captured in another profile/session (or an earlier profile
    // generation) never produces a marker or an accepted drop here.
    if (!isQueueDragForActiveScope(snapshot)) {
      return;
    }
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    const rect = event.currentTarget.getBoundingClientRect();
    const after = event.clientY > rect.top + rect.height / 2;
    const gapIndex = Math.max(0, index + (after ? 1 : 0));
    queueGapRef.current = gapIndex;
    setQueueDrag((previous) =>
      previous
        ? previous.gapIndex === gapIndex
          ? previous
          : { ...previous, gapIndex }
        : previous
    );
  };

  const endQueueDrag = () => {
    queueDragRef.current = null;
    queueGapRef.current = null;
    setQueueDrag(null);
  };

  const handleQueueDrop = (event: React.DragEvent<HTMLDivElement>) => {
    // Only consume drops that belong to an active queue-grip drag; leave
    // unrelated file/OS drops alone.
    const snapshot = queueDragRef.current;
    if (!snapshot) return;
    event.preventDefault();
    const gapIndex = queueGapRef.current;
    endQueueDrag();
    if (gapIndex === null) return;

    const scope = {
      sessionId: useChatStore.getState().activeSessionId ?? 'default',
      profileId: useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID,
    };
    const validation = canApplyQueueDrop(queueRef.current, snapshot, {
      scope,
      epoch: profileEpochRef.current,
    });
    if (validation === 'scope-changed') {
      announceQueue('排序已取消：当前会话或配置已切换');
      return;
    }
    if (validation === 'item-missing') {
      announceQueue('排序已取消：该消息已不在队列中');
      return;
    }
    if (validation === 'steering') {
      announceQueue('排序已取消：该消息正在插队');
      return;
    }

    const result = reorderQueueEntryToGap(queueRef.current, snapshot.itemId, gapIndex, scope);
    if (!result.moved) {
      if (result.reason === 'noop' || result.reason === 'boundary') {
        announceQueue(`位置未变化（第 ${result.index + 1} 位）`);
      }
      return;
    }
    setQueue(() => result.items);
    announceQueue(`已移动到第 ${result.index + 1} 位，共 ${result.count} 位`);
  };

  const handleQueueGripKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    item: QueuedMessage,
    canReorder: boolean
  ) => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    if (!canReorder) {
      announceQueue(
        item.steering === 'sending'
          ? '正在插队，暂不能调整顺序'
          : '未确认送达，暂不能调整顺序'
      );
      return;
    }
    const scope = { sessionId: item.sessionId, profileId: item.profileId };
    if (
      scope.sessionId !== (activeSessionId ?? 'default') ||
      scope.profileId !== queueProfileId ||
      !queueRef.current.some((entry) => entry.id === item.id)
    ) {
      announceQueue('排序已取消：当前会话或配置已切换');
      return;
    }
    const step = event.key === 'ArrowUp' ? -1 : 1;
    const result = moveQueueEntryByStep(queueRef.current, item.id, step, scope);
    if (!result.moved) {
      announceQueue(
        result.reason === 'boundary'
          ? step < 0
            ? `已在队首（第 1 位，共 ${result.count} 位）`
            : `已在队尾（第 ${result.count} 位）`
          : '位置未变化'
      );
      return;
    }
    setQueue(() => result.items);
    announceQueue(`已移动到第 ${result.index + 1} 位，共 ${result.count} 位`);
    // Reordering re-renders the rows; keep the grip focused for repeated moves.
    requestAnimationFrame(() => {
      document.getElementById(`cortex-queue-grip-${item.id}`)?.focus();
    });
  };

  const lastQueueScopeRef = useRef(queueScopeKey);
  useEffect(() => {
    if (lastQueueScopeRef.current === queueScopeKey) return;
    lastQueueScopeRef.current = queueScopeKey;
    if (!queueDragRef.current) return;
    queueDragRef.current = null;
    queueGapRef.current = null;
    setQueueDrag(null);
    setQueueAnnouncement('排序已取消：当前会话或配置已切换');
  }, [queueScopeKey]);

  useEffect(() => {
    if (!queueDragRef.current) return;
    const draggedId = queueDragRef.current.itemId;
    if (queue.some((entry) => entry.id === draggedId)) return;
    // The row was drained (turn ended) or deleted while the drag was active.
    queueDragRef.current = null;
    queueGapRef.current = null;
    setQueueDrag(null);
    setQueueAnnouncement('排序已取消：该消息已不在队列中');
  }, [queue]);

  const thinkingScale = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  const preferredThinkingRef = useRef<string>('medium');
  const thinkingSignature = `${activeModel?.id || ''}::${thinkingLevels.join(',')}`;
  const lastThinkingSigRef = useRef<string>('');

  useEffect(() => {
    const currentLevel = thinkingLevels[reasoningLevel];
    if (
      lastThinkingSigRef.current === thinkingSignature &&
      currentLevel &&
      thinkingLevels.length > 1
    ) {
      preferredThinkingRef.current = currentLevel;
      return;
    }
    lastThinkingSigRef.current = thinkingSignature;

    // Model changed or its injected thinkingLevels updated: match the user's
    // preferred semantic depth to the closest supported level on this model.
    if (thinkingLevels.length <= 1) {
      if (reasoningLevel !== 0) setReasoningLevel(0);
      return;
    }
    const preferred = preferredThinkingRef.current;
    const exactIdx = thinkingLevels.indexOf(preferred);
    if (exactIdx >= 0) {
      if (reasoningLevel !== exactIdx) setReasoningLevel(exactIdx);
      return;
    }
    const targetRank = Math.max(0, thinkingScale.indexOf(preferred));
    let bestIdx = 0;
    let bestDist = Infinity;
    thinkingLevels.forEach((lvl, idx) => {
      if (lvl === 'off' && preferred !== 'off') return;
      const rank = thinkingScale.indexOf(lvl);
      const dist = rank >= 0 ? Math.abs(rank - targetRank) : 99;
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = idx;
      }
    });
    if (reasoningLevel !== bestIdx) setReasoningLevel(bestIdx);
  }, [thinkingSignature, thinkingLevels, reasoningLevel, setReasoningLevel]);
  const selectedModel = activeModel?.isConfigured ? activeModel.name : '未配置模型';

  const prevModelRef = useRef(selectedModel);
  const prevReasoningRef = useRef(reasoningLevel);
  useEffect(() => {
    if (prevModelRef.current !== selectedModel || prevReasoningRef.current !== reasoningLevel) {
      prevModelRef.current = selectedModel;
      prevReasoningRef.current = reasoningLevel;
      setModelPillPulse(true);
      const timer = setTimeout(() => setModelPillPulse(false), 380);
      return () => clearTimeout(timer);
    }
  }, [selectedModel, reasoningLevel]);

  const prevApprovalRef = useRef(approvalMode);
  useEffect(() => {
    if (prevApprovalRef.current !== approvalMode) {
      prevApprovalRef.current = approvalMode;
      setModePillPulse(true);
      const timer = setTimeout(() => setModePillPulse(false), 380);
      return () => clearTimeout(timer);
    }
  }, [approvalMode]);

  // Close popovers when clicking outside
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setShowModelPopover(false);
      }
      if (permissionPopoverRef.current && !permissionPopoverRef.current.contains(e.target as Node)) {
        setShowPermissionPopover(false);
      }
    };
    if (showModelPopover || showPermissionPopover) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [showModelPopover, showPermissionPopover]);

  useEffect(() => {
    if (!zoomedImage) return;
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setZoomedImage(null);
    };
    window.addEventListener('keydown', handleEsc);
    return () => window.removeEventListener('keydown', handleEsc);
  }, [zoomedImage]);

  useEffect(() => {
    if (!showAttachmentMenu) return;
    const handleClick = (event: MouseEvent) => {
      if (
        plusMenuRef.current &&
        !plusMenuRef.current.contains(event.target as Node)
      ) {
        setShowAttachmentMenu(false);
      }
    };
    const handleEsc = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setShowAttachmentMenu(false);
    };
    document.addEventListener('mousedown', handleClick);
    document.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('mousedown', handleClick);
      document.removeEventListener('keydown', handleEsc);
    };
  }, [showAttachmentMenu]);

  // Autosize against visible content. While the approval surface replaces the
  // composer the textarea is display:none and reports scrollHeight 0, so skip
  // that state; the visibility dependency re-measures the preserved draft on
  // the render that brings it back (layout effect, before paint).
  useLayoutEffect(() => {
    if (showApprovalOnly) {
      // The normal wrapper is hidden + inert in this commit. Release focus
      // from our own subtree so aria-hidden never covers a focused descendant;
      // focus in any other panel/session is left exactly where it is.
      if (typeof document !== 'undefined') {
        const active = document.activeElement as HTMLElement | null;
        if (active && normalComposerRef.current?.contains(active)) active.blur();
      }
      return;
    }
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(textarea.scrollHeight, 120)}px`;
  }, [inputVal, showApprovalOnly]);

  // One observer serves both mutually exclusive bodies: it reads only the
  // active content, ignores the hidden body's 0px report, and publishes a
  // numeric capsule height so the same 200ms transition runs in both
  // directions. While the height changes the viewport clips its content; once
  // settled it reveals overflow so focus rings and popovers are not cut off.
  useEffect(() => {
    const approvalContent = approvalContentRef.current;
    const normalComposer = normalComposerRef.current;
    if (!approvalContent || !normalComposer) return;

    const publishComposerBodyHeight = () => {
      const approvalOnly = showApprovalOnlyRef.current;
      const content = approvalOnly ? approvalContent : normalComposer;
      const height = Math.max(0, content.getBoundingClientRect().height);
      const mode = approvalOnly ? 'approval' : 'compose';
      const switched = composerBodyModeRef.current !== mode;
      composerBodyModeRef.current = mode;
      // A hidden body measures 0. Keep the last height until the newly active
      // body has content, so switching states never leaves a blank capsule.
      if (height === 0) return;
      if (height === composerBodyHeightRef.current) return;
      composerBodyHeightRef.current = height;
      setComposerBodyHeight(height);
      // Approval cards can change height while selected; keep animating those
      // as the previous slot did. Normal typing must stay instantaneous, so
      // only animate compose when handing the capsule back from approval.
      if (!approvalOnly && !switched) return;
      const reduceMotion =
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (reduceMotion) {
        setComposerBodyAnimating(false);
        return;
      }
      setComposerBodyAnimating(true);
      if (composerBodySettleTimerRef.current !== null) {
        window.clearTimeout(composerBodySettleTimerRef.current);
      }
      // The CSS transition is 200ms; unclip just after it settles.
      composerBodySettleTimerRef.current = window.setTimeout(() => {
        composerBodySettleTimerRef.current = null;
        setComposerBodyAnimating(false);
      }, 240);
    };

    publishComposerBodyHeightRef.current = publishComposerBodyHeight;
    publishComposerBodyHeight();
    const resizeObserver = new ResizeObserver(publishComposerBodyHeight);
    resizeObserver.observe(approvalContent);
    resizeObserver.observe(normalComposer);
    return () => {
      publishComposerBodyHeightRef.current = () => {};
      resizeObserver.disconnect();
      if (composerBodySettleTimerRef.current !== null) {
        window.clearTimeout(composerBodySettleTimerRef.current);
        composerBodySettleTimerRef.current = null;
      }
    };
  }, []);

  // Switching states measures the newly active body before paint (after the
  // autosize effect above), so the transition starts from the real previous
  // height without adding another observer or timer.
  useLayoutEffect(() => {
    publishComposerBodyHeightRef.current();
  }, [showApprovalOnly]);

  // The dock grows with the Goal/Plan strip, permission banner, queue, the
  // approval slot and the composer, so publish its real measured height on the
  // shared chat parent. ChatContainer scrollers consume it with the previous
  // padding as fallback. The same callback keeps a pinned-to-bottom chat
  // following the approval open/close animation; it deliberately does nothing
  // on the first measurement or when the user has scrolled up.
  useEffect(() => {
    const dock = dockRef.current;
    const parent = dock?.parentElement;
    if (!dock || !parent) return;
    let previousHeight: number | null = null;
    const publishDockHeight = () => {
      const height = dock.getBoundingClientRect().height;
      if (height > 0) {
        parent.style.setProperty('--cortex-floating-dock-height', `${height}px`);
      }
      const previous = previousHeight;
      previousHeight = height;
      if (previous === null || Math.abs(height - previous) < 0.5) return;
      if (useChatStore.getState().isScrolledUp) return;
      window.dispatchEvent(
        new CustomEvent('cortex-chat-scroll-to-bottom', { detail: { smooth: false } })
      );
    };
    publishDockHeight();
    const resizeObserver = new ResizeObserver(publishDockHeight);
    resizeObserver.observe(dock);
    return () => {
      resizeObserver.disconnect();
      parent.style.removeProperty('--cortex-floating-dock-height');
    };
  }, []);

  const TEXT_FILE_RE =
    /\.(txt|md|markdown|json|jsonl|js|jsx|ts|tsx|css|scss|html|htm|xml|yml|yaml|toml|ini|cfg|conf|py|rs|go|java|kt|c|h|cpp|hpp|cs|rb|php|sh|bash|zsh|sql|csv|log)$/i;

  const readAttachmentContent = async (
    file: File,
    base: AttachmentFile
  ): Promise<AttachmentFile> => {
    const mime = file.type || '';
    const isImage = mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(file.name);
    if (isImage) {
      let dataUrl = '';
      try {
        dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ''));
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(file);
        });
      } catch {}
      const previewUrl = dataUrl || (typeof URL !== 'undefined' ? URL.createObjectURL(file) : '');
      return {
        ...base,
        mimeType: mime || 'image/png',
        previewUrl,
        content: dataUrl.includes(',') ? dataUrl.split(',')[1] : '',
        hasContent: true,
      };
    }

    const isText =
      mime.startsWith('text/') ||
      mime === 'application/json' ||
      TEXT_FILE_RE.test(file.name);
    if (isText && file.size <= 512 * 1024) {
      const content = await file.text();
      return {
        ...base,
        mimeType: mime || 'text/plain',
        content,
        hasContent: true,
      };
    }
    return base;
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData.items || []);
    const files: File[] = [];
    for (const item of items) {
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length > 0) {
      void addFiles(files);
    }
  };

  const addFiles = async (files: File[]) => {
    // Capture the exact Profile + session, not just the session id: the same
    // id can exist under another Profile, and createNewChat changes the id.
    const sourceScope = currentDraftScopeKey();
    setAttachmentsLoading((count) => count + 1);
    try {
      for (const file of files) {
        const base: AttachmentFile = {
          id: `att-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
          name: file.name,
          size: file.size,
          type: file.type || 'application/octet-stream',
        };
        let attachment = base;
        try {
          attachment = await readAttachmentContent(file, base);
        } catch {}
        // A file read that finishes after a session/profile switch must not
        // attach to the newly active conversation's draft.
        if (!isSameComposerDraftScope(sourceScope, currentDraftScopeKey())) continue;
        addDraftAttachment(attachment);
      }
    } finally {
      setAttachmentsLoading((count) => Math.max(0, count - 1));
    }
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
    setShowAttachmentMenu(false);
  };

  const handleFilesSelected = (e: React.ChangeEvent<HTMLInputElement>) => {
    void addFiles(Array.from(e.target.files || []));
  };

  const handleFileDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsFileDragging(false);
    const files = Array.from(e.dataTransfer.files || []);
    if (files.length) void addFiles(files);
  };

  const triggerFilePicker = (accept?: string) => {
    if (fileInputRef.current) {
      if (accept) {
        fileInputRef.current.accept = accept;
      } else {
        fileInputRef.current.removeAttribute('accept');
      }
      fileInputRef.current.click();
    }
  };

  const applyModeCommand = (raw: string): { text: string; kind: 'goal' | 'plan' | null } => {
    // Chinese names and English aliases are interchangeable here; this is the
    // single interpretation point used by both direct sends and the queue.
    const goalMatch = raw.match(GOAL_COMMAND_RE);
    if (goalMatch) {
      const goal = (goalMatch[1] || '').trim();
      if (!goal) {
        notify('请输入目标内容');
        return { text: '', kind: 'goal' };
      }
      return { text: goal, kind: 'goal' };
    }
    const planMatch = raw.match(PLAN_COMMAND_RE);
    if (planMatch) {
      const task = (planMatch[1] || '').trim();
      if (!task) {
        const state = useChatStore.getState();
        const current = state.sessions.find((session) => session.id === state.activeSessionId);
        if (!current?.planMode) handleTogglePlanMode();
        notify('计划模式已开启，请输入任务');
        return { text: '', kind: 'plan' };
      }
      return { text: task, kind: 'plan' };
    }
    return { text: raw, kind: null };
  };

  const captureProfileScope = (): ProfileScope => ({
    profileId: useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID,
    epoch: profileEpochRef.current,
  });

  const isProfileScopeCurrent = (scope: ProfileScope): boolean =>
    profileEpochRef.current === scope.epoch &&
    (useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID) ===
      scope.profileId;

  /**
   * Enter/leave read-only planning for the active session and sync it with
   * the core. Entering pauses a running/verifying goal in the same
   * session+profile; leaving never auto-resumes it.
   */
  const handleTogglePlanMode = () => {
    const store = useChatStore.getState();
    const sessionId = store.activeSessionId;
    if (!sessionId) return;
    // Capture before the engine round-trip: a profile switch while the
    // acknowledgement is in flight must leave the optimistic toggle alone.
    const scope = captureProfileScope();
    const session = store.sessions.find((item) => item.id === sessionId);
    const previous = Boolean(session?.planMode);
    const next = store.togglePlanMode();
    if (next === previous) return;
    // Only the latest toggle for this session may write its acknowledgement
    // back, so rapid toggles/session switches cannot misreport the mode.
    const seq = (planModeSyncSeqRef.current[sessionId] || 0) + 1;
    planModeSyncSeqRef.current[sessionId] = seq;
    void cortexEngine
      .setSessionPlanning(next, sessionId)
      .then((data: any) => {
        if (planModeSyncSeqRef.current[sessionId] !== seq) return;
        // A response from a profile the user has left must not be applied to
        // the same session id under the newly active profile.
        if (!isProfileScopeCurrent(scope)) return;
        // The server is authoritative; apply its acknowledged state to the
        // originating session even if the user has since switched away.
        useChatStore
          .getState()
          .setSessionPlanMode(sessionId, Boolean(data?.planning ?? next));
        const latest = useChatStore.getState();
        if (latest.activeSessionId !== sessionId) return;
        if (next && data?.pausedRun) {
          notify('已进入计划模式；进行中的目标已暂停');
        } else if (next) {
          notify('已进入计划模式');
        } else if (data?.heldRun) {
          notify('已退出计划模式；目标保持暂停，需手动恢复');
        } else {
          notify('已退出计划模式');
        }
      })
      .catch((error: any) => {
        if (planModeSyncSeqRef.current[sessionId] !== seq) return;
        // Never roll back a switched-to profile's session, and never show its
        // notice box an error that belongs to the profile we left.
        if (!isProfileScopeCurrent(scope)) return;
        // The server rejected the transition; restore the acknowledged state.
        useChatStore.getState().setSessionPlanMode(sessionId, previous);
        const latest = useChatStore.getState();
        if (latest.activeSessionId !== sessionId) return;
        notify(error?.message || (next ? '进入计划模式失败' : '退出计划模式失败'));
      });
  };

  const launchRun = async (
    kind: 'goal' | 'plan',
    text: string
  ): Promise<boolean> => {
    const store = useChatStore.getState();
    const sessionId = store.activeSessionId || store.createNewChat(null);
    // Capture before the first await: the profile can change while the run is
    // being created, and session ids may repeat across profiles.
    const scope = captureProfileScope();
    let result: any;
    try {
      result = await cortexEngine.startRun(kind, text, sessionId);
    } catch (error: any) {
      const message = error?.message || '创建运行失败';
      if (!isProfileScopeCurrent(scope)) {
        // Do not write this profile's error into a switched-to chat or notice
        // box. Restore the caller's input only when the user is back in the
        // originating profile (A -> B -> A); otherwise report handled so the
        // text is not leaked into the other profile's composer.
        return (
          (useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID) ===
          scope.profileId
        )
          ? false
          : true;
      }
      const latest = useChatStore.getState();
      if (latest.activeSessionId === sessionId) {
        latest.addMessage({
          id: `asst-run-error-${Date.now()}`,
          role: 'assistant',
          content: `⚠️ **创建${kind === 'goal' ? '目标' : '计划'}运行失败**\n\n${message}`,
          timestamp: new Date().toLocaleTimeString([], {
            hour: '2-digit',
            minute: '2-digit',
          }),
        });
      }
      notify(message);
      return false;
    }
    if (result?.conflict) {
      // The session already owns a non-running goal. For a plan command the
      // server has entered read-only planning without touching that goal;
      // keep the user's text in the input instead of discarding it.
      // The conflict belongs to the profile that sent the command; a late
      // response must not write a notice into another profile.
      if (!isProfileScopeCurrent(scope)) return true;
      const latest = useChatStore.getState();
      if (latest.activeSessionId !== sessionId) return false;
      // The conflict may have paused a held goal (for example while entering
      // read-only planning). Pull the authoritative snapshot for the same
      // originating scope so the strip and RunPanel agree immediately.
      useGoalRunStore.getState().refresh();
      if (kind === 'plan' && result.planningEntered) {
        const session = latest.sessions.find((item) => item.id === sessionId);
        if (!session?.planMode) latest.togglePlanMode();
        latest.addMessage({
          id: `asst-plan-conflict-${Date.now()}`,
          role: 'assistant',
          content: `⚠️ **已进入只读计划模式**\n\n${result.error || '该会话已有进行中的目标'}。原目标保持不变，可继续输入计划内容。`,
          timestamp: new Date().toLocaleTimeString([], {
            hour: '2-digit',
            minute: '2-digit',
          }),
        });
      } else {
        latest.addMessage({
          id: `asst-run-error-${Date.now()}`,
          role: 'assistant',
          content: `⚠️ **创建${kind === 'goal' ? '目标' : '计划'}运行失败**\n\n${result.error || '该会话已有进行中的目标'}`,
          timestamp: new Date().toLocaleTimeString([], {
            hour: '2-digit',
            minute: '2-digit',
          }),
        });
      }
      notify(result.error || '该会话已有进行中的目标');
      return false;
    }
    // Apply the session mode and message only after the run was accepted;
    // otherwise a failed POST leaves a ghost message / goal behind.
    // The run was created in the initiating profile; never mirror its
    // acceptance into another profile that reuses the same session id.
    if (!isProfileScopeCurrent(scope)) return true;
    const latest = useChatStore.getState();
    if (latest.activeSessionId !== sessionId) return true;
    // A scoped accepted creation (including a plan that paused a running
    // goal) must show up immediately in the shared run snapshot.
    useGoalRunStore.getState().refresh();
    if (kind === 'goal') {
      latest.setSessionGoal(text);
      const session = latest.sessions.find((item) => item.id === sessionId);
      if (session?.planMode) {
        latest.setSessionPlanMode(sessionId, false);
      }
    }
    if (kind === 'plan') {
      const session = latest.sessions.find((item) => item.id === sessionId);
      if (!session?.planMode) latest.togglePlanMode();
    }
    latest.addMessage({
      id: `user-${Date.now()}`,
      role: 'user',
      content: kind === 'goal' ? `/目标 ${text}` : `/计划 ${text}`,
      timestamp: new Date().toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      }),
    });
    const currentSession = latest.sessions.find((item) => item.id === sessionId);
    if (currentSession && currentSession.title === '新对话') {
      latest.renameSession(sessionId, text.slice(0, 16) || '新任务');
    }
    notify(
      kind === 'goal'
        ? '目标运行已创建'
        : result?.pausedRun
          ? '进行中的目标已暂停，计划运行已创建'
          : '计划运行已创建'
    );
    window.dispatchEvent(new CustomEvent('cortex-chat-scroll-to-bottom'));
    return true;
  };

  const notify = (message: string) => {
    setActionNotice(message);
    window.setTimeout(() => setActionNotice((current) => (current === message ? null : current)), 4000);
  };

  const closePlusMenu = () => {
    setShowAttachmentMenu(false);
  };

  // Selecting Goal/Plan only stages the mode on the existing draft: it never
  // sends, starts a run or touches live goal/plan session state. Re-selecting
  // another mode swaps the one canonical prefix instead of stacking them.
  const selectPendingMode = (mode: PendingMode, options: { replace?: boolean } = {}) => {
    const textarea = textareaRef.current;
    const next = selectModeDraft(
      inputVal,
      mode,
      textarea?.selectionStart ?? visibleInput.length,
      textarea?.selectionEnd ?? visibleInput.length,
      Boolean(options.replace)
    );
    setInputVal(next.raw);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(next.selectionStart, next.selectionEnd);
      el.style.height = 'auto';
      el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
    });
  };

  // Removing the chip only drops the staged mode. Body, mentions, attachments
  // and any live goal/plan state stay untouched, and nothing is sent.
  const clearPendingMode = () => {
    if (!modeDraft.mode) return;
    const textarea = textareaRef.current;
    const next = clearModeDraft(
      inputVal,
      textarea?.selectionStart ?? visibleInput.length,
      textarea?.selectionEnd ?? visibleInput.length
    );
    setInputVal(next.raw);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(next.selectionStart, next.selectionEnd);
    });
  };

  const commandQuery = inputVal.startsWith('/') ? inputVal.slice(1).trim().toLowerCase() : '';
  // Built-ins come first and never depend on the remote fetch; remote
  // skills/templates follow, minus any name/alias that duplicates a built-in.
  const availableCommands = useMemo(
    () => [
      ...BUILTIN_COMMANDS,
      ...commands.filter(
        (command) =>
          !BUILTIN_COMMAND_KEYS.has(commandKey(command.name)) &&
          !HIDDEN_COMMAND_NAMES.has(command.name.toLowerCase())
      ),
    ],
    [commands]
  );
  const filteredCommands = availableCommands
    .filter(
      (command) =>
        !commandQuery ||
        command.name.toLowerCase().includes(commandQuery) ||
        (command.aliases || []).some((alias) =>
          alias.toLowerCase().includes(commandQuery)
        ) ||
        command.description.toLowerCase().includes(commandQuery)
    )
    .slice(0, 8);
  // Mode commands (including English aliases) are sent through handleSubmit,
  // and /bot is local, so none of them should block Enter with the palette.
  const isModeCommand = MODE_COMMAND_RE.test(inputVal);
  const showCommandPalette =
    inputVal.startsWith('/') &&
    !isModeCommand &&
    !BOT_COMMAND_RE.test(inputVal) &&
    !SIDE_COMMAND_RE.test(inputVal) &&
    !isStreaming &&
    !commandDismissed;

  useEffect(() => {
    if (!inputVal.startsWith('/') || inputVal === '/') setCommandDismissed(false);
    setCommandIndex(0);
  }, [inputVal]);

  useEffect(() => {
    if (inputVal.startsWith('/') && commands.length === 0) {
      cortexEngine.fetchCommands().then(setCommands).catch(() => {});
    }
  }, [inputVal, commands.length]);

  const applyApprovalMode = (mode: ApprovalMode) => {
    const sessionId = useChatStore.getState().activeSessionId;
    const goal = useGoalRunStore.getState().goal;
    const profileId = useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID;
    const targetGoal = goal && goal.sessionId === sessionId && goal.profileId === profileId ? goal : null;
    if (sessionId) {
      useChatStore.setState((state) => ({ sessions: state.sessions.map((session) =>
        session.id === sessionId ? { ...session, approvalMode: mode,
          ...(targetGoal ? { pendingGoalPermission: { runId: targetGoal.id, mode } } : {}),
          lastUpdatedAt: Date.now() } : session) }));
    } else setApprovalMode(mode);
    cortexEngine.setApprovalMode(mode, sessionId);
    if (mode === 'full') {
      const ui = useUIStore.getState();
      const targetSessionId = useChatStore.getState().activeSessionId;
      for (const req of ui.pendingApprovals) {
        if (req.method !== 'confirm') continue;
        if (!targetSessionId || req.sessionId !== targetSessionId) continue;
        if (!ui.claimApproval(req.id)) continue;
        try {
          if (req.respond) req.respond(true);
          else cortexEngine.respondApproval(req.id, true);
        } finally {
          ui.resolveApproval(req.id);
        }
      }
    }
    setShowPermissionPopover(false);
  };

  const selectCommand = (command: CommandItem) => {
    if (command.builtin === 'side') {
      setInputVal('');
      setCommandDismissed(true);
      requestWorkbenchSideChat();
      return;
    }
    if (command.builtin === 'goal' || command.builtin === 'plan') {
      // Prefill only: selecting never starts a run. The user adds the task and
      // sends through handleSubmit -> applyModeCommand -> launchRun.
      setCommandDismissed(true);
      selectPendingMode(command.builtin, { replace: true });
      return;
    }
    if (command.builtin === 'bot') {
      // Local only: consume the slash text and open the existing Bots modal.
      // Draft attachments/mentions and the current mode stay untouched.
      setInputVal('');
      setCommandDismissed(true);
      setMentionOpen(false);
      setMentionQuery('');
      setBotsOpen(true);
      return;
    }
    setInputVal(`/${command.name} `);
    setCommandDismissed(true);
    textareaRef.current?.focus();
  };

  const sendQueued = (item: QueuedMessage): QueueDispatchOutcome => {
    const text = item.text.trim();
    // Defensive: a queue item edited to /bot is local-only. Open the manager
    // instead of sending it, and let the drain continue to later messages.
    if (isLocalOnlyQueueText(text)) {
      setBotsOpen(true);
      notify('已打开 Bots 管理；这条排队消息不会发送');
      return 'consumed';
    }
    if (!text) {
      // Attachment-only message.
      if (item.attachments.length > 0) {
        cortexEngine.sendPrompt('', item.attachments, item.reasoningLevel, {
          thinkingLevel: item.thinkingLevel,
          mentions: item.mentions,
        });
        return 'dispatched';
      }
      // A blank row is malformed (for example, it was edited down to spaces).
      // Consume it so it cannot block the messages queued behind it.
      notify('排队消息为空，已跳过');
      return 'invalid';
    }
    const mode = applyModeCommand(item.text);
    if (!mode.text) return 'invalid';
    if (mode.kind) {
      if (item.attachments.length > 0) {
        notify('目标/计划命令不支持附件，已跳过该排队消息');
        return 'invalid';
      }
      void launchRun(mode.kind, mode.text);
      return 'dispatched';
    }
    cortexEngine.sendPrompt(mode.text, item.attachments, item.reasoningLevel, {
      thinkingLevel: item.thinkingLevel,
      mentions: item.mentions,
    });
    return 'dispatched';
  };

  const drainQueuedMessages = () => {
    if (queueDrainRef.current) return;
    queueDrainRef.current = true;
    try {
      const store = useChatStore.getState();
      const scope = {
        sessionId: store.activeSessionId ?? 'default',
        profileId: useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID,
      };
      const streaming = Boolean(
        store.activeSessionId && store.streamingSessions[store.activeSessionId]
      );
      const result = drainQueue(queueRef.current, scope, streaming, (item) =>
        sendQueued(item)
      );
      if (result.processed.length > 0) {
        setQueue(() => result.remaining);
      }
    } finally {
      queueDrainRef.current = false;
    }
  };

  useEffect(() => {
    if (isStreaming || steeringPending) return;
    if (skipAutoSendRef.current) {
      skipAutoSendRef.current = false;
      return;
    }
    drainQueuedMessages();
    // activeSessionId is required: a background session's stream can finish
    // while we are viewing another chat, so true→false never fires here.
    // Queue order itself is consumed by drainQueuedMessages, which also
    // advances past local-only (/bot) and malformed rows instead of stalling.
  }, [isStreaming, activeSessionId, queueProfileId, steeringPending]);

  const jumpQueue = async (id: string) => {
    const item = queueRef.current.find((entry) => entry.id === id);
    const chat = useChatStore.getState();
    if (!item || item.steering || item.sessionId !== chat.activeSessionId || item.profileId !== queueProfileId) return;
    if (queueRef.current.some((entry) => entry.sessionId === item.sessionId &&
        entry.profileId === item.profileId && entry.steering === 'sending')) return;
    if (!chat.streamingSessions[item.sessionId]) {
      setQueue((previous) => previous.filter((entry) => entry.id !== id));
      sendQueued(item);
      return;
    }

    const text = item.text.trim();
    if (!text || text.startsWith('/') || item.attachments.length || item.mentions.length) {
      setQueue((previous) => [item, ...previous.filter((entry) => entry.id !== id)]);
      notify('已移到队首，当前任务结束后发送');
      return;
    }

    setQueue((previous) => previous.map((entry) => entry.id === id ? { ...entry, steering: 'sending' } : entry));
    const result = await cortexEngine.steerPrompt(item.sessionId, item.id, text);
    if (result === 'accepted') {
      setQueue((previous) => previous.filter((entry) => entry.id !== id));
    } else if (result === 'rejected') {
      setQueue((previous) => [item, ...previous.filter((entry) => entry.id !== id)]);
    } else {
      setQueue((previous) => previous.map((entry) => entry.id === id ? { ...entry, steering: 'unconfirmed' } : entry));
    }
    if (useChatStore.getState().activeSessionId === item.sessionId &&
        (useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID) === item.profileId) {
      notify(result === 'accepted' ? '已插队，Agent 将在当前步骤后处理' :
        result === 'rejected' ? '当前轮未接收，已移到队首' : '插队未确认送达，消息已保留');
    }
  };

  const removeQueueItem = (id: string) => {
    setQueue((previous) => previous.filter((entry) => entry.id !== id));
    if (editingQueueId === id) {
      setEditingQueueId(null);
      setEditingQueueText('');
    }
  };

  const handleSubmit = (e?: React.FormEvent) => {
    if (e) e.preventDefault();

    // /bot is a local command: intercept before the model-configured check and
    // before the streaming queue so it is never sent or queued. Trailing text
    // still stays local. Draft attachments are deliberately preserved.
    const submittedText = inputVal.trim();
    const side = submittedText.match(SIDE_COMMAND_RE);
    if (side) {
      setInputVal('');
      requestWorkbenchSideChat(side[1]?.trim());
      return;
    }
    if (BOT_COMMAND_RE.test(submittedText)) {
      setInputVal('');
      setCommandDismissed(true);
      setMentionOpen(false);
      setMentionQuery('');
      if (textareaRef.current) textareaRef.current.style.height = 'auto';
      setBotsOpen(true);
      return;
    }

    // A staged mode with a blank visible body has nothing to submit. Bailing
    // here (before the queue and applyModeCommand) keeps Enter/click from
    // implicitly enabling Core planning or starting an empty run.
    if (isPendingModeEmpty) return;

    if (attachmentsLoading > 0) {
      notify('附件正在读取，请稍候');
      return;
    }
    if (!inputVal.trim() && draftAttachments.length === 0) return;

    if (!isModelConfigured) {
      setPopoverView('models');
      setShowModelPopover(true);
      return;
    }

    const userText = inputVal.trim();
    const currentAttachments = [...draftAttachments];
    // Covers /目标, /计划, /goal and /plan (case-insensitive English aliases).
    const isModeCommand = MODE_COMMAND_RE.test(userText);

    if (isModeCommand && currentAttachments.length > 0) {
      notify('目标/计划命令不支持附件，请先移除附件');
      return;
    }

    if (isStreaming) {
      // Queue the raw text (including /目标, /计划 and the English aliases)
      // so the mode command is still recognized when the queued item is sent.
      if (!userText && currentAttachments.length === 0) return;
      setQueue((previous) => [
        ...previous,
        {
          id: `queued-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          sessionId: activeSessionId ?? 'default',
          profileId: queueProfileId,
          text: userText,
          attachments: currentAttachments,
          reasoningLevel,
          thinkingLevel: thinkingLevels[reasoningLevel],
          mentions: [...mentions],
          createdAt: Date.now(),
        },
      ]);
      setQueueCollapsed(false);
      setInputVal('');
      clearDraftAttachments();
      setMentions([]);
      setMentionOpen(false);
      if (textareaRef.current) textareaRef.current.style.height = 'auto';
      return;
    }

    const mode = applyModeCommand(userText);
    if (!mode.text && currentAttachments.length === 0) return;

    if (mode.kind) {
      setInputVal('');
      clearDraftAttachments();
      setMentions([]);
      setMentionOpen(false);
      if (textareaRef.current) textareaRef.current.style.height = 'auto';
      // Restoring a rejected mode command is also a delayed write: only put
      // the text back if the originating chat is still the active one.
      const submittedScope = currentDraftScopeKey();
      void launchRun(mode.kind, mode.text).then((ok) => {
        if (!ok && isSameComposerDraftScope(submittedScope, currentDraftScopeKey())) {
          setInputVal(userText);
        }
      });
      return;
    }

    setInputVal('');
    clearDraftAttachments();
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
    }

    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('cortex-chat-scroll-to-bottom'));
    }

    cortexEngine.sendPrompt(mode.text, currentAttachments, reasoningLevel, {
      thinkingLevel: thinkingLevels[reasoningLevel],
      mentions,
    });
    setMentions([]);
    setMentionOpen(false);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Chinese/Japanese IME uses Enter to pick a candidate.
    if (e.nativeEvent?.isComposing || e.keyCode === 229) return;
    if (mentionOpen && filteredMentions.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setMentionIndex((i) => (i + 1) % filteredMentions.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setMentionIndex((i) => (i - 1 + filteredMentions.length) % filteredMentions.length);
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        pickMention(filteredMentions[mentionIndex]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setMentionOpen(false);
        return;
      }
    }
    if (showCommandPalette && filteredCommands.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setCommandIndex((index) => (index + 1) % filteredCommands.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setCommandIndex(
          (index) => (index - 1 + filteredCommands.length) % filteredCommands.length
        );
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setCommandDismissed(true);
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        selectCommand(filteredCommands[Math.min(commandIndex, filteredCommands.length - 1)]);
        return;
      }
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSubmit();
    }
  };

  const currentRatio =
    isDragging && dragRatio !== null ? dragRatio : maxStep > 0 ? reasoningLevel / maxStep : 0;
  const activeLevel = Math.round(currentRatio * maxStep);
  // Dynamic cosmic effects (flowing wave + twinkling stars) activate ONLY at the highest level (Ultra)
  const ultraEffectOpacity = Math.max(0, Math.min(1, (currentRatio - 0.82) / 0.16));

  return (
    <div
      ref={dockRef}
      className="absolute bottom-0 left-0 w-full pb-6 pt-6 bg-gradient-to-t from-[#eef2f7] via-[#eef2f7]/80 to-transparent pointer-events-none flex justify-center z-20"
    >
      {/* Hidden file input */}
      <input
        type="file"
        multiple
        ref={fileInputRef}
        onChange={handleFilesSelected}
        className="hidden"
      />

      {/* Symmetrically aligned with max-w-3xl mx-auto px-4 */}
      <div className="w-full max-w-3xl px-4 pointer-events-auto relative">
        {/* Floating Scroll-to-Bottom / Generating Indicator Button (Ref: Image 1 & Image 2) */}
        {isScrolledUp && hasMessages && (
          <div className="absolute -top-12 left-1/2 -translate-x-1/2 z-10 pointer-events-auto animate-in fade-in zoom-in-95 duration-200">
            <button
              type="button"
              onClick={handleScrollToBottom}
              onMouseEnter={() => setIsScrollBtnHovered(true)}
              onMouseLeave={() => setIsScrollBtnHovered(false)}
              className="w-9 h-9 rounded-full bg-white/95 backdrop-blur-md border border-slate-200/90 shadow-[0_4px_14px_rgba(0,0,0,0.08)] hover:shadow-[0_6px_20px_rgba(0,0,0,0.14)] hover:bg-white flex items-center justify-center transition-all duration-200 cursor-pointer active:scale-90 group focus:outline-none"
              title="回到底部"
              aria-label="回到底部"
            >
              {isStreaming && !isScrollBtnHovered ? (
                <div className="flex items-center gap-[3px] px-1">
                  <span className="w-1 h-1 rounded-full bg-slate-600 dot-jump-1" />
                  <span className="w-1 h-1 rounded-full bg-slate-600 dot-jump-2" />
                  <span className="w-1 h-1 rounded-full bg-slate-600 dot-jump-3" />
                </div>
              ) : (
                <svg
                  className="w-4 h-4 text-slate-700 transition-transform duration-150 group-hover:translate-y-0.5"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M12 5v14M19 12l-7 7-7-7" />
                </svg>
              )}
            </button>
          </div>
        )}
        {/* Permission Banner - Docked above input, pixel-perfect aligned with input box */}
        {showPermissionBanner && (
          <div className="mb-2 p-3 rounded-2xl border border-amber-200/80 bg-amber-50/90 backdrop-blur-md flex items-start justify-between gap-3 text-xs text-slate-600 shadow-xs animate-in fade-in slide-in-from-bottom-1 duration-150">
            <div className="flex items-start gap-2.5 min-w-0">
              <span className="material-symbols-outlined text-[18px] mt-0.5 text-amber-500 shrink-0">shield</span>
              <div className="min-w-0">
                <span className="font-semibold text-slate-800 block text-xs">工具权限已接入 Cortex 引擎</span>
                <span className="text-[11px] text-slate-500 leading-relaxed block mt-0.5">
                  选择「请求批准」时，每次工具调用都会先弹出确认框；「智能批准」只拦截高风险操作；「完全访问」不拦截。
                </span>
              </div>
            </div>
            <button
              onClick={() => {
                setShowPermissionBanner(false);
                try {
                  localStorage.setItem('cortex-hide-permission-banner', '1');
                } catch {}
              }}
              className="px-2 py-0.5 rounded-lg hover:bg-white/60 text-slate-500 hover:text-slate-800 transition-colors shrink-0 text-xs cursor-pointer"
            >
              不再显示
            </button>
          </div>
        )}



        {/* Queued messages: editable and reorderable while the agent is busy */}
        {activeQueue.length > 0 && (
          <div className="cortex-queue-panel mb-2 rounded-2xl bg-white/90 backdrop-blur-xl border border-slate-200/90 shadow-[0_8px_24px_rgba(15,23,42,0.06)] overflow-hidden">
            <span id={queueHintId} className="sr-only">
              排队消息排序提示：聚焦拖动手柄后，用上、下方向键移动。排序只改变当前对话的发送顺序，不会发送或插队。
            </span>
            <div
              id="cortex-queue-reorder-status"
              role="status"
              aria-live="polite"
              aria-atomic="true"
              className="sr-only"
            >
              {queueAnnouncement}
            </div>
            <button
              type="button"
              onClick={() => setQueueCollapsed((value) => !value)}
              className="cortex-queue-header w-full px-3.5 py-2 flex flex-wrap items-center justify-between gap-3 text-left hover:bg-slate-50/70 transition-colors"
            >
              <div className="flex items-center gap-2 min-w-0">
                <span className="material-symbols-outlined text-[16px] text-blue-500">queue</span>
                <span className="text-xs font-semibold text-slate-700">排队消息</span>
                <span className="text-[10px] font-mono text-slate-400">{activeQueue.length}</span>
                <span className="text-[10px] text-slate-400 truncate">
                  {queueDrag ? '拖到蓝色标记处松开' : '当前任务结束后自动发送'}
                </span>
              </div>
              <span className="material-symbols-outlined text-[16px] text-slate-400">
                {queueCollapsed ? 'expand_less' : 'expand_more'}
              </span>
            </button>

            {!queueCollapsed && (
              <div
                className="px-2.5 pb-2 space-y-1"
                onDragOver={(event) => {
                  // Keep the drop legal when the pointer is exactly on the
                  // 2px insertion gap rather than a row; the last row hover
                  // supplies the insertion slot.
                  const snapshot = queueDragRef.current;
                  if (!snapshot || !isQueueDragForActiveScope(snapshot)) return;
                  event.preventDefault();
                  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
                }}
                onDrop={handleQueueDrop}
              >
                {activeQueue.map((item, index) => {
                  const canReorder = canReorderQueueEntry(item);
                  const isDragged = queueDrag?.itemId === item.id;
                  const markerBefore = queueDrag?.gapIndex === index;
                  return (
                    <React.Fragment key={item.id}>
                      {markerBefore && (
                        <div
                          className="cortex-queue-insertion-marker pointer-events-none mx-1 h-0.5 rounded-full bg-blue-500 shadow-[0_0_0_2px_rgba(59,130,246,0.18)]"
                          aria-hidden="true"
                        />
                      )}
                      <div
                        className={`cortex-queue-row group flex flex-wrap items-start gap-2 rounded-xl px-2 py-1.5 transition-all ${
                          isDragged
                            ? 'opacity-60 bg-blue-50/60 ring-1 ring-blue-200'
                            : 'hover:bg-slate-50'
                        }`}
                        onDragOver={(event) => handleQueueRowDragOver(event, index)}
                        onDrop={handleQueueDrop}
                      >
                        <button
                          type="button"
                          id={`cortex-queue-grip-${item.id}`}
                          className={`cortex-queue-grip mt-0.5 -ml-0.5 w-5 h-5 shrink-0 rounded-md flex items-center justify-center transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40 ${
                            canReorder
                              ? 'cursor-grab active:cursor-grabbing text-slate-300 hover:text-slate-600 hover:bg-slate-100'
                              : 'cursor-not-allowed text-slate-200'
                          }`}
                          draggable={canReorder}
                          aria-label={`第 ${index + 1} 条排队消息：${(item.text || '仅附件').slice(0, 48)}${item.text.length > 48 ? '…' : ''}。拖动排序，或按上、下方向键调整顺序`}
                          aria-describedby={queueHintId}
                          aria-disabled={!canReorder}
                          title={
                            canReorder
                              ? '拖动排序（或聚焦后按 ↑/↓）'
                              : item.steering === 'sending'
                                ? '正在插队，暂不能调整顺序'
                                : '未确认送达，暂不能调整顺序'
                          }
                          onDragStart={(event) => startQueueDrag(event, item, canReorder)}
                          onDragEnd={endQueueDrag}
                          onKeyDown={(event) => handleQueueGripKeyDown(event, item, canReorder)}
                        >
                          <span aria-hidden="true" className="material-symbols-outlined text-[15px]">
                            drag_indicator
                          </span>
                        </button>
                        <span className="mt-1 w-5 shrink-0 text-[10px] font-mono text-slate-400">
                          {index + 1}
                        </span>
                    <div className="cortex-queue-content min-w-0 flex-1">
                      {editingQueueId === item.id ? (
                        <input
                          autoFocus
                          value={editingQueueText}
                          onChange={(event) => setEditingQueueText(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.nativeEvent?.isComposing || event.keyCode === 229) return;
                            if (event.key === 'Enter') {
                              event.preventDefault();
                              setQueue((previous) =>
                                previous.map((entry) =>
                                  entry.id === item.id
                                    ? { ...entry, text: editingQueueText.trim() || entry.text }
                                    : entry
                                )
                              );
                              setEditingQueueId(null);
                              setEditingQueueText('');
                            }
                            if (event.key === 'Escape') {
                              setEditingQueueId(null);
                              setEditingQueueText('');
                            }
                          }}
                          className="w-full bg-white border border-blue-200 rounded-lg px-2 py-1 text-xs text-slate-700 outline-none focus:ring-2 focus:ring-blue-500/20"
                        />
                      ) : (
                        <div
                          className="cortex-queue-text block w-full text-left text-xs text-slate-700 leading-relaxed line-clamp-2 whitespace-pre-wrap break-words select-text cursor-text"
                          title={item.text}
                        >
                          {item.text || '（仅附件）'}
                        </div>
                      )}
                      {item.steering && (
                        <span role="status" className="text-[10px] text-slate-500">
                          {item.steering === 'sending' ? '正在插队…' : '未确认送达'}
                        </span>
                      )}
                      {item.attachments.length > 0 && (
                        <div className="mt-0.5 flex items-center gap-1 text-[9px] text-slate-400">
                          <span className="material-symbols-outlined text-[11px]">attach_file</span>
                          {item.attachments.length} 个附件
                        </div>
                      )}
                    </div>
                    <div className="cortex-queue-actions flex items-center gap-0.5 shrink-0">
                      {editingQueueId === item.id ? (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              setQueue((previous) =>
                                previous.map((entry) =>
                                  entry.id === item.id
                                    ? { ...entry, text: editingQueueText.trim() || entry.text }
                                    : entry
                                )
                              );
                              setEditingQueueId(null);
                              setEditingQueueText('');
                            }}
                            className="w-7 h-7 rounded-lg hover:bg-emerald-50 text-emerald-600 flex items-center justify-center"
                            title="保存"
                          >
                            <span className="material-symbols-outlined text-[15px]">check</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setEditingQueueId(null);
                              setEditingQueueText('');
                            }}
                            className="w-7 h-7 rounded-lg hover:bg-slate-100 text-slate-400 flex items-center justify-center"
                            title="取消"
                          >
                            <span className="material-symbols-outlined text-[15px]">close</span>
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => jumpQueue(item.id)}
                            disabled={steeringPending || item.steering === 'unconfirmed'}
                            className="w-7 h-7 rounded-lg hover:bg-blue-50 text-slate-400 hover:text-blue-600 flex items-center justify-center"
                            title="插队"
                            aria-label={`插队：${item.text || '仅附件消息'}`}
                          >
                            <span className="material-symbols-outlined text-[15px]">arrow_forward</span>
                          </button>
                          <button
                            type="button"
                            disabled={item.steering === 'sending'}
                            onClick={() => {
                              setEditingQueueId(item.id);
                              setEditingQueueText(item.text);
                            }}
                            className="w-7 h-7 rounded-lg hover:bg-slate-100 text-slate-400 hover:text-slate-700 flex items-center justify-center"
                            title="编辑"
                          >
                            <span className="material-symbols-outlined text-[15px]">edit</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => removeQueueItem(item.id)}
                            disabled={item.steering === 'sending'}
                            className="w-7 h-7 rounded-lg hover:bg-rose-50 text-slate-400 hover:text-rose-500 flex items-center justify-center"
                            title="删除"
                          >
                            <span className="material-symbols-outlined text-[15px]">delete</span>
                          </button>
                        </>
                      )}
                    </div>
                      </div>
                    </React.Fragment>
                  );
                })}
                {queueDrag?.gapIndex === activeQueue.length && (
                  <div
                    className="cortex-queue-insertion-marker pointer-events-none mx-1 h-0.5 rounded-full bg-blue-500 shadow-[0_0_0_2px_rgba(59,130,246,0.18)]"
                    aria-hidden="true"
                  />
                )}
              </div>
            )}
          </div>
        )}

        {/* Docked Goal / Plan tray tucked directly into the top of the input capsule */}
        <GoalStatusStrip />

        {/* Input Capsule Box */}
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setIsFileDragging(true);
          }}
          onDragLeave={() => setIsFileDragging(false)}
          onDrop={handleFileDrop}
          className={`relative z-20 rounded-3xl p-3 flex flex-col bg-white/90 backdrop-blur-xl border shadow-[0_8px_30px_rgba(0,0,0,0.06)] focus-within:shadow-[0_12px_36px_rgba(0,0,0,0.09)] focus-within:bg-white transition-[background-color,border-color,box-shadow] duration-150 ${
            isFileDragging
              ? 'border-blue-400 ring-2 ring-blue-300/40 bg-blue-50/80'
              : 'border-slate-200/90 focus-within:border-slate-400'
          }`}
        >
          {isFileDragging && !showApprovalOnly && (
            <div className="absolute inset-0 z-40 rounded-3xl border-2 border-dashed border-blue-400 bg-blue-50/70 flex items-center justify-center gap-2 text-xs font-semibold text-blue-700 pointer-events-none">
              <span className="material-symbols-outlined text-[18px]">upload_file</span>
              松开以添加附件
            </div>
          )}
          {/* One measured body viewport for the mutually exclusive approval
              and normal composer states. Whichever state is inactive is
              hidden (display:none + inert), so the textarea keeps its DOM
              identity, draft and selection. */}
          <div
            data-cortex-composer-body-state={showApprovalOnly ? 'approval' : 'compose'}
            className={`flex w-full min-w-0 flex-col justify-end ${
              composerBodyAnimating
                ? 'overflow-hidden transition-[height] duration-200 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none'
                : ''
            }`}
            style={
              composerBodyHeight === null ? undefined : { height: `${composerBodyHeight}px` }
            }
          >
            <div
              ref={approvalContentRef}
              data-cortex-approval-slot
              data-approval-slot-state={showApprovalOnly ? 'open' : 'closed'}
              inert={!showApprovalOnly}
              aria-hidden={showApprovalOnly ? undefined : true}
              className={`w-full shrink-0 ${showApprovalOnly ? '' : 'hidden'}`}
            >
              {showApprovalOnly && !hasOwnPendingApproval && (
                <div className="flex justify-end pb-1">
                  <button
                    type="button"
                    onClick={() => {
                      setVoluntaryReviewSessionId(null);
                      requestAnimationFrame(() => textareaRef.current?.focus());
                    }}
                    className="flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-semibold text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-700 cursor-pointer"
                    title="返回输入，不处理待批准请求"
                  >
                    <span className="material-symbols-outlined text-[14px]">arrow_back</span>
                    返回输入
                  </button>
                </div>
              )}
              <InlineApproval variant="integrated" restoreFocusRef={textareaRef} />
            </div>
            <div
              ref={normalComposerRef}
              data-cortex-composer-normal
              inert={showApprovalOnly ? true : undefined}
              aria-hidden={showApprovalOnly ? true : undefined}
              className={`w-full min-w-0 shrink-0 ${showApprovalOnly ? 'hidden' : ''}`}
            >
          {/* @-mention picker: sibling windows of the same project (code sessions only) */}
          {mentionOpen && (
            <div className="absolute bottom-full left-0 right-0 mb-2 rounded-2xl bg-white/[0.97] backdrop-blur-xl border border-slate-200/90 shadow-[0_18px_48px_rgba(15,23,42,0.14),0_2px_8px_rgba(15,23,42,0.06)] overflow-hidden z-50 animate-in fade-in slide-in-from-bottom-1 duration-150 font-body">
              <div className="px-3.5 py-2 border-b border-slate-100 bg-slate-50/70 flex items-center justify-between">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                  引用同项目窗口
                </span>
                <span className="text-[10px] text-slate-400">↑↓ 选择 · Enter 引用</span>
              </div>
              <div className="max-h-64 overflow-y-auto no-scrollbar p-1.5">
                {filteredMentions.length === 0 ? (
                  <div className="px-3 py-3 text-[11px] text-slate-400">
                    同项目暂无匹配的窗口
                  </div>
                ) : (
                  filteredMentions.map((m, idx) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => pickMention(m)}
                      onMouseEnter={() => setMentionIndex(idx)}
                      className={`w-full text-left px-2.5 py-1.5 rounded-xl text-xs transition-colors ${
                        idx === mentionIndex
                          ? 'bg-blue-50 text-blue-700'
                          : 'text-slate-700 hover:bg-slate-100/80'
                      }`}
                    >
                      <span className="font-medium">@{m.title}</span>
                      <span className="block text-[10px] text-slate-400 truncate">{m.id}</span>
                    </button>
                  ))
                )}
              </div>
            </div>
          )}
          {/* Cortex slash command palette (skills + prompt templates) */}
          {showCommandPalette && (
            <div className="absolute bottom-full left-0 right-0 mb-2 rounded-2xl bg-white/[0.97] backdrop-blur-xl border border-slate-200/90 shadow-[0_18px_48px_rgba(15,23,42,0.14),0_2px_8px_rgba(15,23,42,0.06)] overflow-hidden z-50 animate-in fade-in slide-in-from-bottom-1 duration-150 font-body">
              <div className="px-3.5 py-2 border-b border-slate-100 bg-slate-50/70 flex items-center justify-between">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                  Cortex 命令
                </span>
                <span className="text-[10px] text-slate-400">↑↓ 选择 · Enter 插入</span>
              </div>
              <div className="max-h-64 overflow-y-auto no-scrollbar p-1.5">
                {filteredCommands.length === 0 ? (
                  <div className="px-3 py-3 text-[11px] text-slate-400">
                    没有匹配的命令（在 ~/.cortex/agent/skills 或 prompts 中添加）
                  </div>
                ) : (
                  filteredCommands.map((command, index) => (
                    <button
                      key={`${command.source}:${command.name}`}
                      type="button"
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => selectCommand(command)}
                      className={`w-full text-left px-2.5 py-2 rounded-xl flex items-center gap-2.5 transition-colors cursor-pointer ${
                        index === commandIndex ? 'bg-blue-50/90 shadow-2xs' : 'hover:bg-slate-100/80'
                      }`}
                    >
                      <span
                        className={`material-symbols-outlined text-[16px] shrink-0 ${
                          command.source === 'builtin'
                            ? 'text-amber-500'
                            : command.source === 'skill'
                              ? 'text-blue-500'
                              : 'text-violet-500'
                        }`}
                      >
                        {command.source === 'builtin'
                          ? command.icon || 'terminal'
                          : command.source === 'skill'
                            ? 'extension'
                            : 'terminal'}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-[11px] font-semibold text-slate-800 truncate">
                          /{command.name}
                        </span>
                        {command.description && (
                          <span className="block text-[10px] text-slate-500 truncate">
                            {command.description}
                          </span>
                        )}
                      </span>
                      <span
                        className={`text-[9px] px-1.5 py-0.5 rounded shrink-0 ${
                          command.source === 'builtin'
                            ? 'bg-amber-50 text-amber-600'
                            : 'bg-slate-100 text-slate-500'
                        }`}
                      >
                        {command.source === 'builtin'
                          ? '内置'
                          : command.source === 'skill'
                            ? 'skill'
                            : 'template'}
                      </span>
                    </button>
                  ))
                )}
              </div>
            </div>
          )}

          {/* Attachments preview inside input capsule (Matching Reference Image 2) */}
          {draftAttachments.length > 0 && (
            <div className="mb-2 flex flex-wrap items-center gap-2.5 px-1 pt-0.5">
              <AnimatePresence>
                {draftAttachments.map((att) => {
                  const isImg =
                    att.type?.startsWith('image/') ||
                    att.mimeType?.startsWith('image/') ||
                    Boolean(att.previewUrl) ||
                    /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(att.name);

                  if (isImg && att.previewUrl) {
                    return (
                      <motion.div
                        key={att.id}
                        initial={{ opacity: 0, scale: 0.8, y: 6 }}
                        animate={{ opacity: 1, scale: 1, y: 0 }}
                        exit={{ opacity: 0, scale: 0.8, y: -6 }}
                        transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
                        className="group relative w-14 h-14 rounded-2xl overflow-hidden border border-slate-200/90 bg-slate-100 shadow-xs cursor-pointer select-none shrink-0 transition-all hover:ring-2 hover:ring-blue-400/40"
                        onClick={() => setZoomedImage({ url: att.previewUrl!, name: att.name })}
                        title="点击放大查看图片"
                      >
                        <img
                          src={att.previewUrl}
                          alt={att.name}
                          className="w-full h-full object-cover transition-transform duration-200 group-hover:scale-105"
                        />
                        {/* Hover subtle zoom hint overlay */}
                        <div className="absolute inset-0 bg-black/25 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center pointer-events-none">
                          <span className="material-symbols-outlined text-white text-[16px] drop-shadow-md">
                            zoom_in
                          </span>
                        </div>
                        {/* Delete button (small round close icon on top-right) */}
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            removeDraftAttachment(att.id);
                          }}
                          className="absolute top-1 right-1 w-4 h-4 rounded-full bg-slate-900/70 hover:bg-slate-900 text-white flex items-center justify-center transition-all shadow-xs cursor-pointer z-10"
                          title="移除图片"
                        >
                          <span className="material-symbols-outlined text-[10px]">close</span>
                        </button>
                      </motion.div>
                    );
                  }

                  // Non-image file card
                  return (
                    <motion.div
                      key={att.id}
                      initial={{ opacity: 0, scale: 0.85, y: 6 }}
                      animate={{ opacity: 1, scale: 1, y: 0 }}
                      exit={{ opacity: 0, scale: 0.85, y: -6 }}
                      transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
                      className="relative group bg-slate-50 border border-slate-200/90 rounded-xl px-2.5 py-1.5 flex items-center gap-2 text-xs shadow-xs max-w-[200px]"
                    >
                      <span className="material-symbols-outlined text-[16px] text-blue-600 shrink-0">
                        description
                      </span>
                      <span className="font-medium text-slate-700 truncate text-[11px] flex-1">
                        {att.name}
                      </span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          removeDraftAttachment(att.id);
                        }}
                        className="w-4 h-4 rounded-full hover:bg-slate-200 text-slate-400 hover:text-slate-700 flex items-center justify-center transition-colors cursor-pointer shrink-0"
                        title="移除附件"
                      >
                        <span className="material-symbols-outlined text-[11px]">close</span>
                      </button>
                    </motion.div>
                  );
                })}
              </AnimatePresence>
            </div>
          )}

          {/* Current mode chip (plan-only); the live goal state is shown in
              the GoalStatusStrip above the composer. */}
          {activeSession?.planMode && (
            <div className="flex flex-wrap items-center gap-1.5 px-2 pb-1">
              {activeSession?.planMode && (
                <span className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200 font-medium">
                  <span className="material-symbols-outlined text-[12px]">visibility</span>
                  计划模式 · 只读
                  <button
                    type="button"
                    onClick={() => {
                      handleTogglePlanMode();
                    }}
                    className="text-indigo-400 hover:text-red-500 cursor-pointer leading-none"
                    title="退出计划模式"
                  >
                    ×
                  </button>
                </span>
              )}
            </div>
          )}

          {/* @-mentioned windows (chips) */}
          {mentions.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 px-2 pb-1">
              {mentions.map((m) => (
                <span
                  key={m.id}
                  className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full bg-blue-50 text-blue-700 border border-blue-200 font-medium"
                >
                  @{m.title}
                  <button
                    type="button"
                    onClick={() => removeMention(m.id)}
                    className="text-blue-400 hover:text-red-500 cursor-pointer leading-none"
                    title="取消引用"
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}

          {/* Top Textarea */}
          <textarea
            ref={textareaRef}
            rows={1}
            value={visibleInput}
            onChange={handleInputChange}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            onCompositionStart={() => setIsComposingInput(true)}
            onCompositionEnd={() => setIsComposingInput(false)}
            placeholder={
              modeDraft.mode
                ? MODE_PLACEHOLDERS[modeDraft.mode]
                : isModelConfigured
                  ? "使用 Cortex 开始工作，输入指令或需求..."
                  : "输入指令或需求 (发送前请配置模型 API Key)..."
            }
            className="w-full bg-transparent border-none outline-none focus:ring-0 px-2 py-1 text-sm text-slate-800 placeholder-slate-400 resize-none max-h-32 no-scrollbar leading-relaxed"
          />

          {/* Bottom Actions Row (Matching Image 2 exactly). Narrow center
              columns wrap the two groups onto separate lines instead of
              letting the toolbar overflow and clip. */}
          <div className="flex flex-wrap items-center justify-between gap-2 mt-1 pt-1.5 border-t border-slate-100/90">
            {/* Left Area: (+) Attachment + 完全访问 Badge (Image 2 Left Box) */}
            <div className="flex items-center gap-2">
              <div className="relative" ref={plusMenuRef}>
                <button
                  onClick={() => {
                    setShowAttachmentMenu((open) => !open);
                  }}
                  className={`w-8 h-8 rounded-xl border flex items-center justify-center transition-colors cursor-pointer ios-spring-press ${
                    showAttachmentMenu
                      ? 'bg-slate-100 border-slate-300 text-slate-800'
                      : 'bg-white/80 border-slate-200/90 text-slate-500 hover:text-slate-800 hover:bg-white'
                  }`}
                  title="添加文件、目标或执行指令"
                >
                  <span className={`material-symbols-outlined text-[19px] transition-transform ${showAttachmentMenu ? 'rotate-45' : ''}`}>
                    add
                  </span>
                </button>

                {imageComposerOpen && (
                  <div className="absolute bottom-11 left-0 z-50 w-[min(340px,70vw)]">
                    <ImageComposer draft={visibleInput} close={() => setImageComposerOpen(false)} />
                  </div>
                )}
                {showAttachmentMenu && (
                  <div className="absolute bottom-11 left-0 w-[300px] bg-white/95 backdrop-blur-xl rounded-2xl p-1.5 shadow-2xl border border-slate-200/90 z-50 origin-bottom-left ios-spring-pop-bl">
                    <div className="px-2.5 pt-1.5 pb-1 text-[10px] font-semibold tracking-wide text-slate-400">添加</div>
                    <button
                      onClick={() => { triggerFilePicker(); closePlusMenu(); }}
                      className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-xl text-xs text-slate-700 hover:bg-slate-100 transition-colors text-left cursor-pointer ios-spring-press-subtle"
                    >
                      <span className="material-symbols-outlined text-[16px] text-blue-600">description</span>
                      <span className="font-medium">文件</span>
                      <span className="ml-auto text-[10px] text-slate-400">上传附件</span>
                    </button>
                    <button type="button" onClick={() => { closePlusMenu(); setImageComposerOpen(true); }}
                      className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs text-slate-700 hover:bg-slate-100">
                      <span aria-hidden="true" className="material-symbols-outlined text-[16px] text-blue-600">image</span>
                      <span className="font-medium">生成图片</span>
                    </button>
                    <button
                      onClick={() => {
                        closePlusMenu();
                        selectPendingMode('goal');
                      }}
                      className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-xl text-xs text-slate-700 hover:bg-slate-100 transition-colors text-left cursor-pointer ios-spring-press-subtle"
                    >
                      <span className="material-symbols-outlined text-[16px] text-amber-600">flag</span>
                      <span className="font-medium">目标</span>
                      <span className="ml-auto text-[10px] text-slate-400">{activeSession?.goal ? '已设置' : '长期任务'}</span>
                    </button>
                    <button
                      onClick={() => {
                        closePlusMenu();
                        if (activeSession?.planMode) {
                          handleTogglePlanMode();
                          return;
                        }
                        selectPendingMode('plan');
                      }}
                      className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-xl text-xs text-slate-700 hover:bg-slate-100 transition-colors text-left cursor-pointer ios-spring-press-subtle"
                    >
                      <span className="material-symbols-outlined text-[16px] text-indigo-600">checklist</span>
                      <span className="font-medium">{activeSession?.planMode ? '关闭计划' : '计划'}</span>
                      <span className="ml-auto text-[10px] text-slate-400">{activeSession?.planMode ? '已开启' : '只读计划'}</span>
                    </button>

                  </div>
                )}

                {actionNotice && (
                  <div className="absolute bottom-11 left-12 max-w-[300px] rounded-lg bg-slate-900/90 text-white text-[10px] px-2.5 py-1.5 shadow-lg truncate z-50">
                    {actionNotice}
                  </div>
                )}
              </div>

              {/* Permission Level Popover Trigger (Image: [⏱️ 完全访问]) */}
              <div className="relative" ref={permissionPopoverRef}>
                <button
                  onClick={() => setShowPermissionPopover(!showPermissionPopover)}
                  className={`flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-medium border transition-[background-color,border-color,color,box-shadow] duration-150 ease-out cursor-pointer select-none ios-spring-press ${
                    modePillPulse ? 'ios-pill-bounce' : ''
                  } ${
                    approvalMode === 'full'
                      ? 'bg-orange-50/90 text-orange-600 border-orange-200 hover:bg-orange-100 shadow-[0_2px_8px_rgba(249,115,22,0.12)]'
                      : approvalMode === 'smart'
                      ? 'bg-blue-50/90 text-blue-600 border-blue-200 hover:bg-blue-100 shadow-[0_2px_8px_rgba(37,99,235,0.12)]'
                      : 'bg-slate-100 text-slate-700 border-slate-200 hover:bg-slate-200/80 shadow-2xs'
                  }`}
                  title="点击切换权限批准模式"
                >
                  <span
                    key={approvalMode}
                    className="inline-flex items-center gap-1.5 animate-in fade-in zoom-in-75 duration-250"
                  >
                    <span className="material-symbols-outlined text-[14px]">
                      {approvalMode === 'full'
                        ? 'error_outline'
                        : approvalMode === 'smart'
                        ? 'verified_user'
                        : 'pan_tool'}
                    </span>
                    <span className="font-semibold tracking-tight">
                      {approvalMode === 'full'
                        ? '完全访问'
                        : approvalMode === 'smart'
                        ? '帮我批准'
                        : '请求批准'}
                    </span>
                  </span>
                </button>

                {/* Permission Popover Menu matching media_1794682458088_da60d1de.png */}
                {showPermissionPopover && (
                  <div className="absolute bottom-9 left-0 w-[300px] bg-white rounded-2xl p-3 shadow-2xl border border-slate-200/90 z-50 origin-bottom-left ios-spring-pop-bl font-body">
                    {/* Header Row */}
                    <div className="flex items-center justify-between px-1 pb-2 border-b border-slate-100">
                      <span className="text-xs text-slate-500 font-medium">
                        权限模式
                      </span>
                    </div>

                    {/* 3 Options */}
                    <div className="space-y-1 pt-1.5">
                      {/* Option 1: 请求批准 */}
                      <div
                        onClick={() => {
                          applyApprovalMode('ask');
                        }}
                        className={`flex items-start gap-3 p-2 rounded-xl cursor-pointer transition-colors ${
                          approvalMode === 'ask'
                            ? 'bg-slate-50'
                            : 'hover:bg-slate-50/80'
                        }`}
                      >
                        <span className="material-symbols-outlined text-[18px] text-slate-700 shrink-0 mt-0.5">
                          pan_tool
                        </span>
                        <div className="flex-1 min-w-0">
                          <span className="text-xs font-bold text-slate-800 block">
                            请求批准
                          </span>
                          <span className="text-[11px] text-slate-500 block leading-tight mt-0.5">
                            编辑外部文件和使用互联网时始终询问
                          </span>
                        </div>
                        {approvalMode === 'ask' && (
                          <span className="material-symbols-outlined text-[17px] text-slate-800 shrink-0 mt-0.5 animate-in fade-in zoom-in-75 duration-200">
                            check
                          </span>
                        )}
                      </div>

                      {/* Option 2: 帮我批准 */}
                      <div
                        onClick={() => {
                          applyApprovalMode('smart');
                        }}
                        className={`flex items-start gap-3 p-2 rounded-xl cursor-pointer transition-colors ${
                          approvalMode === 'smart'
                            ? 'bg-slate-50'
                            : 'hover:bg-slate-50/80'
                        }`}
                      >
                        <span className="material-symbols-outlined text-[18px] text-slate-700 shrink-0 mt-0.5">
                          verified_user
                        </span>
                        <div className="flex-1 min-w-0">
                          <span className="text-xs font-bold text-slate-800 block">
                            帮我批准
                          </span>
                          <span className="text-[11px] text-slate-500 block leading-tight mt-0.5">
                            仅对检测到的风险操作请求批准
                          </span>
                        </div>
                        {approvalMode === 'smart' && (
                          <span className="material-symbols-outlined text-[17px] text-slate-800 shrink-0 mt-0.5 animate-in fade-in zoom-in-75 duration-200">
                            check
                          </span>
                        )}
                      </div>

                      {/* Option 3: 完全访问权限 */}
                      <div
                        onClick={() => {
                          applyApprovalMode('full');
                        }}
                        className={`flex items-start gap-3 p-2 rounded-xl cursor-pointer transition-colors ${
                          approvalMode === 'full'
                            ? 'bg-orange-50/60'
                            : 'hover:bg-orange-50/30'
                        }`}
                      >
                        <span
                          className={`material-symbols-outlined text-[18px] shrink-0 mt-0.5 ${
                            approvalMode === 'full' ? 'text-orange-600' : 'text-slate-700'
                          }`}
                        >
                          error_outline
                        </span>
                        <div className="flex-1 min-w-0">
                          <span
                            className={`text-xs font-bold block ${
                              approvalMode === 'full' ? 'text-orange-600' : 'text-slate-800'
                            }`}
                          >
                            完全访问权限
                          </span>
                          <span
                            className={`text-[11px] block leading-tight mt-0.5 ${
                              approvalMode === 'full' ? 'text-orange-600/90' : 'text-slate-500'
                            }`}
                          >
                            所有工具与命令直接执行，不再弹出允许确认。
                          </span>
                        </div>
                        {approvalMode === 'full' && (
                          <span className="material-symbols-outlined text-[17px] text-orange-600 shrink-0 mt-0.5 animate-in fade-in zoom-in-75 duration-200">
                            check
                          </span>
                        )}
                      </div>
                    </div>
                    <p className="px-1 pt-2 mt-1 border-t border-slate-100 text-[10px] leading-tight text-slate-400">
                      审批由 Cortex 引擎实际执行；切换模式后下一条消息生效。
                    </p>
                  </div>
                )}
              </div>
              {!showApprovalOnly && !hasOwnPendingApproval && hasForeignPendingApprovals && activeSessionId && (
                <button
                  type="button"
                  onClick={() => {
                    if (activeSessionId) setVoluntaryReviewSessionId(activeSessionId);
                  }}
                  className="flex items-center gap-1.5 rounded-full border border-amber-200 bg-amber-50/90 px-3 py-1 text-[11px] font-medium text-amber-700 shadow-2xs transition-colors hover:bg-amber-100 cursor-pointer ios-spring-press"
                  title="查看其他会话的待处理请求"
                >
                  <span className="material-symbols-outlined text-[14px]">pending_actions</span>
                  <span className="font-semibold tracking-tight">待处理请求</span>
                  <span className="rounded-full bg-amber-100 px-1.5 py-0.5 text-[9px] font-semibold text-amber-700">
                    {approvalScope.otherCount}
                  </span>
                </button>
              )}
              {modeDraft.mode && (
                <PendingModeChip mode={modeDraft.mode} onClear={clearPendingMode} />
              )}
            </div>

            {/* Right Area: Model & Reasoning Intensity + Mic + Send (Image 2 & 3).
                ml-auto keeps the group right-aligned when it wraps onto its
                own line; its own flex-wrap lets long model names reflow. */}
            <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
              {/* Context Meter Button (Moved from TopBar) */}
              <SessionContextButton />

              {/* Model & Reasoning Intensity Pill Trigger */}
              <div className="relative" ref={popoverRef}>
                <button
                  onClick={() => {
                    if (!isModelConfigured) {
                      setSettingsActiveTab('tab-models');
                      setSettingsOpen(true);
                      return;
                    }
                    setShowModelPopover(!showModelPopover);
                  }}
                  className={`flex items-center gap-1.5 px-3 py-1 rounded-full text-xs transition-[background-color,border-color,color,box-shadow] duration-150 ease-out cursor-pointer ios-spring-press-subtle ${
                    modelPillPulse ? 'ios-pill-bounce' : ''
                  } ${
                    !isModelConfigured
                      ? 'bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200/90 font-medium'
                      : showModelPopover
                      ? 'bg-slate-200 text-slate-900 font-semibold shadow-inner'
                      : 'bg-slate-100 hover:bg-slate-200/80 text-slate-700 font-medium shadow-2xs'
                  }`}
                  title={!isModelConfigured ? '未配置可用模型，点击配置 API Key' : '切换模型与推理强度'}
                >
                  <span
                    key={`${selectedModel}-${reasoningLevel}`}
                    className="inline-flex items-center gap-1.5 animate-in fade-in zoom-in-75 duration-250"
                  >
                    {!isModelConfigured && (
                      <span className="material-symbols-outlined text-[13px] text-amber-500">warning</span>
                    )}
                    <span className="truncate max-w-[130px] font-medium">{selectedModel}</span>
                    <span
                      className={`font-semibold transition-colors duration-200 ${
                        thinkingLevels[reasoningLevel] === 'off' || maxStep === 0
                          ? 'text-slate-400'
                          : reasoningLevel === maxStep
                            ? 'text-purple-600'
                            : reasoningLevel === maxStep - 1
                              ? 'text-indigo-600'
                              : reasoningLevel === 2
                                ? 'text-blue-600'
                                : reasoningLevel === 1
                                  ? 'text-sky-600'
                                  : 'text-blue-500'
                      }`}
                    >
                      {reasoningLabels[reasoningLevel] || reasoningLabels[0]}
                    </span>
                  </span>
                  <span
                    className={`material-symbols-outlined text-[14px] text-slate-400 transition-transform duration-300 ease-out ${
                      showModelPopover ? 'rotate-180 text-slate-700' : 'rotate-0'
                    }`}
                  >
                    keyboard_arrow_down
                  </span>
                </button>

                {/* Popover: 1st Click = Reasoning Intensity Slider (Image 10), Click Red Box = Model Selection (Image 6) */}
                {showModelPopover && (
                  <div className="absolute bottom-11 right-0 w-[260px] bg-white rounded-2xl p-3 shadow-2xl border border-slate-200/90 z-50 origin-bottom-right ios-spring-pop-bottom select-none font-body overflow-hidden">
                    <AnimatePresence mode="wait" initial={false} custom={navDirection}>
                      {popoverView === 'reasoning' ? (
                        /* ====== View 1: Reasoning Intensity Popover (Image 1 & Image 2) ====== */
                        <motion.div
                          key="reasoning"
                          custom={navDirection}
                          variants={{
                            enter: (dir: string) => ({
                              x: dir === 'backward' ? -12 : 12,
                              opacity: 0,
                            }),
                            center: {
                              x: 0,
                              opacity: 1,
                            },
                            exit: (dir: string) => ({
                              x: dir === 'forward' ? -12 : 12,
                              opacity: 0,
                            }),
                          }}
                          initial="enter"
                          animate="center"
                          exit="exit"
                          transition={{ duration: 0.12, ease: [0.16, 1, 0.3, 1] }}
                          className="w-full"
                        >
                        {/* Top Row: Center Pill (centered) + Reset on right (lightning bolt removed) */}
                        <div className="flex items-center justify-between">
                          {/* Placeholder to keep center pill perfectly centered */}
                          <div className="w-7 h-7" />

                          {/* Center: Reasoning Level on top (clean text), Model Name > in grey pill below (深色区域只在模型位置) */}
                          <div className="flex flex-col items-center justify-center select-none">
                            <span
                              className={`text-xs font-bold leading-tight pointer-events-none select-none transition-colors mb-1 ${
                                activeLevel === maxStep
                                  ? 'text-purple-600'
                                  : activeLevel === maxStep - 1
                                  ? 'text-indigo-600'
                                  : activeLevel === 2
                                  ? 'text-blue-600'
                                  : activeLevel === 1
                                  ? 'text-sky-600'
                                  : 'text-blue-500'
                              }`}
                            >
                              {reasoningLabels[activeLevel]}
                            </span>
                            {/* ONLY THE MODEL BUTTON has the grey background (media_1794684242482_fdbe5463.png) */}
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setNavDirection('forward');
                                setPopoverView('models');
                              }}
                              className="flex items-center gap-1 text-[11px] font-medium text-slate-700 hover:text-slate-900 bg-[#f4f4f5] hover:bg-[#ebebeb] px-2.5 py-1 rounded-lg transition-colors cursor-pointer group shadow-2xs ios-spring-press-subtle"
                              title="点击切换模型"
                            >
                              <span>{selectedModel}</span>
                              <span className="material-symbols-outlined text-[13px] text-slate-400 group-hover:text-slate-600 transition-colors">
                                chevron_right
                              </span>
                            </button>
                          </div>

                          {/* Reset button (hidden when model has only 1 standard level) */}
                          {maxStep > 0 ? (
                            <button
                              type="button"
                              onClick={() => {
                                const lowIdx = thinkingLevels.indexOf('low');
                                setReasoningLevel(lowIdx >= 0 ? lowIdx : 0);
                              }}
                              className="w-7 h-7 rounded-lg hover:bg-slate-100 text-slate-400 hover:text-slate-700 flex items-center justify-center transition-all cursor-pointer ios-spring-press"
                              title="恢复默认思考强度"
                            >
                              <span className="material-symbols-outlined text-[16px]">refresh</span>
                            </button>
                          ) : (
                            <div className="w-7 h-7" />
                          )}
                        </div>

                        {/* Animated & Flowing Slider Track (only when model supports multiple levels) */}
                        {maxStep > 0 ? (
                        <div
                          ref={trackRef}
                          onMouseDown={(e) => {
                            e.preventDefault();
                            setIsDragging(true);
                            updateDrag(e.clientX);
                          }}
                          className={`relative w-full h-7 bg-slate-200/90 rounded-full select-none mt-3 overflow-hidden shadow-inner ${
                            isDragging ? 'cursor-grabbing' : 'cursor-grab'
                          }`}
                        >
                          {/* Active Fill Track (GPU-Accelerated, Zero-Twitch, Continuous Natural Flow) */}
                          <div
                            style={{
                              width:
                                currentRatio >= 0.96
                                  ? '100%'
                                  : `calc(2px + ${currentRatio} * (100% - 28px) + 24px)`,
                              transition: isDragging
                                ? 'none'
                                : 'width 0.38s cubic-bezier(0.34, 1.56, 0.64, 1)',
                            }}
                            className="absolute left-0 top-0 bottom-0 rounded-full overflow-hidden pointer-events-none"
                          >
                            {/* Layer 1: Base Static Gradient (固定在全轨 236px 宽度上，随拖拽自然揭开全谱渐变：深蓝->电蓝->靛蓝->紫色) */}
                            <div
                              style={{
                                width: '236px',
                                minWidth: '236px',
                                background:
                                  'linear-gradient(90deg, #1d4ed8 0%, #2563eb 25%, #4f46e5 50%, #7c3aed 75%, #9333ea 100%)',
                              }}
                              className="absolute left-0 top-0 bottom-0 pointer-events-none"
                            />

                            {/* Layer 2: 最强强度 (Ultra) 专属 GPU 流动动效 (只有拉到最强时才淡入动效) */}
                            <div
                              style={{
                                opacity: ultraEffectOpacity,
                                transition: isDragging ? 'none' : 'opacity 0.35s ease',
                                width: '236px',
                                minWidth: '236px',
                              }}
                              className="absolute left-0 top-0 bottom-0 overflow-hidden pointer-events-none"
                            >
                              <div
                                style={{
                                  background:
                                    'linear-gradient(90deg, #1d4ed8 0%, #2563eb 8%, #4f46e5 17%, #7c3aed 25%, #9333ea 33%, #4f46e5 42%, #1d4ed8 50%, #2563eb 58%, #4f46e5 67%, #7c3aed 75%, #9333ea 83%, #4f46e5 92%, #1d4ed8 100%)',
                                  animationPlayState: ultraEffectOpacity > 0 ? 'running' : 'paused',
                                }}
                                className="gpu-fluid-wave"
                              />
                            </div>

                            {/* Layer 3: 最强强度 (Ultra) 专属 闪烁星芒浮动粒子 */}
                            <div
                              style={{
                                opacity: ultraEffectOpacity,
                                transition: isDragging ? 'none' : 'opacity 0.35s ease',
                                width: '236px',
                                minWidth: '236px',
                              }}
                              className="absolute left-0 top-0 bottom-0 pointer-events-none"
                            >
                              {starParticles.map((star, idx) => (
                                <div
                                  key={idx}
                                  style={{
                                    left: star.left,
                                    top: star.top,
                                    width: `${star.size}px`,
                                    height: `${star.size}px`,
                                    animation: `starTwinkleAndFloat ${star.duration} ease-in-out infinite ${star.delay}`,
                                    animationPlayState: ultraEffectOpacity > 0 ? 'running' : 'paused',
                                    boxShadow: star.glow
                                      ? '0 0 6px 2px rgba(255, 255, 255, 0.95)'
                                      : '0 0 2.5px 0.5px rgba(255, 255, 255, 0.6)',
                                  }}
                                  className="absolute rounded-full bg-white"
                                />
                              ))}
                            </div>
                          </div>

                          {/* 5 Stops Discrete Dots */}
                          {Array.from({ length: maxStep + 1 }, (_, step) => step).map((step) => {
                            const stepRatio = maxStep > 0 ? step / maxStep : 0;
                            const isCovered = Math.abs(currentRatio - stepRatio) < 0.08;
                            const isBeforeKnob = stepRatio < currentRatio;

                            return (
                              <div
                                key={step}
                                style={{
                                  left: `calc(14px + ${step} * ((100% - 28px) / ${maxStep || 1}))`,
                                }}
                                className={`absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-1.5 h-1.5 rounded-full transition-all duration-200 z-10 pointer-events-none ${
                                  isCovered
                                    ? 'opacity-0'
                                    : isBeforeKnob
                                    ? currentRatio >= 0.88
                                      ? 'opacity-0'
                                      : 'bg-white/80'
                                    : 'bg-slate-400/90 group-hover:bg-slate-500'
                                }`}
                              />
                            );
                          })}

                          {/* White Circular Sliding Knob (Mouse Follows Real-Time on Drag, Spring Snaps on Release) */}
                          <div
                            style={{
                              left: `calc(2px + ${currentRatio} * (100% - 28px))`,
                              transition: isDragging
                                ? 'none'
                                : 'left 0.38s cubic-bezier(0.34, 1.56, 0.64, 1), transform 0.2s cubic-bezier(0.34, 1.56, 0.64, 1), box-shadow 0.25s ease',
                              transform: isDragging ? 'scale(1.18)' : 'scale(1)',
                            }}
                            className={`absolute top-[2px] w-6 h-6 rounded-full bg-white border border-slate-100 z-20 pointer-events-none transition-transform ${
                              isDragging
                                ? 'shadow-[0_4px_16px_rgba(0,0,0,0.35)] ring-2 ring-blue-500/25'
                                : currentRatio >= 0.88
                                ? 'shadow-[0_2px_12px_rgba(147,51,234,0.4)]'
                                : 'shadow-[0_2px_8px_rgba(0,0,0,0.2)]'
                            }`}
                          />
                        </div>
                        ) : (
                          <div className="mt-3 rounded-xl bg-slate-50 border border-slate-100 px-3 py-2 text-center text-[11px] text-slate-500">
                            当前模型为标准模式
                          </div>
                        )}
                      </motion.div>
                    ) : (
                      /* ====== View 2: Model Selection View (Image 6: media_1794682617637_c0615117.png) ====== */
                      <motion.div
                        key="models"
                        custom={navDirection}
                        variants={{
                          enter: (dir: string) => ({
                            x: dir === 'forward' ? 12 : -12,
                            opacity: 0,
                          }),
                          center: {
                            x: 0,
                            opacity: 1,
                          },
                          exit: (dir: string) => ({
                            x: dir === 'backward' ? 12 : -12,
                            opacity: 0,
                          }),
                        }}
                        initial="enter"
                        animate="center"
                        exit="exit"
                        transition={{ duration: 0.12, ease: [0.16, 1, 0.3, 1] }}
                        className="w-full"
                      >
                        {/* Header with Back button */}
                        <div className="flex items-center justify-between pb-2 mb-2 border-b border-slate-100">
                          <button
                            onClick={() => {
                              setNavDirection('backward');
                              setPopoverView('reasoning');
                            }}
                            className="flex items-center gap-1 text-xs text-slate-600 hover:text-slate-900 transition-colors cursor-pointer -ml-1 px-1.5 py-0.5 rounded-lg hover:bg-slate-100"
                            title="返回"
                          >
                            <span className="material-symbols-outlined text-[15px]">arrow_back</span>
                            <span className="font-semibold text-slate-800">模型</span>
                          </button>
                        </div>

                        {/* Model List */}
                        <div className="space-y-1 max-h-56 overflow-y-auto no-scrollbar">
                          {models.filter((m) => m.enabled).length === 0 ? (
                            <div className="py-6 px-3 flex flex-col items-center justify-center text-center">
                              <div className="w-9 h-9 rounded-xl bg-slate-100 flex items-center justify-center mb-1.5 text-slate-400">
                                <span className="material-symbols-outlined text-[20px]">psychology</span>
                              </div>
                              <p className="text-xs font-medium text-slate-600">暂无可用模型</p>
                            </div>
                          ) : (
                            models.filter((m) => m.enabled).map((m) => {
                            const isSelected = activeModel?.id === m.id;
                            const isReady = m.isConfigured;

                            return (
                              <div
                                key={m.id}
                                onClick={() => {
                                  if (isReady) {
                                    setDefaultModel(m.id);
                                    setNavDirection('backward');
                                    setPopoverView('reasoning');
                                  } else {
                                    setSettingsActiveTab('tab-models');
                                    setSettingsOpen(true);
                                    setShowModelPopover(false);
                                  }
                                }}
                                className={`flex items-center justify-between px-2.5 py-2 rounded-xl text-xs cursor-pointer transition-colors duration-150 active:scale-[0.98] ${
                                  isSelected
                                    ? 'bg-slate-100 text-slate-900 font-semibold shadow-2xs'
                                    : 'hover:bg-slate-50 text-slate-700'
                                }`}
                              >
                                <div className="flex flex-col min-w-0 text-left">
                                  <div className="flex items-center gap-1.5">
                                    <span className="truncate">{m.name}</span>
                                    {!isReady && (
                                      <span className="text-[9px] px-1.5 py-0.2 rounded bg-amber-50 text-amber-600 font-medium border border-amber-200">
                                        待配置 Key
                                      </span>
                                    )}
                                  </div>
                                  <span className="text-[10px] text-slate-400 capitalize">
                                    {m.provider} · {m.contextWindow}
                                  </span>
                                </div>
                                {isSelected ? (
                                  <span className="material-symbols-outlined text-[16px] text-blue-600 animate-in fade-in zoom-in-75 duration-200">
                                    check
                                  </span>
                                ) : !isReady ? (
                                  <span className="material-symbols-outlined text-[14px] text-slate-400 hover:text-blue-600">
                                    settings
                                  </span>
                                ) : null}
                              </div>
                            );
                          })
                        )}
                        </div>

                        {/* Direct Setup Button */}
                        <button
                          onClick={() => {
                            setSettingsActiveTab('tab-models');
                            setSettingsOpen(true);
                            setShowModelPopover(false);
                          }}
                          className="w-full mt-2.5 py-2 px-3 rounded-xl bg-blue-50 hover:bg-blue-100 text-blue-600 text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer ios-spring-press-subtle"
                        >
                          <span className="material-symbols-outlined text-[15px]">add</span>
                          <span>添加新模型</span>
                        </button>
                      </motion.div>
                    )}
                    </AnimatePresence>
                  </div>
                )}
              </div>

              {/* One action button: draft while running -> queue; otherwise -> stop/send */}
              <AnimatePresence mode="wait" initial={false}>
                {isStreaming && !canSubmitDraft ? (
                  <motion.button
                    key="stop-btn"
                    initial={{ scale: 0.7, opacity: 0, rotate: -45 }}
                    animate={{ scale: 1, opacity: 1, rotate: 0 }}
                    exit={{ scale: 0.7, opacity: 0, rotate: 45 }}
                    transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                    onClick={() => {
                      skipAutoSendRef.current = true;
                      stopStreaming();
                    }}
                    className="w-7 h-7 rounded-full bg-slate-900 hover:bg-slate-800 text-white flex items-center justify-center shadow-xs cursor-pointer ios-spring-press"
                    title="停止"
                  >
                    <span className="material-symbols-outlined text-[15px]">stop</span>
                  </motion.button>
                ) : (
                  <motion.button
                    key="send-btn"
                    initial={{ scale: 0.7, opacity: 0, rotate: 45 }}
                    animate={{ scale: 1, opacity: 1, rotate: 0 }}
                    exit={{ scale: 0.7, opacity: 0, rotate: -45 }}
                    transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                    onClick={() => handleSubmit()}
                    disabled={!canSubmitDraft}
                    className={`w-7 h-7 rounded-full flex items-center justify-center transition-colors duration-200 ${
                      canSubmitDraft
                        ? 'bg-blue-600 hover:bg-blue-500 text-white shadow-xs cursor-pointer ios-spring-press'
                        : 'bg-slate-200 text-slate-400 cursor-not-allowed shadow-none'
                    }`}
                    title={isStreaming ? '发送到队列' : '发送'}
                  >
                    <span className="material-symbols-outlined text-[16px]">arrow_upward</span>
                  </motion.button>
                )}
              </AnimatePresence>
            </div>
          </div>
            </div>
          </div>
        </div>
      </div>
      {/* Lightbox / Image Zoom Modal (点击图片放大看) */}
      {zoomedImage && typeof document !== 'undefined' && createPortal(
        <div
          onClick={() => setZoomedImage(null)}
          className="fixed inset-0 z-[99999] bg-black/80 backdrop-blur-md flex items-center justify-center p-6 select-none animate-in fade-in duration-200 pointer-events-auto"
        >
          {/* Top Bar with filename and close button */}
          <div className="absolute top-5 left-5 right-5 flex items-center justify-between pointer-events-none">
            <div className="px-3.5 py-1.5 rounded-xl bg-black/50 text-white/95 text-xs backdrop-blur-md border border-white/10 flex items-center gap-2 max-w-md truncate shadow-lg pointer-events-auto">
              <span className="material-symbols-outlined text-[16px] text-blue-400 shrink-0">image</span>
              <span className="truncate">{zoomedImage.name}</span>
            </div>
            <button
              onClick={() => setZoomedImage(null)}
              className="w-9 h-9 rounded-full bg-black/50 hover:bg-black/75 text-white/90 hover:text-white flex items-center justify-center transition-colors cursor-pointer backdrop-blur-md border border-white/10 shadow-lg pointer-events-auto"
              title="关闭预览 (Esc)"
            >
              <span className="material-symbols-outlined text-[18px]">close</span>
            </button>
          </div>

          {/* Centered Enlarged Image with iOS modal spring physics */}
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative max-w-5xl max-h-[85vh] flex items-center justify-center ios-modal-spring"
          >
            <img
              src={zoomedImage.url}
              alt={zoomedImage.name}
              className="max-w-full max-h-[85vh] object-contain rounded-2xl shadow-2xl border border-white/10"
            />
          </div>
        </div>,
        document.body
      )}
    </div>
  );
};

export default FloatingInput;
