import { isTauri, invoke } from '@tauri-apps/api/core';
import { useChatStore } from '../store/useChatStore';
import { usePipelineStore } from '../store/usePipelineStore';
import { useSettingsStore } from '../store/useSettingsStore';
import { useUIStore } from '../store/useUIStore';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import { AttachmentFile, EngineEvent } from '../types';
import { WINDOW_ID } from './windowId';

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

interface LiveRun {
  runId: string;
  assistantMsgId: string;
  resolve: () => void;
  cancelled: boolean;
}

export class CortexEngineClient {
  // One persistent socket per chat session so the engine keeps multi-turn context.
  private socket: WebSocket | null = null;
  private socketKey = '';
  private activeRun: LiveRun | null = null;
  private rpcPending = new Map<
    string,
    { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();

  /**
   * Test WebSocket or HTTP health of backend server
   */
  async testConnection(url: string): Promise<{ success: boolean; latencyMs?: number; error?: string }> {
    if (isTauri()) {
      try {
        await invoke('start_cortex_core');
      } catch (err) {
        console.warn('Tauri start_cortex_core warning:', err);
      }
    }
    const startTime = performance.now();
    try {
      if (url.startsWith('ws://') || url.startsWith('wss://')) {
        return new Promise((resolve) => {
          const testWs = new WebSocket(url);
          const timeout = setTimeout(() => {
            testWs.close();
            resolve({ success: false, error: '连接超时 (5s)' });
          }, 5000);

          testWs.onopen = () => {
            clearTimeout(timeout);
            const latency = Math.round(performance.now() - startTime);
            testWs.close();
            resolve({ success: true, latencyMs: latency });
          };

          testWs.onerror = () => {
            clearTimeout(timeout);
            resolve({ success: false, error: '无法建立 WebSocket 连接' });
          };
        });
      } else {
        // HTTP / SSE check
        const resp = await fetch(url.replace('/events', '/health'), { method: 'GET', signal: AbortSignal.timeout(4000) });
        const latency = Math.round(performance.now() - startTime);
        return { success: resp.ok, latencyMs: latency };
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
    options: { reuseUserMessage?: boolean } = {}
  ) {
    const { serverUrl } = useSettingsStore.getState().piAgent;
    const { addMessage, updateMessage, setIsStreaming, setAbortController } = useChatStore.getState();
    const { startPipeline, setStepStatus } = usePipelineStore.getState();

    const ac = new AbortController();
    setAbortController(ac);
    setIsStreaming(true);

    // 1. Add User Message (skipped when regenerating an existing turn)
    if (!options.reuseUserMessage) {
      const userMsgId = `user-${Date.now()}`;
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
    startPipeline();

    // A configured model is required. The input box shows a model picker, but
    // other entry points (e.g. StartPage quick-run) also land here.
    {
      const { models } = useSettingsStore.getState();
      const hasModel = models.some((m) => m.isConfigured && m.enabled);
      if (!hasModel) {
        addMessage({
          id: `asst-${Date.now()}`,
          role: 'assistant',
          content:
            '⚠️ **尚未选择可用模型**\n\n请打开「系统设置 → 模型管理」配置模型与 API Key。',
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        });
        setIsStreaming(false);
        setAbortController(null);
        return;
      }
    }

    // 3. Create Assistant Message placeholder
    const assistantMsgId = `asst-${Date.now()}`;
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

    await this.runLiveExecution(serverUrl, userPrompt, attachments, assistantMsgId, ac, reasoningLevel);
  }

  /**
   * Live Mode: Pipe real WebSocket events from backend core
   */
  private closeSocket() {
    if (this.socket) {
      try {
        this.socket.close();
      } catch {}
    }
    this.socket = null;
    this.socketKey = '';
  }

  private finishRun(run: LiveRun) {
    if (this.activeRun === run) this.activeRun = null;
    useChatStore.getState().setIsStreaming(false);
    useChatStore.getState().setAbortController(null);
    run.resolve();
  }

  /**
   * Reuse one WebSocket (and therefore one engine process) per chat session.
   */
  private ensureSocket(
    serverUrl: string,
    sessionId: string,
    workspacePath?: string
  ): Promise<WebSocket> {
    const key = `${serverUrl}::${sessionId}::${workspacePath || ''}`;
    if (this.socket && this.socket.readyState === WebSocket.OPEN && this.socketKey === key) {
      return Promise.resolve(this.socket);
    }
    this.closeSocket();

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(serverUrl);
      this.socket = ws;
      this.socketKey = key;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {}
        reject(new Error('连接超时 (8s)'));
      }, 8000);

      ws.onopen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        useSettingsStore.getState().setPiAgentConnected(true);
        resolve(ws);
      };

      ws.onmessage = (event) => this.handleSocketMessage(event);

      ws.onerror = () => {
        useSettingsStore.getState().setPiAgentConnected(false);
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error('无法建立 WebSocket 连接'));
        }
      };

