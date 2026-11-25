import { coreFetch, sendSocketAuth, forgetCoreSecret, registerCoreTarget } from './coreAuth';
import { ensureDesktopCore, isDesktopCoreUrl, type CoreStartup } from './desktopCore';
import { useChatStore } from '../store/useChatStore';
import { useSettingsStore } from '../store/useSettingsStore';
import { useUIStore } from '../store/useUIStore';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import { useProfileStore } from '../store/useProfileStore';
import { DEFAULT_PROFILE_ID, withProfileParam } from './profiles';
import {
  AttachmentFile,
  EngineEvent,
  type MessageActivity,
  type TurnStepItem,
  type TurnStepStatus,
} from '../types';
import {
  MAX_MESSAGE_ACTIVITY_ENTRIES,
  addApprovalMarker,
  addTextRange,
  addToolMarker,
  removeTextRanges,
  type TextActivityKind,
} from './messageActivity';
import { playWaterDropSound } from './sound';
import { WINDOW_ID } from './windowId';
import { formatProviderFailure } from './providerFailure';
import {
  applyTurnFileReport,
  bindTurnFileReport,
  normalizeTurnFileReport,
} from './turnDeliverables';

/** Must match server/cortex-core.mjs /health.protocol. */
const CORE_PROTOCOL = 2;
const CORE_AUTH_PROTOCOL = 1;

function coreHealthMismatch(health: any): string | null {
  if (health?.protocol !== CORE_PROTOCOL) {
    return `检测到不匹配的 Cortex Core（协议 ${health?.protocol ?? '缺失'}）。请升级或启动与当前应用匹配的 Core。`;
  }
  if (health?.authProtocol !== CORE_AUTH_PROTOCOL) {
    return `检测到不匹配的 Cortex Core 认证协议（${health?.authProtocol ?? '缺失'}，需要 ${CORE_AUTH_PROTOCOL}）。请升级或启动与当前应用匹配的 Core。`;
  }
  return null;
}

const RUNS_API = 'http://127.0.0.1:8765/api/runs';

/**
 * Every run/goal HTTP request is scoped by query. `profile` is written last so
 * it cannot be overridden by a caller-supplied parameter.
 */
function runApiUrl(path: string, profileId: string): string {
  return withProfileParam(`${RUNS_API}${path}`, profileId);
}

/** Same-millisecond prompts (e.g. Stop then a replacement) must not share row ids. */
let messageIdCounter = 0;
function nextMessageId(prefix: 'user' | 'asst'): string {
  messageIdCounter += 1;
  return `${prefix}-${Date.now()}-${messageIdCounter.toString(36)}`;
}

function getActiveWorkspacePath(): string | undefined {
  try {
    const chat = useChatStore.getState();
    const session = chat.sessions.find((item) => item.id === chat.activeSessionId);
    const workspace = useWorkspaceStore.getState();
    return workspace.projects.find((project) => project.id === session?.projectId)?.folderPath;
  } catch {
    return undefined;
  }
}

/**
 * Optional provenance/contract fields for a run created from an existing chat
 * message. Each field is only sent when the caller provides it, so ordinary
 * composer callers keep the exact previous POST body.
 */
export interface StartRunOptions {
  sourceMessageId?: string;
  expectedOutcome?: string;
  /** Acceptance criteria; the message entry supplies one manual criterion. */
  successCriteria?: Array<{
    description: string;
    type?: string;
    [key: string]: unknown;
  }>;
}

function getActiveProjectId(): string | undefined {
  try {
    const chat = useChatStore.getState();
    return chat.sessions.find((item) => item.id === chat.activeSessionId)?.projectId;
  } catch {
    return undefined;
  }
}

/**
 * Codex-style session split:
 * - code: the session's project points at a folder -> sibling sessions in the
 *   same project can read each other's tasks.
 * - work: standalone sessions outside any folder -> fully isolated.
 */
function getSessionKindAndSiblings(): {
  projectKind: 'code' | 'work';
  siblings: Array<{ id: string; title: string }>;
} {
  try {
    const chat = useChatStore.getState();
    const session = chat.sessions.find((s) => s.id === chat.activeSessionId);
    if (!session) return { projectKind: 'work', siblings: [] };
    const workspace = useWorkspaceStore.getState();
    const project = workspace.projects.find((p) => p.id === session.projectId);
    const kind: 'code' | 'work' =
      project?.folderKind ?? (project?.folderPath ? 'code' : 'work');
    const siblings =
      kind === 'code'
        ? chat.sessions
            .filter(
              (s) =>
                s.projectId === session.projectId &&
                s.id !== session.id &&
                !s.isArchived
            )
            .slice(0, 30)
            .map((s) => ({ id: s.id, title: s.title || '未命名' }))
        : [];
    return { projectKind: kind, siblings };
  } catch {
    return { projectKind: 'work', siblings: [] };
  }
}

/**
 * One contiguous piece of output inside the current 50ms flush window. Deltas
 * of the same stream coalesce; switching text<->thinking starts a new piece so
 * the flush can record their real arrival order.
 */
interface PendingActivitySegment {
  kind: TextActivityKind;
  text: string;
}

interface LiveRun {
  runId: string;
  sessionId: string;
  assistantMsgId: string;
  abortController: AbortController;
  resolve: () => void;
  cancelled: boolean;
  startedAt: number;
  modelName?: string;
  pendingSegments: PendingActivitySegment[];
  flushTimer: ReturnType<typeof setTimeout> | null;
  hasFlushed?: boolean;
  /**
   * Set when the optional order sidecar exceeded its cap and was dropped. The
   * aggregate content/thinking/toolCalls fields continue to receive output, so
   * the message renders through the legacy fallback instead of losing text.
   */
  activityDisabled: boolean;
}

interface SessionConnection {
  ws: WebSocket;
  key: string;
  sessionId: string;
  /**
   * The one active turn on this socket. Core keeps a single currentRunId per
   * main-chat socket, so a second prompt frame would overwrite this run and
   * strand its promise; sendPrompt enforces single-flight per session.
   */
  run: LiveRun | null;
  /** Set once a newer connection supersedes this one; all callbacks become inert. */
  superseded: boolean;
  /** Shared by concurrent callers on the same connection key. */
  connectPromise: Promise<SessionConnection> | null;
  /** Settles the shared connect promise when the socket is retired. */
  rejectConnect: ((error: Error) => void) | null;
}

class EngineRpcRejection extends Error {}

