import { sendSocketAuth, forgetCoreSecret, registerCoreTarget } from '../lib/coreAuth';
import { coreFetch } from '../lib/coreAuth';
import { useEffect } from 'react';
import { create } from 'zustand';
import { canonicalBotChatId } from '../lib/bots';
import { formatProviderFailure } from '../lib/providerFailure';
import type { Message, MessageArtifact } from '../types';
import { useSettingsStore } from './useSettingsStore';
import { useUIStore } from './useUIStore';

type Status = 'loading' | 'idle' | 'queued' | 'running' | 'cancelling';

interface DirectChat {
  messages: Message[];
  status: Status;
  error: string | null;
  profileMissing?: boolean;
  draft: string;
}

const empty: DirectChat = { messages: [], status: 'loading', error: null, draft: '' };
const useDirectChatStore = create<{ chats: Record<string, DirectChat> }>(() => ({ chats: {} }));
const loads = new Set<string>();
const runs = new Map<string, { id: string; stop: () => void }>();

function getChat(botId: string) {
  const chats = useDirectChatStore.getState().chats;
  return Object.prototype.hasOwnProperty.call(chats, botId) ? chats[botId] : empty;
}

function update(botId: string, patch: Partial<DirectChat>) {
  useDirectChatStore.setState(({ chats }) => ({
    chats: { ...chats, [botId]: { ...getChat(botId), ...patch } },
  }));
}

function bridgeUrl(botId: string) {
  const url = new URL(useSettingsStore.getState().coreBridge.serverUrl);
  url.search = new URLSearchParams({ bot: botId }).toString();
  return url;
}

function label(error: unknown) {
  const message = error instanceof Error && error.message ? error.message : 'Bot 对话连接失败';
  return formatProviderFailure(message);
}

function load(botId: string) {
  if (runs.has(botId) || loads.has(botId)) return;
  loads.add(botId);
  update(botId, { status: 'loading', error: null, profileMissing: false });
  void (async () => {
    try {
      const url = bridgeUrl(botId);
      url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
      url.pathname = `/api/bot-manager/bots/${encodeURIComponent(botId)}/chat`;
      url.search = '';
      const response = await coreFetch(url, { cache: 'no-store', signal: AbortSignal.timeout(8000) });
      const data = await response.json();
      if (!response.ok && data?.code === 'PROFILE_NOT_FOUND') {
        update(botId, { messages: [], status: 'idle', profileMissing: true });
        return;
      }
      if (!response.ok) throw new Error(data.error || `无法读取 Bot 对话（${response.status}）`);
      if (data.chat?.sessionId !== canonicalBotChatId(botId) || data.chat?.botId !== botId) {
        throw new Error('Bot 会话标识不一致，请重新载入');
      }
      if (!Array.isArray(data.messages)) throw new Error('当前 Core 版本尚未支持页内 Bot 对话');
      update(botId, { messages: data.messages, status: 'idle' });
    } catch (error) {
      update(botId, { status: 'idle', error: label(error) });
    } finally {
      loads.delete(botId);
    }
  })();
}

function addOrReplace(botId: string, entry: Message) {
  const { messages } = getChat(botId);
  const index = messages.findIndex((message) => message.id === entry.id);
  update(botId, {
    messages: index < 0
      ? [...messages, entry]
      : messages.map((message, i) => i === index ? entry : message),
  });
}