      ws.onclose = () => {
        useSettingsStore.getState().setPiAgentConnected(false);
        if (this.socket === ws) {
          this.socket = null;
          this.socketKey = '';
        }
        const run = this.activeRun;
        if (run && !run.cancelled) {
          useChatStore.getState().updateMessage(run.assistantMsgId, (m) => ({
            ...m,
            content: m.content || '⚠️ 与核心引擎的连接已断开，请重新发送。',
          }));
          this.finishRun(run);
        }
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error('连接被关闭'));
        }
      };
    });
  }

  private handleSocketMessage(raw: MessageEvent) {
    let data: EngineEvent;
    try {
      data = JSON.parse(raw.data);
    } catch {
      return;
    }

    if (data.type === 'session_init') {
      if (data.workspace?.projectName) {
        useWorkspaceStore.getState().setProjectName(data.workspace.projectName);
      }
      return;
    }

    if (data.type === 'approval_request') {
      useUIStore.getState().enqueueApproval({
        id: data.approvalId,
        method: data.method,
        title: data.title,
        message: data.message,
        options: data.options,
      });
      return;
    }

    if (data.type === 'rpc_response') {
      const pending = data.rpcId ? this.rpcPending.get(data.rpcId) : undefined;
      if (pending) {
        clearTimeout(pending.timer);
        this.rpcPending.delete(data.rpcId!);
        if (data.success) pending.resolve(data.data);
        else pending.reject(new Error(data.error || 'RPC 执行失败'));
      }
      return;
    }

    const run = this.activeRun;
    if (!run || run.cancelled) return;
    if (data.runId && data.runId !== run.runId) return;

    const { updateMessage } = useChatStore.getState();
    const { setStepStatus } = usePipelineStore.getState();
    const { recordTokens } = useSettingsStore.getState();
    const assistantMsgId = run.assistantMsgId;

    switch (data.type) {
      case 'usage_update':
        if (data.usage) recordTokens(data.usage.input || 0, data.usage.output || 0);
        break;

      case 'artifact_update':
        if (data.artifact) {
          useWorkspaceStore.getState().addArtifact({
            name: data.artifact.name,
            path: data.artifact.path,
            type: data.artifact.type,
          });
        }
        break;

      case 'step_start':
        setStepStatus(data.stepId, 'running', undefined, data.description);
        break;

      case 'step_finish':
        setStepStatus(data.stepId, data.status, data.durationMs, data.details);
        break;

      case 'thought_delta':
        updateMessage(assistantMsgId, (m) => ({
          ...m,
          thinking: {
            ...m.thinking!,
            content: m.thinking!.content + data.text,
          },
        }));
        break;

      case 'thought_finish':
        updateMessage(assistantMsgId, (m) => ({
          ...m,
          thinking: {
            ...m.thinking!,
            isFinished: true,
            durationMs: data.durationMs,
          },
        }));
        break;

      case 'tool_call_start':
        updateMessage(assistantMsgId, (m) => ({
          ...m,
          toolCalls: [
            ...(m.toolCalls || []),
            {
              id: data.toolId,
              name: data.toolName,
              command: data.command,
              args: data.args,
              status: 'running',
            },
          ],
        }));
        break;

      case 'tool_call_output':
        updateMessage(assistantMsgId, (m) => ({
          ...m,
          toolCalls: (m.toolCalls || []).map((tc) =>
            tc.id === data.toolId ? { ...tc, output: (tc.output || '') + data.output } : tc
          ),
        }));
        break;

      case 'tool_call_finish':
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
        updateMessage(assistantMsgId, (m) => ({
          ...m,
          content: m.content + data.text,
        }));
        break;

      case 'done':
        // The socket stays open so the next prompt reuses the engine session.
        this.finishRun(run);
        break;

      case 'error':
        updateMessage(assistantMsgId, (m) => ({
          ...m,
          content: m.content + `\n\n> ⚠️ **核心引擎提示**: ${data.message}`,
        }));
        this.finishRun(run);
        break;
    }
  }

  /**
   * Answer an approval dialog raised by the Cortex approval extension.
   */
  async prewarm(model?: any) {
    const { serverUrl } = useSettingsStore.getState().piAgent;
    const { models, approvalMode } = useSettingsStore.getState();
    const activeModel =
      model ||
      models.find((item) => item.isDefault && item.enabled && item.isConfigured) ||
      models.find((item) => item.isConfigured && item.enabled);
    if (!activeModel) return;
    const sessionId = useChatStore.getState().activeSessionId || 'default';
    const workspacePath = getActiveWorkspacePath();
    try {
      const ws = await this.ensureSocket(serverUrl, sessionId, workspacePath);
      ws.send(
        JSON.stringify({
          type: 'warmup',
          windowId: WINDOW_ID,
          sessionId,
          workspacePath,
          approvalMode,
          model: {
            provider: activeModel.provider,
            modelId: activeModel.modelId,
            apiKey: activeModel.apiKey,
            baseUrl: activeModel.baseUrl,
          },
        })
      );
    } catch {}
  }

  setApprovalMode(mode: string) {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ type: 'set_approval_mode', mode }));
    }
  }

  respondApproval(id: string, approved: boolean, value?: string) {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(
        JSON.stringify({ type: 'approval_response', id, confirmed: approved, value })
      );
    }
    useUIStore.getState().resolveApproval(id);
  }

  private rpc(
    command: string,
    params: Record<string, unknown> = {},
    timeoutMs = 60000
  ): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
        reject(new Error('核心引擎未连接'));
        return;
      }
      const rpcId = `rpc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const timer = setTimeout(() => {
        this.rpcPending.delete(rpcId);
        reject(new Error('RPC 超时'));
      }, timeoutMs);
      this.rpcPending.set(rpcId, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ type: 'rpc', id: rpcId, command, params }));
    });
  }

  getSessionStats() {
    return this.rpc('get_session_stats', {}, 30000);
  }

  compactSession() {
    return this.rpc('compact', {}, 180000);
  }

  exportSessionHtml() {
    return this.rpc('export_html', {}, 120000);
  }

  newPiSession() {
    return this.rpc('new_session', {}, 30000);
  }

  async fetchCommands(): Promise<
    Array<{ name: string; description: string; source: string; path?: string }>
  > {
    const url = useSettingsStore.getState().piAgent.serverUrl;
    const base = url
      .replace(/^wss:/, 'https:')
      .replace(/^ws:/, 'http:')
      .replace(/\/agent\/?$/, '');
    const res = await fetch(`${base}/api/commands`);
    if (!res.ok) throw new Error('无法读取 Cortex 命令列表');
    const data = await res.json();
    return data.commands || [];
  }

  /**
   * Live Mode: same socket across turns, so the engine keeps conversation context.
   */
  private async runLiveExecution(
    serverUrl: string,
    prompt: string,
    attachments: AttachmentFile[],
    assistantMsgId: string,
    ac: AbortController,
    reasoningLevel: number = 1
  ) {
    if (isTauri()) {
      try {
        await invoke('start_cortex_core');
      } catch (err) {
        console.warn('Tauri start_cortex_core warning:', err);
      }
    }

    const { updateMessage, setIsStreaming, setAbortController } = useChatStore.getState();
    const { models, approvalMode } = useSettingsStore.getState();
    const activeModel =
      models.find((m) => m.isDefault && m.enabled && m.isConfigured) ||
      models.find((m) => m.isConfigured && m.enabled) ||
      models.find((m) => m.isConfigured);

    const fail = (message: string) => {
      updateMessage(assistantMsgId, (m) => ({
        ...m,
        content: m.content || message,
      }));
      setIsStreaming(false);
      setAbortController(null);
    };

    if (!/^wss?:\/\//i.test(serverUrl)) {
      fail(
        `⚠️ **后端地址格式错误**\n\n当前地址 \`${serverUrl}\` 不是 WebSocket 地址。` +
          '实时联调模式需要 `ws://127.0.0.1:8765/agent`。'
      );
      return;
    }

    const sessionId = useChatStore.getState().activeSessionId || 'default';
    const workspacePath = getActiveWorkspacePath();
    let ws: WebSocket;
    try {
      ws = await this.ensureSocket(serverUrl, sessionId, workspacePath);
    } catch (err: any) {
      fail(
        `⚠️ **无法连接到核心后端服务**\n\n${err?.message || '未知错误'}\n\n` +
          '请重新打开 Cortex，或稍后重试。'
      );
      return;
    }

    return new Promise<void>((resolve) => {
      const run: LiveRun = {
        runId: `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        assistantMsgId,
        resolve,
        cancelled: false,
      };
      this.activeRun = run;

      ac.signal.addEventListener(
        'abort',
        () => {
          if (this.activeRun !== run) return;
          run.cancelled = true;
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'abort' }));
          }
          this.finishRun(run);
        },
        { once: true }
      );

      try {
        ws.send(
          JSON.stringify({
            type: 'prompt',
            runId: run.runId,
            sessionId,
            windowId: WINDOW_ID,
            workspacePath,
            prompt,
            reasoningLevel,
            approvalMode,
            model: activeModel
              ? {
                  provider: activeModel.provider,
                  modelId: activeModel.modelId,
                  apiKey: activeModel.apiKey,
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
        this.finishRun(run);
      }
    });
  }
}

export const cortexEngine = new CortexEngineClient();