export class CortexEngineClient {
  // 每个会话一条独立 WebSocket（core 侧对应独立 engine 进程），互不排队、互不 kill。
  private connections = new Map<string, SessionConnection>();
  private approvalSockets = new Map<string, { conn: SessionConnection; engineId: string }>();
  private rpcPending = new Map<
    string,
    { conn: SessionConnection; resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();

  constructor() {
    if (typeof window !== 'undefined') {
      window.addEventListener('cortex-session-dispose', (event: Event) => {
        const sessionId = (event as CustomEvent<{ sessionId?: string }>).detail
          ?.sessionId;
        if (sessionId) this.disposeSession(sessionId);
      });
      // The profile store dispatches these events instead of importing this
      // module, so switching profiles never reuses an engine/session bound to
      // the previous profile.
      window.addEventListener('cortex-profile-changed', () => {
        this.resetForProfileSwitch();
        // Warmups are only safe for default until core resolves `profile` in
        // its warmup handler; a named warmup would spawn a default engine.
        const profileId =
          useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID;
        if (profileId === DEFAULT_PROFILE_ID) void this.prewarm();
      });
      window.addEventListener('cortex-profile-runtime-release', () => {
        this.resetForProfileSwitch();
      });
    }
  }

  /**
   * Drop every socket/engine bound to the previous profile. Core also tears
   * down the engine when a prompt carries a different profile, but closing
   * here releases the single-writer lock immediately and prevents stats/RPCs
   * from touching the old session.
   */
  resetForProfileSwitch() {
    for (const sessionId of Array.from(this.connections.keys())) {
      this.disposeSession(sessionId);
    }
    for (const [rpcId, pending] of Array.from(this.rpcPending.entries())) {
      clearTimeout(pending.timer);
      this.rpcPending.delete(rpcId);
      pending.reject(new Error('Profile 已切换，请求已取消'));
    }
    this.approvalSockets.clear();
    // Drop approvals raised by the old profile's engine; their sockets are gone.
    for (const approval of [...useUIStore.getState().pendingApprovals]) {
      if (!approval.respond) useUIStore.getState().resolveApproval(approval.id);
    }
    useSettingsStore.getState().setCoreBridgeConnected(false);
  }

  /**
   * A deleted/archived session must not keep consuming tokens or leave an
   * orphaned engine socket behind.
   */
  disposeSession(sessionId: string) {
    const conn = this.connections.get(sessionId);
    if (conn) this.retireConnection(conn);
    useChatStore.getState().setSessionStreaming(sessionId, false);
    useChatStore.getState().setSessionAbortController(sessionId, null);
  }

  /**
   * Permanently detach a socket. In-flight connect callers are rejected,
   * approvals are resolved, active runs are settled, and every later callback
   * from the socket is ignored because it is no longer the session's current
   * connection and is marked superseded.
   */
  private retireConnection(conn: SessionConnection) {
    if (!conn.superseded) {
      conn.superseded = true;
      conn.rejectConnect?.(new Error('连接已被新的请求替换'));
      const run = conn.run;
      if (run && !run.cancelled && conn.ws.readyState === WebSocket.OPEN) {
        try {
          conn.ws.send(JSON.stringify({ type: 'abort' }));
        } catch {}
      }
      if (run) {
        run.cancelled = true;
        this.finishRun(run, conn);
      }
    }
    this.clearConnectionApprovals(conn);
    if (this.connections.get(conn.sessionId) === conn) {
      this.connections.delete(conn.sessionId);
    }
    try { conn.ws.close(); } catch {}
    const anyOpen = Array.from(this.connections.values()).some(
      (candidate) => candidate.ws.readyState === WebSocket.OPEN
    );
    useSettingsStore.getState().setCoreBridgeConnected(anyOpen);
  }

  private activeRun(conn: SessionConnection): LiveRun | null {
    return conn.run && !conn.run.cancelled ? conn.run : null;
  }

  private activeSessionId(): string {
    return useChatStore.getState().activeSessionId || 'default';
  }

  private connection(sessionId = this.activeSessionId()): SessionConnection | null {
    return this.connections.get(sessionId) || null;
  }

  /** 兼容旧调用：返回当前活动会话的 socket。 */
  private get socket(): WebSocket | null {
    return this.connection()?.ws || null;
  }

  /**
   * Test WebSocket or HTTP health of backend server
   */
  async testConnection(url: string, confirmLegacyRestart = false): Promise<{
    success: boolean; latencyMs?: number; error?: string; coreState?: CoreStartup['state'];
  }> {
    if (isDesktopCoreUrl(url)) {
      const startup = await ensureDesktopCore({ refresh: true, confirmLegacyRestart });
      if (startup.state !== 'ready') return { success: false, error: startup.message, coreState: startup.state };
    }
    const startTime = performance.now();
    try {
      registerCoreTarget(url);
      if (url.startsWith('ws://') || url.startsWith('wss://')) {
        // A stale core from an old App may still own 8765. CORS/WS would
        // connect fine but /api/runs and other new endpoints are missing.
        let health: any = null;
        try {
          const healthUrl = new URL(url);
          healthUrl.protocol = healthUrl.protocol === 'wss:' ? 'https:' : 'http:';
          healthUrl.pathname = '/health';
          healthUrl.search = '';
          const healthRes = await coreFetch(healthUrl.toString(), {
            cache: 'no-store',
            signal: AbortSignal.timeout(3000),
          });
          if (healthRes.ok) health = (await healthRes.json().catch(() => ({}))) || {};
        } catch {
          // Core may still be starting; the WS attempt below handles it.
        }
        const mismatch = health !== null ? coreHealthMismatch(health) : null;
        if (mismatch) return { success: false, error: mismatch };
        return await new Promise((resolve) => {
          const testWs = new WebSocket(url);
          let authenticated = false;
          const timeout = setTimeout(() => { testWs.close(); resolve({ success: false, error: '连接超时 (5s)' }); }, 5000);
          testWs.onopen = () => { void sendSocketAuth(testWs, url).catch(() => { clearTimeout(timeout); testWs.close(); resolve({ success: false, error: '宿主身份不可用' }); }); };
          testWs.onmessage = (event) => {
            try {
              if (JSON.parse(event.data).type !== 'auth_ok') return;
              authenticated = true; clearTimeout(timeout); testWs.close(); resolve({ success: true, latencyMs: Math.round(performance.now() - startTime) });
            } catch {}
          };
          testWs.onerror = () => { clearTimeout(timeout); resolve({ success: false, error: '无法建立 WebSocket 连接' }); };
          testWs.onclose = () => { if (!authenticated) forgetCoreSecret(url); clearTimeout(timeout); resolve({ success: false, error: '认证失败或连接已关闭' }); };
        });
      } else {
        // HTTP / SSE check
        const resp = await coreFetch(url.replace('/events', '/health'), { method: 'GET', signal: AbortSignal.timeout(4000) });
        const latency = Math.round(performance.now() - startTime);
        if (!resp.ok) return { success: false, latencyMs: latency };
        const health = await resp.json().catch(() => ({}));
        const mismatch = coreHealthMismatch(health);
        if (mismatch) return { success: false, error: mismatch };
        return { success: true, latencyMs: latency };
      }
    } catch (err: any) {
      return { success: false, error: err.message || '网络连接失败' };
    }
  }

  /**
   * Send a prompt to backend core, either through Live WebSocket or Mock Simulator
   */
  async sendPrompt(
    userPrompt: string,
    attachments: AttachmentFile[] = [],
    reasoningLevel: number = 1,
    options: {
      reuseUserMessage?: boolean;
      thinkingLevel?: string;
      mentions?: Array<{ id: string; title: string }>;
    } = {}
  ) {
    const { serverUrl } = useSettingsStore.getState().coreBridge;
    const { addMessage, setSessionStreaming, setSessionAbortController } = useChatStore.getState();
    // Snapshot the profile before any await: a switch while this prompt is in
    // flight must not label the old conversation with the new profile.
    const profileId =
      useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID;
    let sessionId = useChatStore.getState().activeSessionId;
    if (!sessionId) {
      // Archive/delete can leave no active session; never send into a
      // synthetic 'default' session that addMessage cannot write to.
      sessionId = useChatStore.getState().createNewChat();
    }

    // Single-flight per session. Core keeps only one currentRunId per main-chat
    // socket, so a reentrant prompt frame would overwrite the active run and
    // strand its promise. Check before allocating a controller or appending
    // optimistic rows: a duplicate must be a no-op, not a second owner.
    const sessionState = useChatStore.getState();
    if (
      sessionState.streamingSessions[sessionId] ||
      sessionState.abortControllers[sessionId]
    ) {
      return;
    }

    const ac = new AbortController();
    setSessionAbortController(sessionId, ac);
    setSessionStreaming(sessionId, true);

    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('cortex-chat-scroll-to-bottom'));
    }