async function send(botId: string, expectedWorkspacePath: string | null, projectTask: boolean) {
  const state = getChat(botId);
  const prompt = state.draft.trim();
  if (state.status !== 'idle' || !prompt || loads.has(botId) || runs.has(botId)) return;
  let socket: WebSocket;
  try {
    registerCoreTarget(bridgeUrl(botId));
    socket = new WebSocket(bridgeUrl(botId));
  } catch (error) {
    update(botId, { error: label(error) });
    return;
  }
  const id = globalThis.crypto?.randomUUID?.() ?? `bot-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const approvals = new Set<string>();
  runs.set(botId, { id, stop });
  update(botId, { status: 'queued', error: null });
  const assistantId = `${id}:assistant`;
  const timestamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  let text = '';
  let artifacts: MessageArtifact[] = [];
  let dispatched = false;
  let stopping = false;
  let hardClose: ReturnType<typeof setTimeout> | undefined;
  const connectionTimer = setTimeout(() => finish('连接 Cortex Core 超时，请重试'), 8000);

  function finish(error: string | null) {
    if (runs.get(botId)?.id !== id) return;
    runs.delete(botId);
    clearTimeout(connectionTimer);
    clearTimeout(hardClose);
    for (const approvalId of approvals) useUIStore.getState().resolveApproval(approvalId);
    update(botId, { error, status: 'idle' });
    try {
      if (socket.readyState < WebSocket.CLOSING) socket.close();
    } catch {}
  }

  let authenticated = false;
  socket.onopen = () => { void sendSocketAuth(socket, bridgeUrl(botId)).catch(() => finish('宿主身份不可用')); };
  socket.onmessage = (event) => {
    if (runs.get(botId)?.id !== id) return;
    let data;
    try { data = JSON.parse(event.data); } catch { return; }
    if (!authenticated) {
      if (data.type === 'auth_ok') authenticated = true;
      return;
    }
    if (data.runId && data.runId !== id) return;
    switch (data.type) {
      case 'session_init':
        if (dispatched) break;
        if (data.botChat?.sessionId !== canonicalBotChatId(botId) || data.botChat?.botId !== botId) {
          finish('当前 Core 未绑定此 Bot，请重启 Cortex');
          break;
        }
        clearTimeout(connectionTimer);
        try {
          socket.send(JSON.stringify({
            type: 'prompt', profile: botId, sessionId: canonicalBotChatId(botId), runId: id, prompt, expectedWorkspacePath,
            ...(projectTask ? { projectTask: true } : {}),
          }));
          dispatched = true;
        } catch (error) {
          finish(`无法发送消息：${label(error)}`);
        }
        break;
      case 'bot_turn_started':
        addOrReplace(botId, data.entry);
        update(botId, {
          // A Stop issued while this turn was queued must not be undone by a
          // late acknowledgement for the same run; stay cancelling until Core
          // reports a terminal event or the connection completes.
          ...(stopping ? {} : { status: 'running' as const }),
          ...(getChat(botId).draft === state.draft ? { draft: '' } : {}),
        });
        break;
      case 'text_delta':
      case 'text_replace':
        text = data.type === 'text_replace' ? data.text : text + data.text;
        addOrReplace(botId, { id: assistantId, role: 'assistant', content: text, timestamp, artifacts });
        break;
      case 'artifact_update':
        if (data.artifact?.imageId) {
          artifacts = [...artifacts, data.artifact];
          addOrReplace(botId, { id: assistantId, role: 'assistant', content: text, timestamp, artifacts });
        }
        break;
      case 'approval_request': {
        const approvalId = `${id}:${data.approvalId}`;
        approvals.add(approvalId);
        useUIStore.getState().enqueueApproval({
          id: approvalId,
          sessionId: canonicalBotChatId(botId),
          method: data.method,
          title: data.title,
          message: data.message,
          options: data.options,
          respond: (confirmed, value, cancelled) => {
            if (!approvals.delete(approvalId)) return;
            try {
              if (socket.readyState !== WebSocket.OPEN) throw new Error('Bot 连接已断开');
              socket.send(JSON.stringify({
                type: 'approval_response', runId: id, id: data.approvalId, confirmed, value, cancelled,
              }));
            } catch (error) {
              finish(`无法提交审批：${label(error)}`);
            } finally {
              useUIStore.getState().resolveApproval(approvalId);
            }
          },
        });
        break;
      }
      case 'done':
      case 'stopped':
      case 'error':
        if (data.entry) addOrReplace(botId, data.entry);
        finish(data.type === 'error' ? formatProviderFailure(data.message || 'Bot 回复失败') : null);
        break;
    }
  };
  socket.onclose = () => { if (!authenticated) forgetCoreSecret(bridgeUrl(botId)); finish(stopping ? null : 'Bot 连接已断开，请重新载入对话'); };
  socket.onerror = () => finish('无法连接 Cortex Core，请重试');
  function stop() {
    if (stopping) return;
    stopping = true;
    if (!dispatched) {
      finish(null);
      return;
    }
    if (socket.readyState !== WebSocket.OPEN) {
      finish('Bot 连接已断开，请重新载入对话');
      return;
    }
    update(botId, { status: 'cancelling' });
    try {
      socket.send(JSON.stringify({ type: 'abort', runId: id }));
      hardClose = setTimeout(() => finish(null), 5000);
    } catch (error) {
      finish(`无法停止回复：${label(error)}`);
    }
  }
}

/**
 * Non-React controller surface. The hook below is the UI entry point; focused
 * tests drive the same store functions without rendering React.
 */
export const botDirectChatController = {
  get: getChat,
  setDraft: (botId: string, draft: string) => update(botId, { draft }),
  load,
  send,
  stop: (botId: string) => { runs.get(botId)?.stop(); },
};

export function useBotDirectChat(botId: string | null) {
  const chat = useDirectChatStore(() => botId ? getChat(botId) : empty);
  useEffect(() => {
    if (botId) load(botId);
  }, [botId]);
  return {
    ...chat,
    setDraft: (draft: string) => { if (botId) update(botId, { draft }); },
    reload: () => { if (botId) load(botId); },
    send: (expectedWorkspacePath: string | null, projectTask = false) =>
      botId ? send(botId, expectedWorkspacePath, projectTask) : Promise.resolve(),
    stop: () => { if (botId) runs.get(botId)?.stop(); },
  };
}

export function openBotProfileSettings(botId: string) {
  useUIStore.getState().openProfileSettings(botId);
}