    // 1. Add User Message (skipped when regenerating an existing turn)
    if (!options.reuseUserMessage) {
      const userMsgId = nextMessageId('user');
      addMessage({
        id: userMsgId,
        role: 'user',
        content: userPrompt,
        // Persist metadata only; base64/text payloads would bloat localStorage.
        attachments: attachments.map(({ content, previewUrl, ...meta }) => meta),
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      });

      // Auto-update session title if it's default '新对话'
      const activeSession = useChatStore.getState().getActiveSession();
      if (activeSession && activeSession.title === '新对话') {
        const summaryTitle = userPrompt.slice(0, 16) || '新任务';
        useChatStore.getState().renameSession(activeSession.id, summaryTitle);
      }
    }

    // 2. Start Pipeline Tracking

    // A configured model is required. The input box shows a model picker, but
    // other entry points (e.g. StartPage quick-run) also land here.
    {
      const { models } = useSettingsStore.getState();
      const hasModel = models.some((m) => m.isConfigured && m.enabled);
      if (!hasModel) {
        addMessage({
          id: nextMessageId('asst'),
          role: 'assistant',
          content:
            '⚠️ **尚未选择可用模型**\n\n请打开「系统设置 → 模型管理」配置模型与 API Key。',
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        });
        setSessionStreaming(sessionId, false);
        setSessionAbortController(sessionId, null);
        return;
      }
    }

    // 3. Create Assistant Message placeholder
    const assistantMsgId = nextMessageId('asst');
    addMessage({
      id: assistantMsgId,
      role: 'assistant',
      content: '',
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      thinking: {
        content: '',
        isExpanded: true,
        isFinished: false,
      },
      toolCalls: [],
    });

    // A child window (opened "in a new window" from another conversation)
    // permanently carries its opener in the mention allow-list so the agent
    // can read the parent and continue the task.
    const autoMentions: Array<{ id: string; title: string }> = [];
    try {
      const chat = useChatStore.getState();
      const session = chat.sessions.find((s) => s.id === chat.activeSessionId);
      const parentId = session?.parentSessionId;
      if (parentId) {
        const parent = chat.sessions.find((s) => s.id === parentId);
        if (parent) {
          autoMentions.push({ id: parentId, title: parent.title || '原对话' });
        }
      }
    } catch {}

    await this.runLiveExecution(
      serverUrl,
      sessionId,
      profileId,
      userPrompt,
      attachments,
      assistantMsgId,
      ac,
      reasoningLevel,
      options.thinkingLevel,
      [...(options.mentions || []), ...autoMentions]
    );
  }

  private appendPendingSegment(
    run: LiveRun,
    kind: TextActivityKind,
    text: string
  ) {
    if (!text) return;
    const segments = run.pendingSegments;
    const last = segments[segments.length - 1];
    if (last && last.kind === kind) {
      last.text += text;
    } else {
      segments.push({ kind, text });
    }
  }

  /** Drop the optional order sidecar once it would exceed its hard cap. */
  private boundActivity(
    run: LiveRun,
    activity: MessageActivity[] | undefined
  ): MessageActivity[] | undefined {
    if (run.activityDisabled) return undefined;
    if (!activity || activity.length === 0) return undefined;
    if (activity.length > MAX_MESSAGE_ACTIVITY_ENTRIES) {
      run.activityDisabled = true;
      return undefined;
    }
    return activity;
  }

  /**
   * Append the current window in arrival order. `dropText` is used by
   * `text_replace`: text deltas from the rejected draft must never reach the
   * aggregate or the timeline, while pending thinking stays valid.
   */
  private flushRun(run: LiveRun, options: { dropText?: boolean } = {}) {
    if (run.flushTimer) {
      clearTimeout(run.flushTimer);
      run.flushTimer = null;
    }
    let segments = run.pendingSegments;
    run.pendingSegments = [];
    if (options.dropText) {
      segments = segments.filter((segment) => segment.kind !== 'text');
    }
    segments = segments.filter((segment) => segment.text);
    if (segments.length === 0) return;
    useChatStore
      .getState()
      .updateMessageInSession(run.sessionId, run.assistantMsgId, (message) => {
        let content = message.content || '';
        let thinkingContent = message.thinking?.content || '';
        let thinkingChanged = false;
        let lastKind: TextActivityKind | null = null;
        let activity = message.activity;
        for (const segment of segments) {
          lastKind = segment.kind;
          if (segment.kind === 'text') {
            const start = content.length;
            content += segment.text;
            if (!run.activityDisabled) {
              activity = addTextRange(activity, 'text', start, content.length);
            }
          } else {
            const start = thinkingContent.length;
            thinkingContent += segment.text;
            thinkingChanged = true;
            if (!run.activityDisabled) {
              activity = addTextRange(
                activity,
                'thinking',
                start,
                thinkingContent.length
              );
            }
          }
        }
        const nextThinking = thinkingChanged
          ? {
              ...(message.thinking || {
                content: '',
                isFinished: false,
                isExpanded: false,
              }),
              content: thinkingContent,
              isFinished: lastKind === 'text',
            }
          : lastKind === 'text' && message.thinking && !message.thinking.isFinished
            ? {
                ...message.thinking,
                isFinished: true,
              }
            : message.thinking;
        return {
          ...message,
          content,
          thinking: nextThinking,
          activity: this.boundActivity(run, activity),
        };
      });
  }

  private scheduleFlush(run: LiveRun) {
    if (run.flushTimer) return;
    // Flush the first delta immediately (0ms) and pace subsequent frames at
    // ~24ms (~42fps) for smooth, responsive live text streaming.
    const delay = run.hasFlushed ? 24 : 0;
    run.flushTimer = setTimeout(() => {
      run.flushTimer = null;
      run.hasFlushed = true;
      this.flushRun(run);
    }, delay);
  }

  private finishRun(
    run: LiveRun,
    conn: SessionConnection,
    serverDurationMs?: number
  ) {
    this.flushRun(run);
    if (conn.run === run) conn.run = null;
    const elapsedMs =
      typeof serverDurationMs === 'number' &&
      Number.isFinite(serverDurationMs) &&
      serverDurationMs > 0
        ? serverDurationMs
        : Math.max(0, Date.now() - run.startedAt);
    // Abort/disconnect/error can leave the thinking spinner, step checklist,
    // and tool cards stuck in "running" forever; settle them here.
    useChatStore
      .getState()
      .updateMessageInSession(run.sessionId, run.assistantMsgId, (message) => ({
        ...message,
        durationMs: elapsedMs > 0 ? elapsedMs : message.durationMs,
        thinking: message.thinking
          ? { ...message.thinking, isFinished: true }
          : message.thinking,
        steps: message.steps?.length
          ? message.steps.map((step) =>
              step.status === 'in_progress'
                ? { ...step, status: run.cancelled ? 'failed' : 'done' }
                : step
            )
          : message.steps,
        toolCalls: (message.toolCalls || []).map((tool) =>
          tool.status === 'running'
            ? {
                ...tool,
                status: 'failed',
                output: `${tool.output || ''}${tool.output ? '\n' : ''}[已中止]`,
              }
            : tool
        ),
      }));
    // A stopped/retired run can settle after a replacement already owns the
    // session. Only the controller owner may clear streaming state or signal
    // completion; otherwise late cleanup would strand the replacement.
    const chat = useChatStore.getState();
    if (chat.abortControllers[run.sessionId] === run.abortController) {
      chat.setSessionStreaming(run.sessionId, false);
      chat.setSessionAbortController(run.sessionId, null);
      if (useSettingsStore.getState().soundFeedback) {
        playWaterDropSound();
      }
    }
    run.resolve();
  }

  private reportRunFailure(run: LiveRun, failure: string) {
    this.flushRun(run);
    const chat = useChatStore.getState();
    chat.updateMessageInSession(run.sessionId, run.assistantMsgId, (message) => {
      const previous = message.content || '';
      const content = [previous, `> ⚠️ **核心引擎提示** · ${failure}`]
        .filter(Boolean)
        .join('\n\n');
      // Only extend an existing sidecar. A legacy message (or one whose
      // metadata was dropped) must keep rendering its whole aggregate through
      // the fallback instead of exposing only the appended error.
      const activity = run.activityDisabled
        ? undefined
        : message.activity && content !== previous
          ? this.boundActivity(
              run,
              addTextRange(message.activity, 'text', previous.length, content.length)
            )
          : message.activity;
      return { ...message, content, activity };
    });
  }

  /** 每个会话复用自己的 WebSocket；切换会话不再关闭其它会话的连接。 */
  private async ensureSocket(
    serverUrl: string,
    sessionId: string,
    workspacePath?: string,
    profileId: string = DEFAULT_PROFILE_ID
  ): Promise<SessionConnection> {
    registerCoreTarget(serverUrl);
    if (isDesktopCoreUrl(serverUrl)) {
      const startup = await ensureDesktopCore();
      if (startup.state !== 'ready') throw new Error(startup.message);
    }
    // The profile is part of the key: a socket opened for profile A must never
    // be reused to prompt profile B, even if the switch event was missed.
    const key = `${serverUrl}::${sessionId}::${workspacePath || ''}::${profileId}`;
    const existing = this.connections.get(sessionId);
    if (existing && !existing.superseded) {
      if (existing.key === key) {
        if (existing.connectPromise) return existing.connectPromise;
        if (existing.ws.readyState === WebSocket.OPEN) return existing;
        // Prewarm and overlapping same-key prompts must join the in-flight
        // connection. Replacing it strands the first caller's callbacks.
        if (
          existing.ws.readyState === WebSocket.CONNECTING &&
          existing.connectPromise
        ) {
          return existing.connectPromise;
        }
      }
    }
    if (existing) this.retireConnection(existing);

    const ws = new WebSocket(serverUrl);
    const conn: SessionConnection = {
      ws,
      key,
      sessionId,
      run: null,
      superseded: false,
      connectPromise: null,
      rejectConnect: null,
    };
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const connectPromise = new Promise<SessionConnection>((resolve, reject) => {
      conn.rejectConnect = (error: Error) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        reject(error);
      };
      timer = setTimeout(() => {
        conn.superseded = true;
        if (this.connections.get(sessionId) === conn) {
          this.connections.delete(sessionId);
        }
        try {
          ws.close();
        } catch {}
        conn.rejectConnect?.(new Error('连接超时 (8s)'));
        const anyOpen = Array.from(this.connections.values()).some(
          (candidate) => candidate.ws.readyState === WebSocket.OPEN
        );
        useSettingsStore.getState().setCoreBridgeConnected(anyOpen);
      }, 8000);

      ws.onopen = () => {
        void sendSocketAuth(ws, serverUrl).catch(() => {
          conn.rejectConnect?.(new Error('宿主身份不可用'));
          ws.close();
        });
      };

      ws.onmessage = (event) => {
        if (conn.superseded || this.connections.get(sessionId) !== conn) return;
        if (!settled) {
          try {
            if (JSON.parse(event.data).type !== 'auth_ok') return;
          } catch { return; }
          conn.rejectConnect = null;
          settled = true;
          conn.connectPromise = null;
          if (timer) { clearTimeout(timer); timer = null; }
          useSettingsStore.getState().setCoreBridgeConnected(true);
          resolve(conn);
          return;
        }
        this.handleSocketMessage(event, conn);
      };

      ws.onerror = () => {
        const current =
          !conn.superseded && this.connections.get(sessionId) === conn;
        if (settled) {
          if (current) {
            useSettingsStore.getState().setCoreBridgeConnected(false);
          }
          return;
        }
        if (current) {
          useSettingsStore.getState().setCoreBridgeConnected(false);
          conn.superseded = true;
          this.connections.delete(sessionId);
        }
        conn.rejectConnect?.(new Error('无法建立 WebSocket 连接'));
      };

      ws.onclose = () => {
        if (!settled) forgetCoreSecret(serverUrl);
        const wasCurrent =
          !conn.superseded && this.connections.get(sessionId) === conn;
        if (wasCurrent) this.connections.delete(sessionId);
        this.clearConnectionApprovals(conn);
        for (const [id, pending] of this.rpcPending) {
          if (pending.conn !== conn) continue;
          clearTimeout(pending.timer);
          this.rpcPending.delete(id);
          pending.reject(new Error('核心引擎连接已断开'));
        }
        if (wasCurrent) {
          const anyOpen = Array.from(this.connections.values()).some(
            (c) => c.ws.readyState === WebSocket.OPEN
          );
          useSettingsStore.getState().setCoreBridgeConnected(anyOpen);
          const run = conn.run;
          if (run) {
            if (!run.cancelled) {
              this.reportRunFailure(
                run,
                '与 Cortex Core 的连接已断开。可检查连接后继续。'
              );
            }
            this.finishRun(run, conn);
          }
        }
        conn.rejectConnect?.(new Error('连接被关闭'));
      };
    });
    conn.connectPromise = connectPromise;
    this.connections.set(sessionId, conn);
    return connectPromise;
  }

  /**
   * Place an approval boundary in the owning live run's transcript.
   *
   * `approvalId` is the pending-request id already enqueued in useUIStore
   * (`sessionId:engineApprovalId`), so a forked/new session that copied this
   * anchor can never reinterpret it as its own request. The actual approval
   * dispatch above is unchanged; this only records order metadata.
   */
  private recordApprovalActivity(
    conn: SessionConnection,
    data: Extract<EngineEvent, { type: 'approval_request' }>,
    approvalId: string
  ) {
    const run = conn.run;
    if (!run || run.cancelled) return;
    // A frame naming another run must never be anchored to this run. A frame
    // without the legacy runId belongs to this connection's active run, whose
    // session is already fixed by the connection and the message it owns.
    if (data.runId && data.runId !== run.runId) return;
    // Flush the 50ms window first so output that arrived before the prompt is
    // ordered before the approval boundary.
    this.flushRun(run);
    if (run.activityDisabled) return;
    useChatStore
      .getState()
      .updateMessageInSession(run.sessionId, run.assistantMsgId, (message) => ({
        ...message,
        activity: this.boundActivity(
          run,
          addApprovalMarker(message.activity, approvalId)
        ),
      }));
  }

  private handleSocketMessage(raw: MessageEvent, conn: SessionConnection) {
    let data: EngineEvent;
    try {
      data = JSON.parse(raw.data);
    } catch {
      return;
    }

    if (data.type === 'context_compacted') {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('cortex-context-updated', {
            detail: { sessionId: data.sessionId || conn.sessionId, ...data },
          })
        );
      }
      return;
    }

    if (data.type === 'session_init') {
      // Each conversation has its own engine process. A background engine's
      // workspace name must not relabel the workspace the user is looking at.
      if (
        conn.sessionId === this.activeSessionId() &&
        this.connections.get(conn.sessionId) === conn &&
        data.workspace?.projectName
      ) {
        useWorkspaceStore.getState().setProjectName(data.workspace.projectName);
      }
      return;
    }

    if (data.type === 'approval_request') {
      // 记住是哪个会话的引擎弹的对话框，回复必须回到同一个 socket。
      const id = `${conn.sessionId}:${data.approvalId}`;
      this.approvalSockets.set(id, { conn, engineId: data.approvalId });
      useUIStore.getState().enqueueApproval({
        id,
        sessionId: conn.sessionId,
        windowId: data.windowId,
        method: data.method,
        title: data.title,
        message: data.message,
        options: data.options,
      });
      // Anchor transcript placement only to this connection's live run. The
      // same id is dispatched above exactly as before.
      this.recordApprovalActivity(conn, data, id);
      return;
    }

    if (data.type === 'rpc_response') {
      const pending = data.rpcId ? this.rpcPending.get(data.rpcId) : undefined;
      if (pending?.conn === conn) {
        clearTimeout(pending.timer);
        this.rpcPending.delete(data.rpcId!);
        if (data.success) pending.resolve(data.data);
        else pending.reject(new EngineRpcRejection(data.error || 'RPC 执行失败'));
      }
      return;
    }

    // Routed events belong to the socket's one active turn. A late frame for a
    // finished run must not mutate the replacement run's message.
    const run =
      conn.run &&
      !conn.run.cancelled &&
      (!data.runId || conn.run.runId === data.runId)
        ? conn.run
        : null;
    if (!run) return;

    const updateMessage = (
      id: string,
      updateFn: Parameters<ReturnType<typeof useChatStore.getState>['updateMessage']>[1]
    ) =>
      useChatStore
        .getState()
        .updateMessageInSession(run.sessionId, id, updateFn);
    const { recordTokens } = useSettingsStore.getState();
    const assistantMsgId = run.assistantMsgId;

    switch (data.type) {
      case 'usage_update':
        if (data.usage) {
          recordTokens(
            data.usage.input || 0,
            data.usage.output || 0,
            data.model,
            run.modelName,
            data.usage.cacheRead || 0
          );
        }
        break;

      case 'artifact_update': {
        const artifact = data.artifact;
        if (artifact?.rootDir && artifact.path) {
          updateMessage(assistantMsgId, (message) => ({
            ...message,
            artifacts: [
              ...(message.artifacts || []).filter((item) => item.path !== artifact.path),
              artifact,
            ],
          }));
        }
        break;
      }

      case 'turn_file_report': {
        // Bind to this connection's exact live run/message. A frame routed to
        // another run never reaches this switch, and a late frame after the
        // turn settles is dropped by the run gate above.
        const target = bindTurnFileReport(run, data);
        const report = normalizeTurnFileReport(data);
        if (target && report) {
          useChatStore
            .getState()
            .updateMessageInSession(target.sessionId, target.messageId, (message) =>
              applyTurnFileReport(message, report)
            );
        }
        break;
      }


      case 'thought_delta':
        this.appendPendingSegment(run, 'thinking', data.text);
        this.scheduleFlush(run);
        break;

      case 'thought_finish':
        this.flushRun(run);
        updateMessage(assistantMsgId, (m) => ({
          ...m,
          thinking: {
            ...(m.thinking || { content: '', isExpanded: false }),
            isFinished: true,
            durationMs:
              data.durationMs !== undefined
                ? (m.thinking?.durationMs || 0) + data.durationMs
                : m.thinking?.durationMs,
          },
        }));
        break;

      case 'tool_call_start': {
        // Flush first: the tool marker must follow all output that arrived
        // before this boundary, and precede later text/thinking.
        this.flushRun(run);
        updateMessage(assistantMsgId, (m) => {
          const toolCalls = m.toolCalls || [];
          const exists = toolCalls.some((tool) => tool.id === data.toolId);
          // Starting a tool call means any preceding thinking phase has ended.
          const settledThinking =
            m.thinking && !m.thinking.isFinished
              ? { ...m.thinking, isFinished: true }
              : m.thinking;
          const activity = run.activityDisabled
            ? m.activity
            : this.boundActivity(
                run,
                addToolMarker(m.activity, data.toolId)
              );
          if (exists) {
            // Repeated start frames refresh metadata by id; they never add a
            // duplicate row or a second timeline marker, and never reset a
            // status the finish frame already settled.
            return {
              ...m,
              thinking: settledThinking,
              toolCalls: toolCalls.map((tool) =>
                tool.id === data.toolId
                  ? {
                      ...tool,
                      name: data.toolName || tool.name,
                      command:
                        data.command !== undefined ? data.command : tool.command,
                      args: data.args !== undefined ? data.args : tool.args,
                    }
                  : tool
              ),
              activity,
            };
          }
          return {
            ...m,
            thinking: settledThinking,
            toolCalls: [
              ...toolCalls,
              {
                id: data.toolId,
                name: data.toolName,
                command: data.command,
                args: data.args,
                status: 'running',
              },
            ],
            activity,
          };
        });
        break;
      }

      case 'tool_call_output':
        updateMessage(assistantMsgId, (m) => ({
          ...m,
          toolCalls: (m.toolCalls || []).map((tc) =>
            tc.id === data.toolId
              ? { ...tc, output: data.replace ? data.output : (tc.output || '') + data.output }
              : tc
          ),
        }));
        break;

      case 'tool_call_finish':
        this.flushRun(run);
        updateMessage(assistantMsgId, (m) => ({
          ...m,
          toolCalls: (m.toolCalls || []).map((tc) =>
            tc.id === data.toolId
              ? { ...tc, status: data.status, durationMs: data.durationMs, output: data.output || tc.output }
              : tc
          ),
        }));
        break;

      case 'text_delta':
        this.appendPendingSegment(run, 'text', data.text);
        this.scheduleFlush(run);
        break;

      case 'text_replace': {
        // The gate rejected the streamed draft. Discard pending text deltas and
        // flush any pending thinking first, then rewrite the aggregate.
        this.flushRun(run, { dropText: true });
        updateMessage(assistantMsgId, (m) => {
          const replacement = data.text || '';
          let activity = run.activityDisabled ? undefined : m.activity;
          if (!run.activityDisabled) {
            // Every earlier text range addresses discarded draft offsets; a
            // stale range must not survive as an "obsolete answer" cell.
            activity = removeTextRanges(activity);
            if (replacement) {
              activity = addTextRange(activity, 'text', 0, replacement.length);
            }
            activity = this.boundActivity(run, activity);
          }
          return { ...m, content: replacement, activity };
        });
        break;
      }

      case 'steps_update': {
        const validStatuses = new Set<TurnStepStatus>([
          'pending',
          'in_progress',
          'done',
          'skipped',
          'failed',
        ]);
        const normalized: TurnStepItem[] = Array.isArray(data.steps)
          ? data.steps
              .slice(0, 12)
              .filter(
                (item): item is TurnStepItem =>
                  Boolean(item && typeof item.title === 'string' && item.title.trim())
              )
              .map((item) => ({
                title: item.title.trim().slice(0, 160),
                status: validStatuses.has(item.status) ? item.status : 'pending',
              }))
          : [];
        if (normalized.length > 0) {
          const nextFocus =
            typeof data.focus === 'string' && data.focus.trim()
              ? data.focus.trim().slice(0, 120)
              : undefined;
          updateMessage(assistantMsgId, (m) => ({
            ...m,
            steps: normalized,
            stepFocus: nextFocus ?? m.stepFocus,
          }));
        }
        break;
      }

      case 'done':
        this.flushRun(run);
        // The socket stays open so the next prompt reuses the engine session.
        this.finishRun(run, conn, data.durationMs);
        break;

      case 'error':
        this.reportRunFailure(run, formatProviderFailure(data.message));
        this.finishRun(run, conn);
        break;
    }
  }

  /**
   * Answer an approval dialog raised by the Cortex approval extension.
   */
  async prewarm(model?: any) {
    const { serverUrl } = useSettingsStore.getState().coreBridge;
    // Capture before ensureSocket awaits so a profile switch mid-warmup cannot
    // bind this socket to the wrong profile.
    const profileId =
      useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID;
    const { models, approvalMode: defaultApprovalMode, projectMemoryEnabled, autoThinking } = useSettingsStore.getState();
    const activeModel =
      model ||
      models.find((item) => item.isDefault && item.enabled && item.isConfigured) ||
      models.find((item) => item.isConfigured && item.enabled);
    if (!activeModel) return;
    const sessionId = useChatStore.getState().activeSessionId || 'default';
    const approvalMode = useChatStore.getState().sessions.find((item) => item.id === sessionId)?.approvalMode || defaultApprovalMode;
    const workspacePath = getActiveWorkspacePath();
    const projectId = getActiveProjectId();
    try {
      const conn = await this.ensureSocket(serverUrl, sessionId, workspacePath, profileId);
      // A switch during connection setup invalidates this warmup.
      if (
        (useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID) !==
        profileId
      ) {
        this.retireConnection(conn);
        return;
      }
      if (conn.superseded || this.connections.get(sessionId) !== conn) return;
      conn.ws.send(
        JSON.stringify({
          type: 'warmup',
          windowId: WINDOW_ID,
          sessionId,
          profile: profileId,
          workspacePath,
          projectId,
          projectMemoryEnabled,
          autoThinking,
          approvalMode,
          model: {
            provider: activeModel.provider,
            modelId: activeModel.modelId,
            baseUrl: activeModel.baseUrl,
          },
        })
      );
    } catch {}
  }

  setApprovalMode(mode: string, sessionId: string | null) {
    const conn = sessionId ? this.connections.get(sessionId) : undefined;
    if (conn?.ws.readyState === WebSocket.OPEN) {
      conn.ws.send(JSON.stringify({ type: 'set_approval_mode', mode }));
    }
  }

  private clearConnectionApprovals(conn: SessionConnection) {
    for (const [id, approval] of this.approvalSockets) {
      if (approval.conn !== conn) continue;
      this.approvalSockets.delete(id);
      useUIStore.getState().resolveApproval(id);
    }
  }

  private answerApproval(id: string, answer: { cancelled?: boolean; confirmed?: boolean; value?: string }) {
    const approval = this.approvalSockets.get(id);
    this.approvalSockets.delete(id);
    useUIStore.getState().resolveApproval(id);
    if (approval?.conn.ws.readyState === WebSocket.OPEN) {
      approval.conn.ws.send(JSON.stringify({ type: 'approval_response', id: approval.engineId, ...answer }));
    }
  }

  cancelApproval(id: string) {
    this.answerApproval(id, { cancelled: true });
  }

  respondApproval(id: string, approved: boolean, value?: string) {
    this.answerApproval(id, { confirmed: approved, value });
  }

  private rpc(
    command: string,
    params: Record<string, unknown> = {},
    timeoutMs = 60000,
    conn = this.connection()
  ): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!conn || conn.ws.readyState !== WebSocket.OPEN) {
        reject(new Error('核心引擎未连接'));
        return;
      }
      const rpcId = `rpc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const timer = setTimeout(() => {
        this.rpcPending.delete(rpcId);
        reject(new Error('RPC 超时'));
      }, timeoutMs);
      this.rpcPending.set(rpcId, { conn, resolve, reject, timer });
      try {
        conn.ws.send(JSON.stringify({ type: 'rpc', id: rpcId, command, params }));
      } catch (error) {
        clearTimeout(timer);
        this.rpcPending.delete(rpcId);
        reject(error);
      }
    });
  }

  async steerPrompt(sessionId: string, messageId: string, message: string) {
    const conn = this.connection(sessionId);
    const run = conn ? this.activeRun(conn) : null;
    if (!conn || !run || run.cancelled || conn.ws.readyState !== WebSocket.OPEN) return 'rejected';
    const profileId = useProfileStore.getState().currentProfileId;
    try {
      await this.rpc('steer', { runId: run.runId, message }, 3500, conn);
    } catch (error) {
      // A missing acknowledgement does not mean the engine never got it.
      return error instanceof EngineRpcRejection ? 'rejected' : 'unconfirmed';
    }
    if (useProfileStore.getState().currentProfileId === profileId) {
      useChatStore.getState().appendMessagesToSession(sessionId, [{
        id: messageId,
        role: 'user',
        content: message,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      }], run.assistantMsgId);
    }
    return 'accepted';
  }

  getSessionStats(sessionId?: string) {
    const targetSessionId = sessionId || useChatStore.getState().activeSessionId || 'default';
    // 只通过目标会话自己的连接读 stats，避免切会话时显示上一条上下文。
    const conn = this.connection(targetSessionId);
    if (!conn || conn.ws.readyState !== WebSocket.OPEN) {
      return Promise.resolve(null);
    }
    return this.rpc('get_session_stats', {}, 15000, conn);
  }

  /** Create a real Plan/Goal run executed by cortex-core's run engine. */
  async startRun(
    mode: 'plan' | 'goal',
    prompt: string,
    sessionId?: string,
    options: StartRunOptions = {}
  ) {
    const { models } = useSettingsStore.getState();
    const activeModel =
      models.find((m) => m.isDefault && m.enabled && m.isConfigured) ||
      models.find((m) => m.isConfigured && m.enabled) ||
      models.find((m) => m.isConfigured);
    // Snapshot once: the query and the legacy body field must agree even if
    // the user switches profile while this request is in flight.
    const profileId =
      useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID;
    const response = await coreFetch(runApiUrl('', profileId), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode,
        prompt,
        sessionId: sessionId || useChatStore.getState().activeSessionId || '',
        // Kept for older cores; always identical to the query parameter.
        profile: profileId,
        workspacePath: getActiveWorkspacePath() || '',
        ...(mode === 'goal'
          ? {
              autoStart: true,
              permissionMode: useChatStore.getState().sessions.find((item) => item.id === (sessionId || useChatStore.getState().activeSessionId))?.approvalMode || useSettingsStore.getState().approvalMode,
            }
          : {}),
        model: activeModel
          ? {
              provider: activeModel.provider,
              modelId: activeModel.modelId,
              baseUrl: activeModel.baseUrl || '',
            }
          : undefined,
        // Message-linked creation opts in field by field; composer callers
        // (no options) must not grow new empty fields in the request body.
        ...(options.sourceMessageId !== undefined
          ? { sourceMessageId: options.sourceMessageId }
          : {}),
        ...(options.expectedOutcome !== undefined
          ? { expectedOutcome: options.expectedOutcome }
          : {}),
        ...(options.successCriteria !== undefined
          ? { successCriteria: options.successCriteria }
          : {}),
      }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      // A plan-mode creation refused because another (non-running) goal owns
      // the session still enters read-only planning on the server; surface
      // that so the UI can reflect the transition instead of a dead error.
      if (mode === 'plan' && data.planningEntered) {
        return {
          conflict: true,
          planningEntered: true,
          error: data.error || '该会话已有进行中的目标',
          run: data.run || null,
        };
      }
      throw new Error(data.error || '启动运行失败');
    }
    return data;
  }

  /**
   * Notify the core that the active session entered or left read-only
   * planning. Entering pauses a running/verifying goal in the same
   * session+profile; leaving never auto-resumes it.
   */
  async setSessionPlanning(active: boolean, sessionId?: string) {
    // Snapshot the profile before awaiting so a switch cannot re-scope this
    // planning transition onto another profile.
    const profileId =
      useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID;
    const response = await coreFetch(runApiUrl('/planning-mode', profileId), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        active,
        sessionId: sessionId || useChatStore.getState().activeSessionId || '',
        // Kept for older cores; always identical to the query parameter.
        profile: profileId,
      }),
      signal: AbortSignal.timeout(30000),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || '更新计划模式失败');
    return data;
  }

  compactSession(sessionId?: string) {
    const targetSessionId = sessionId || useChatStore.getState().activeSessionId || 'default';
    return this.rpc('compact', {}, 90000, this.connection(targetSessionId));
  }

  exportSessionHtml(sessionId?: string) {
    const targetSessionId = sessionId || useChatStore.getState().activeSessionId || 'default';
    return this.rpc('export_html', {}, 120000, this.connection(targetSessionId));
  }

  newPiSession(sessionId?: string) {
    const targetSessionId = sessionId || useChatStore.getState().activeSessionId || 'default';
    return this.rpc('new_session', {}, 30000, this.connection(targetSessionId));
  }

  /**
   * 真回滚：把引擎会话 fork 到目标 user 消息之前，让「重新生成」不会再读到
   * 自己上一版回答（否则模型会按旧口径自我一致）。dropLastUser=1 表示回滚
   * 到最后一条 user 消息之前；前端随后重发该 prompt。
   */
  async rewindBeforeLastUser(
    dropLastUser = 1,
    isStillCurrent?: () => boolean
  ): Promise<boolean> {
    // Snapshot the owning connection, session and Profile before any await:
    // the user can switch chats (and another session's socket may then be
    // "active") while get_entries is in flight. Both RPCs must stay on the
    // connection that owns this conversation; a fork must never leak to
    // whichever conversation happens to be selected when the reply arrives.
    const sessionId = this.activeSessionId();
    const conn = this.connection(sessionId);
    const profileId =
      useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID;
    const runAtStart = conn?.run ?? null;
    const result = await this.rpc('get_entries', {}, 30000, conn);
    const entries: Array<{ id: string; type: string; message?: { role?: string } }> =
      result?.entries || [];
    const userPositions: number[] = [];
    entries.forEach((entry, index) => {
      if (entry.type === 'message' && entry.message?.role === 'user') {
        userPositions.push(index);
      }
    });
    if (userPositions.length === 0) return false;
    const target = userPositions[Math.max(0, userPositions.length - Math.max(1, dropLastUser))];
    const forkEntry = entries[target];
    if (!forkEntry?.id) return false;
    // Invalidate the stale read instead of forking: the selection changed
    // (including a Profile switch that missed the reset event), the owning
    // socket was disposed/replaced, or a new run started on it meanwhile.
    if (
      !conn ||
      this.activeSessionId() !== sessionId ||
      (useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID) !==
        profileId ||
      this.connections.get(sessionId) !== conn ||
      conn.run !== runAtStart
    ) {
      return false;
    }
    // 离开再回到同一会话（A -> B -> A）时，上面这些同步检查会全部通过，
    // 但调用方捕获的 UI scope epoch 已经变化。必须把这条门禁放在 fork
    // 之前，否则过期 entry id 已经发给 Core，调用方再取消也来不及。
    if (isStillCurrent && !isStillCurrent()) return false;
    // 引擎 fork 默认 position=before：必须传一条 user message entry，
    // 它会把 leaf 设成这条消息的 parent —— 正好等价于"回滚到这句之前"。
    await this.rpc('fork', { entryId: forkEntry.id }, 30000, conn);
    return true;
  }

  async fetchCommands(): Promise<
    Array<{ name: string; description: string; source: string; path?: string }>
  > {
    const url = useSettingsStore.getState().coreBridge.serverUrl;
    const base = url
      .replace(/^wss:/, 'https:')
      .replace(/^ws:/, 'http:')
      .replace(/\/agent\/?$/, '');
    const res = await coreFetch(`${base}/api/commands`);
    if (!res.ok) throw new Error('无法读取 Cortex 命令列表');
    const data = await res.json();
    return data.commands || [];
  }

  /**
   * Live Mode: same socket across turns, so the engine keeps conversation context.
   */
  private async runLiveExecution(
    serverUrl: string,
    sessionId: string,
    profileId: string,
    prompt: string,
    attachments: AttachmentFile[],
    assistantMsgId: string,
    ac: AbortController,
    reasoningLevel: number = 1,
    thinkingLevel?: string,
    mentions: Array<{ id: string; title: string }> = []
  ) {
    // Snapshot everything session-scoped before the first await. The user can
    // switch conversations while ensureSocket/invoke is in flight; reading the
    // active session afterwards would mix two conversations' workspace/project.
    const initialChat = useChatStore.getState();
    const initialSession = initialChat.sessions.find((s) => s.id === sessionId);
    const initialProject = useWorkspaceStore
      .getState()
      .projects.find((p) => p.id === initialSession?.projectId);
    const sessionTitle = initialSession?.title || '';
    const workspacePath = initialProject?.folderPath;
    const projectId = initialSession?.projectId;
    const projectKind: 'code' | 'work' =
      initialProject?.folderKind ?? (initialProject?.folderPath ? 'code' : 'work');
    const goal = initialSession?.goal;
    const planMode = Boolean(initialSession?.planMode);

    const { setSessionStreaming, setSessionAbortController } = useChatStore.getState();
    const { models, approvalMode: defaultApprovalMode, cavemanMode, projectMemoryEnabled, autoThinking } = useSettingsStore.getState();
    const approvalMode = initialSession?.approvalMode || defaultApprovalMode;
    const activeModel =
      models.find((m) => m.isDefault && m.enabled && m.isConfigured) ||
      models.find((m) => m.isConfigured && m.enabled) ||
      models.find((m) => m.isConfigured);

    const fail = (message: string) => {
      useChatStore
        .getState()
        .updateMessageInSession(sessionId, assistantMsgId, (m) => {
          const content = m.content || message;
          // Only extend an existing sidecar; a legacy message must keep its
          // whole aggregate visible through the fallback.
          const activity =
            !m.content && content && m.activity
              ? addTextRange(m.activity, 'text', 0, content.length)
              : m.activity;
          return {
            ...m,
            content,
            activity,
            thinking: m.thinking
              ? { ...m.thinking, isFinished: true }
              : m.thinking,
            toolCalls: (m.toolCalls || []).map((tool) =>
              tool.status === 'running'
                ? {
                    ...tool,
                    status: 'failed' as const,
                    output: `${tool.output || ''}${tool.output ? '\n' : ''}[已取消]`,
                  }
                : tool
            ),
          };
        });
      // A stopped or retired send can resume after a replacement already owns
      // the session. Settle only this send's message; session-wide streaming
      // and Stop ownership belong to whoever holds the current controller.
      if (useChatStore.getState().abortControllers[sessionId] === ac) {
        setSessionStreaming(sessionId, false);
        setSessionAbortController(sessionId, null);
      }
    };

    if (!/^wss?:\/\//i.test(serverUrl)) {
      fail(
        `⚠️ **后端地址格式错误**\n\n当前地址 \`${serverUrl}\` 不是 WebSocket 地址。` +
          '实时联调模式需要 `ws://127.0.0.1:8765/agent`。'
      );
      return;
    }

    if (ac.signal.aborted) {
      fail('已停止生成。');
      return;
    }

    let conn: SessionConnection;
    try {
      conn = await this.ensureSocket(serverUrl, sessionId, workspacePath, profileId);
    } catch (err: any) {
      fail(
        `⚠️ **无法连接到核心后端服务**\n\n${err?.message || '未知错误'}\n\n` +
          '请重新打开 Cortex，或稍后重试。'
      );
      return;
    }

    if (ac.signal.aborted) {
      fail('已停止生成。');
      return;
    }

    // A different-key request may have retired this socket while it connected.
    // Never attach a run to a detached connection.
    if (conn.superseded || this.connections.get(sessionId) !== conn) {
      fail('本次请求已被新的连接替换。');
      return;
    }

    // The profile may have changed while ensureSocket was opening; never send
    // this prompt into a socket for the newly selected profile.
    if (
      (useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID) !==
      profileId
    ) {
      this.retireConnection(conn);
      fail('已切换 Profile，本次请求已取消。');
      return;
    }

    return new Promise<void>((resolve) => {
      const run: LiveRun = {
        runId: `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        sessionId,
        assistantMsgId,
        abortController: ac,
        pendingSegments: [],
        flushTimer: null,
        activityDisabled: false,
        resolve,
        cancelled: false,
        startedAt: Date.now(),
        modelName: activeModel?.name,
      };
      conn.run = run;

      const onAbort = () => {
        if (run.cancelled || conn.run !== run) return;
        run.cancelled = true;
        try {
          if (conn.ws.readyState === WebSocket.OPEN) {
            conn.ws.send(JSON.stringify({ type: 'abort' }));
          }
        } catch {
          // The user asked to stop. A failed abort frame must not skip local
          // settlement of the run.
        }
        this.finishRun(run, conn);
      };
      ac.signal.addEventListener('abort', onAbort, { once: true });
      // The signal may have been aborted between the check above and the
      // listener registration (during ensureSocket).
      if (ac.signal.aborted) {
        onAbort();
        return;
      }

      try {
        conn.ws.send(
          JSON.stringify({
            type: 'prompt',
            runId: run.runId,
            sessionId,
            profile: profileId,
            sessionTitle,
            windowId: WINDOW_ID,
            workspacePath,
            projectId,
            projectKind,
            goal,
            planMode,
            mentions: mentions || [],
            prompt,
            reasoningLevel,
            thinkingLevel,
            approvalMode,
            cavemanMode,
            projectMemoryEnabled,
            autoThinking,
            model: activeModel
              ? {
                  name: activeModel.name,
                  provider: activeModel.provider,
                  modelId: activeModel.modelId,
                  baseUrl: activeModel.baseUrl,
                }
              : undefined,
            attachments: attachments.map((a) => ({
              name: a.name,
              size: a.size,
              type: a.type,
              mimeType: a.mimeType || a.type,
              content: a.content,
            })),
          })
        );
      } catch (err: any) {
        fail(`⚠️ **发送失败**\n\n${err?.message || 'WebSocket 不可用'}`);
        this.finishRun(run, conn);
      }
    });
  }
}

export const cortexEngine = new CortexEngineClient();
