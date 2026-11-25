import React, {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { roomScopeKey, useBotsStore } from '../../store/useBotsStore';
import { useProfileStore } from '../../store/useProfileStore';
import {
  MAX_MESSAGES_PER_ROOM,
  MAX_MESSAGE_CHARS,
  botAvatarTone,
  botInitials,
  displayRoomText,
  formatBotTime,
  parseMentions,
  roomNeedsUser,
  roomMemberNames,
} from '../../lib/bots';
import type { BotRoom, BotRoomMessage } from '../../lib/bots';
import { RoomTasksPanel } from './RoomTasksPanel';
import { GroupSettingsForm } from './GroupSettingsForm';
import { MarkdownContent } from '../chat/ChatContainer';

export const MessageBubble: React.FC<{
  message: BotRoomMessage;
  room: BotRoom;
  names: Map<string, string>;
}> = ({ message, room, names }) => {
  const text = displayRoomText(message.text, names);
  if (message.role === 'system') {
    return (
      <div className="flex justify-center">
        <span className="px-2.5 py-1 rounded-full bg-slate-100 text-slate-500 text-[9px]">
          {text}
        </span>
      </div>
    );
  }

  if (message.role === 'user') {
    return (
      <div className="flex justify-end">
        <div className="max-w-[78%]">
          <div className="flex items-center justify-end gap-1.5 mb-0.5">
            <span className="text-[8.5px] text-slate-400">
              {formatBotTime(message.createdAt)}
            </span>
            <span className="text-[9px] font-semibold text-slate-500">你</span>
          </div>
          <div className="px-3.5 py-2 rounded-2xl rounded-br-md bg-blue-600 text-white text-[11px] leading-relaxed whitespace-pre-wrap break-words shadow-sm">
            {text}
          </div>
        </div>
      </div>
    );
  }

  const escalated = parseMentions(message.text, room.members).escalateToUser;
  const title = names.get(message.author) || 'Bot';
  return (
    <div className="flex items-start gap-2">
      <span
        className={`mt-3 w-7 h-7 shrink-0 rounded-lg bg-gradient-to-br ${botAvatarTone(
          message.author
        )} text-white text-[9px] font-bold flex items-center justify-center shadow-sm`}
      >
        {botInitials(title)}
      </span>
      <div className="flex-1 min-w-0 max-w-[78%]">
        <div className="flex items-center gap-1.5 mb-0.5 flex-wrap">
          <span className="text-[9px] font-semibold text-slate-600 truncate">
            {title}
          </span>
          <span className="text-[8.5px] text-slate-400">
            {formatBotTime(message.createdAt)}
          </span>
          {escalated && (
            <span className="px-1 py-0.5 rounded bg-amber-100 text-amber-700 text-[8px] font-bold">
              @user
            </span>
          )}
        </div>
        <div className="px-3.5 py-2 rounded-2xl rounded-tl-md bg-white/85 border border-slate-200/80 text-[11px] leading-relaxed text-slate-700 break-words shadow-sm">
          <div className="cortex-group-rich [&_.cortex-answer]:text-[11px] [&_.cortex-answer]:leading-relaxed [&_.cortex-answer]:text-slate-700 [&_.cortex-rich-plan]:my-2 [&_.cortex-rich-plan]:p-3 [&_.cortex-rich-decision]:my-2 [&_.cortex-rich-decision]:p-3 [&_.cortex-rich-card]:my-2 [&_.cortex-rich-group]:my-2 [&_.cortex-rich-flow]:my-2">
            <MarkdownContent content={text} />
          </div>
        </div>
      </div>
    </div>
  );
};

export const GroupChat: React.FC = () => {
  const bots = useBotsStore((state) => state.bots);
  const selectedRoomId = useBotsStore((state) => state.selectedRoomId);
  const selectedRoom = useBotsStore((state) => state.selectedRoom);
  const messages = useBotsStore((state) => state.messages);
  const lastSend = useBotsStore((state) => state.lastSend);
  const roomCreateOpen = useBotsStore((state) => state.roomCreateOpen);
  const sending = useBotsStore((state) => state.sending);
  const actionKey = useBotsStore((state) => state.actionKey);
  const syncError = useBotsStore((state) => state.syncError);
  const createRoom = useBotsStore((state) => state.createRoom);
  const cancelCreateRoom = useBotsStore((state) => state.cancelCreateRoom);
  const selectBot = useBotsStore((state) => state.selectBot);
  const refresh = useBotsStore((state) => state.refresh);
  const updateRoom = useBotsStore((state) => state.updateRoom);
  const dissolveRoom = useBotsStore((state) => state.dissolveRoom);
  const sendRoomMessage = useBotsStore((state) => state.sendRoomMessage);
  const stopRoomDiscussion = useBotsStore((state) => state.stopRoomDiscussion);
  const setGroupChatOpen = useBotsStore((state) => state.setGroupChatOpen);
  const setRoomDraft = useBotsStore((state) => state.setRoomDraft);
  const profileId = useBotsStore((state) => state.profileId);
  const draft = useBotsStore((state) =>
    state.selectedRoomId
      ? state.drafts[roomScopeKey(state.profileId, state.selectedRoomId)] ?? ''
      : ''
  );
  const sendFailure = useBotsStore((state) =>
    state.selectedRoomId
      ? state.sendFailures[roomScopeKey(state.profileId, state.selectedRoomId)] ?? null
      : null
  );
  const currentProfileId = useProfileStore((state) => state.currentProfileId);

  const [taskRoom, setTaskRoom] = useState<string | null>(null);
  const [settingsRoom, setSettingsRoom] = useState<string | null>(null);
  const [stoppingScope, setStoppingScope] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const stickToBottomRef = useRef(true);
  const previousRoomRef = useRef<string | null>(null);
  const previousSendingRef = useRef(false);

  // Poll only while a room is actually shown. The store stops its interval on
  // close/profile switch; this effect ties it to the component's lifetime.
  useEffect(() => {
    if (!selectedRoomId || roomCreateOpen) return undefined;
    setGroupChatOpen(true);
    return () => setGroupChatOpen(false);
  }, [selectedRoomId, roomCreateOpen, setGroupChatOpen]);

  // Reset per-room local UI. Drafts live in the store, scoped by Profile+room,
  // so switching rooms never discards text and a failed send cannot overwrite
  // another room's newer draft.
  useEffect(() => {
    setSettingsRoom(null);
  }, [selectedRoomId]);

  // Only follow new output while the reader is already at the bottom, so a
  // slow poll or partial reply cannot yank the transcript away mid-read.
  const handleTranscriptScroll = () => {
    const element = scrollRef.current;
    if (!element) return;
    stickToBottomRef.current =
      element.scrollHeight - element.scrollTop - element.clientHeight <= 32;
  };

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const roomChanged = previousRoomRef.current !== selectedRoomId;
    // Force exactly one jump when this room's send starts; afterwards new
    // partial replies follow the reader only while they stay at the bottom.
    const sendStarted = sending && !previousSendingRef.current;
    previousRoomRef.current = selectedRoomId;
    previousSendingRef.current = sending;
    if (roomChanged) stickToBottomRef.current = true;
    if (roomChanged || sendStarted || stickToBottomRef.current) {
      element.scrollTop = element.scrollHeight;
    }
  }, [messages.length, selectedRoomId, sending]);

  // Derived from the persisted transcript (`@user` in the latest user message
  // or in a bot reply after it), which is exactly what the server plan/replies
  // report. No separate client-only escalation flag is persisted or invented.
  const needsUser = useMemo(
    () => (selectedRoom ? roomNeedsUser(selectedRoom) : false),
    [selectedRoom]
  );
  const names = useMemo(() => selectedRoom ? roomMemberNames(selectedRoom, bots) : new Map<string, string>(), [selectedRoom, bots]);
  const discussing = sending || Boolean(selectedRoom?.discussion);
  const selectedScope = selectedRoomId ? roomScopeKey(profileId, selectedRoomId) : null;
  const stopping = Boolean(selectedScope && stoppingScope === selectedScope);
  useEffect(() => {
    if (!discussing && selectedScope) {
      setStoppingScope((current) => (current === selectedScope ? null : current));
    }
  }, [discussing, selectedScope]);

  const submitMessage = () => {
    const text = draft.trim();
    if (!text || discussing || !selectedRoom || selectedRoom.dissolvedAt) return;
    // The store restores a failed send into this room's scoped draft only when
    // it is still empty, and never into whichever room happens to be open.
    setRoomDraft('');
    void sendRoomMessage(text);
  };

  const handleComposerKeyDown = (
    event: React.KeyboardEvent<HTMLTextAreaElement>
  ) => {
    // Enter while composing (e.g. Chinese IME candidate selection) must not send.
    if (event.nativeEvent.isComposing) return;
    if (event.key !== 'Enter' || event.shiftKey) return;
    event.preventDefault();
    submitMessage();
  };

  const backToBots = () => {
    selectBot(bots.find((bot) => !bot.archived)?.id || null);
  };

  // -------------------------------------------------------------------------
  // Create-room mode
  // -------------------------------------------------------------------------
  if (roomCreateOpen) {
    return <GroupSettingsForm key={currentProfileId} bots={bots} owner={currentProfileId}
      busy={actionKey === 'createRoom'} onSave={createRoom}
      onCancel={() => { cancelCreateRoom(); backToBots(); }} />;
  }

  // -------------------------------------------------------------------------
  // No selected room
  // -------------------------------------------------------------------------
  if (!selectedRoomId || !selectedRoom) {
    return (
      <div className="flex-1 min-w-0 flex flex-col items-center justify-center p-8 text-center gap-2">
        <span className="material-symbols-outlined text-[28px] text-slate-300">
          forum
        </span>
        <p className="text-[11px] text-slate-500">
          {selectedRoomId
            ? '群聊不存在、已被删除，或正在加载。'
            : '选择左侧群聊，或新建一个 2–6 名 Bot 的房间。'}
        </p>
        {selectedRoomId ? (
          <button
            type="button"
            onClick={() => {
              setGroupChatOpen(false);
              backToBots();
            }}
            className="mt-1 px-3 py-1.5 rounded-xl bg-white/80 border border-slate-200 text-[10px] font-semibold text-slate-600 hover:bg-white cursor-pointer"
          >
            返回 Bot 列表
          </button>
        ) : (
          <p className="text-[9px] text-slate-400">
            群聊由当前 Profile 拥有；切换 Profile 会清空此处的房间与消息。
          </p>
        )}
      </div>
    );
  }

  const readOnly = Boolean(selectedRoom.dissolvedAt);
  if (!readOnly && settingsRoom === selectedRoom.id) {
    return <GroupSettingsForm key={selectedRoom.id} room={selectedRoom} bots={bots} owner={currentProfileId}
      busy={actionKey === `updateRoom:${selectedRoom.id}` || actionKey === `dissolveRoom:${selectedRoom.id}`}
      onSave={async (settings) => {
        if (await updateRoom(selectedRoom.id, settings)) setSettingsRoom(null);
      }}
      onCancel={() => setSettingsRoom(null)}
      onDissolve={async () => {
        const dissolved = await dissolveRoom(selectedRoom.id);
        if (dissolved) setSettingsRoom(null);
        return dissolved;
      }} />;
  }

  const visibleErrors = readOnly ? [] : lastSend?.errors || [];
  const planNotes = lastSend?.plan?.notes || [];
  const tasksOpen = taskRoom === selectedRoom.id;

  return (
    <div className="flex-1 min-w-0 min-h-0 flex flex-col">
      {/* Room header */}
      <header className="px-5 py-3 border-b border-white/70 flex items-start gap-3 shrink-0">
        <span className="mt-0.5 material-symbols-outlined text-[20px] text-indigo-600">
          groups
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-sm font-bold text-slate-800 truncate">
              {selectedRoom.name}
            </h2>
            {!readOnly && needsUser && (
              <span className="px-1.5 py-0.5 rounded-md bg-amber-100 text-amber-700 text-[8.5px] font-bold flex items-center gap-1">
                <span className="material-symbols-outlined text-[11px]">
                  notifications_active
                </span>
                @user · 需要你
              </span>
            )}
            {readOnly && <span className="rounded-md bg-slate-100 px-2 py-0.5 text-xs text-slate-600">已解散</span>}
          </div>
          <div className="mt-1 flex items-center gap-1.5 flex-wrap">
            {selectedRoom.members.map((memberId) => {
              const title = names.get(memberId) || 'Bot';
              const bot = bots.find((item) => item.id === memberId);
              const left = /^[a-z0-9]$/i.test(title);
              return (
                <button
                  key={memberId}
                  type="button"
                  disabled={readOnly || !bot || bot.archived || !bot.ready || bot.taskOnly}
                  className="inline-flex items-center gap-1 pl-0.5 pr-1.5 py-0.5 rounded-full bg-white/75 border border-slate-200 text-[10px] text-slate-700 enabled:hover:border-blue-500"
                  title={bot?.taskOnly ? `${title} · 在群任务中指派` : `提及 ${title}`}
                  onClick={() => {
                    setRoomDraft(
                      `${draft.trimEnd()}${draft.trim() ? ' ' : ''}@「${title}」 `
                    );
                    composerRef.current?.focus();
                  }}
                >
                  <span
                    className={`w-4 h-4 rounded-full bg-gradient-to-br ${botAvatarTone(
                      memberId
                    )} text-white ${left ? 'text-[7px]' : 'text-[6px]'} font-bold flex items-center justify-center`}
                  >
                    {botInitials(title)}
                  </span>
                  {title}
                  {memberId === selectedRoom.leaderId && <span className="font-semibold text-blue-700">主 Agent</span>}
                  {bot?.taskOnly && <span className="text-slate-600">项目任务</span>}
                  {(!bot || bot.archived || !bot.ready) && <span className="text-amber-700">待替换</span>}
                </button>
              );
            })}
          </div>
          <p className="mt-1 truncate text-xs text-slate-600" title={selectedRoom.workspacePath || undefined}>
            {selectedRoom.workspacePath ? `项目 · ${selectedRoom.workspacePath.split('/').pop()}` : '仅讨论'}
            {selectedRoom.round > 0 && ` · 已讨论 ${selectedRoom.round} 轮`}
          </p>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button type="button" aria-pressed={tasksOpen}
            onClick={() => setTaskRoom(tasksOpen ? null : selectedRoom.id)}
            className={`rounded-lg px-3 py-1.5 text-xs font-semibold ${tasksOpen ? 'bg-blue-50 text-blue-700' : 'text-slate-700 hover:bg-slate-100'}`}>
            群任务
          </button>
          <button
            type="button"
            onClick={() => void refresh()}
            disabled={sending}
            className="w-7 h-7 rounded-full bg-white/70 hover:bg-white text-slate-600 border border-slate-200 flex items-center justify-center disabled:opacity-40 cursor-pointer"
            title="刷新群聊"
          >
            <span className="material-symbols-outlined text-[16px]">refresh</span>
          </button>
          {!readOnly && <button type="button" disabled={discussing} onClick={() => setSettingsRoom(selectedRoom.id)}
            className="rounded-lg px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100">
            群设置
          </button>}
        </div>
      </header>

      {/* Escalation and send-result notices */}
      {!readOnly && needsUser && (
        <div className="mx-4 mt-2 flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50/95 px-3 py-2 text-[10px] leading-relaxed text-amber-800 shrink-0">
          <span className="material-symbols-outlined text-[15px] shrink-0">
            notifications_active
          </span>
          <span className="flex-1">
            对话已升级到 <span className="font-mono font-bold">@user</span>
            （成员回复提到 @user，或你的消息使用了 @user），自动轮次已停止。
            发送下一条消息即可继续；在你发言前不会自动续跑。
          </span>
        </div>
      )}

      {!readOnly && discussing && (
        <div className="mx-4 mt-2 flex items-center gap-2 rounded-xl border border-blue-100 bg-blue-50/90 px-3 py-2 text-[10px] text-blue-700 shrink-0">
          <span className="material-symbols-outlined text-[15px] animate-spin">
            progress_activity
          </span>
          <span role="status" className="flex-1">
            {selectedRoom.discussion?.speakerId
              ? `第 ${selectedRoom.discussion.round} 轮 · ${names.get(selectedRoom.discussion.speakerId) || 'Bot'} 正在发言`
              : '成员正在讨论…'}
          </span>
          <button type="button" disabled={stopping || !discussing} className="rounded-lg px-2 py-1 font-semibold hover:bg-white disabled:opacity-50"
            onClick={() => {
              if (!selectedScope) return;
              setStoppingScope(selectedScope);
              void stopRoomDiscussion().finally(() => {
                setStoppingScope((current) => (current === selectedScope ? null : current));
              });
            }}>
            {stopping ? '正在停止…' : '停止讨论'}
          </button>
        </div>
      )}

      {visibleErrors.length > 0 && (
        <div className="mx-4 mt-2 rounded-xl border border-rose-200 bg-rose-50/95 px-3 py-2 text-[10px] leading-relaxed text-rose-700 shrink-0">
          <p className="font-semibold flex items-center gap-1.5">
            <span className="material-symbols-outlined text-[14px]">error</span>
            本轮有 {visibleErrors.length} 名成员未回复
          </p>
          <ul className="mt-1 space-y-0.5">
            {visibleErrors.map((item, index) => (
              <li key={`${item.bot}-${index}`} className="break-words">
                <span className="font-semibold">{names.get(item.bot) || 'Bot'}</span>：
                {displayRoomText(item.error, names)}
              </li>
            ))}
          </ul>
        </div>
      )}

      {tasksOpen ? <RoomTasksPanel key={`${currentProfileId}:${selectedRoom.id}`} profile={currentProfileId}
        room={selectedRoom.id} workspacePath={selectedRoom.workspacePath} readOnly={readOnly} projectRequired={Boolean(selectedRoom.leaderId)} /> : <>
      {planNotes.length > 0 && (
        <div className="mx-4 mt-2 rounded-xl border border-slate-200 bg-white/70 px-3 py-1.5 text-[9px] text-slate-500 shrink-0">
          {displayRoomText(planNotes.join(' · '), names)}
          {lastSend?.plan && (
            <span className="ml-2 text-slate-400">
              计划：{lastSend.plan.responders.length} 名响应者 ·{' '}
              {lastSend.plan.rounds} 轮
            </span>
          )}
        </div>
      )}

      {/* Transcript */}
      <div
        ref={scrollRef}
        role="log" aria-label="群讨论记录"
        onScroll={handleTranscriptScroll}
        className="flex-1 min-h-0 overflow-y-auto no-scrollbar px-5 py-4 space-y-3 select-text"
      >
        {messages.length === 0 ? (
          <div className="h-full min-h-[160px] flex flex-col items-center justify-center text-center gap-1.5">
            <span className="material-symbols-outlined text-[26px] text-slate-300">
              chat_bubble_outline
            </span>
            <p className="text-[11px] text-slate-500">房间还没有消息。</p>
            <p className="text-[9px] text-slate-400 max-w-[380px] leading-relaxed">
              {readOnly ? '这个群没有历史消息。' : '发送消息邀请成员讨论，或点击成员名称定向提问。'}
            </p>
          </div>
        ) : (
          messages.map((message) => (
            <MessageBubble
              key={message.id}
              message={message}
              room={selectedRoom}
              names={names}
            />
          ))
        )}
      </div>

      {/* Composer */}
      {!readOnly ? <footer className="px-4 pb-3 pt-2 border-t border-white/70 shrink-0">
        {sendFailure && (
          <div role="alert" className="mb-1.5 text-[9px] text-rose-500 flex items-start gap-1">
            <span className="material-symbols-outlined text-[12px]">error</span>
            <span className="flex-1 break-words">{sendFailure.message}</span>
          </div>
        )}
        {syncError && (
          <div className="mb-1.5 text-[9px] text-rose-500 flex items-center gap-1">
            <span className="material-symbols-outlined text-[12px]">sync_problem</span>
            <span className="flex-1 break-words">{syncError}</span>
          </div>
        )}
        <div className="rounded-2xl border border-slate-200/90 bg-white/85 backdrop-blur-xl shadow-sm focus-within:border-blue-300 focus-within:ring-2 focus-within:ring-blue-500/10 transition-colors">
          <textarea
            ref={composerRef}
            aria-label="群聊消息"
            value={draft}
            onChange={(event) => setRoomDraft(event.target.value)}
            onKeyDown={handleComposerKeyDown}
            rows={2}
            maxLength={MAX_MESSAGE_CHARS}
            placeholder="发消息给群聊… 点击成员名称可定向提问"
            className="w-full bg-transparent px-3.5 pt-2.5 pb-1 text-[11px] text-slate-700 placeholder-slate-400 outline-none resize-none"
          />
          <div className="px-3 pb-2 flex items-center gap-2">
            <span
              className={`text-[9px] font-mono ${
                draft.length > MAX_MESSAGE_CHARS * 0.9
                  ? 'text-amber-600'
                  : 'text-slate-400'
              }`}
            >
              {draft.length}/{MAX_MESSAGE_CHARS}
            </span>
            <span className="text-[8.5px] text-slate-400">
              房间消息 {messages.length}/{MAX_MESSAGES_PER_ROOM}
            </span>
            {!readOnly && needsUser && (
              <span className="text-[8.5px] text-amber-600 font-semibold">
                等待你的回复（不会自动续跑）
              </span>
            )}
            <button
              type="button"
              onClick={submitMessage}
              disabled={discussing || !draft.trim()}
              className="ml-auto flex items-center gap-1 px-3 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-[10px] font-semibold shadow-sm disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
            >
              <span
                className={`material-symbols-outlined text-[15px] ${
                  discussing ? 'animate-spin' : ''
                }`}
              >
                {discussing ? 'progress_activity' : 'send'}
              </span>
              {discussing ? '讨论中…' : '发送'}
            </button>
          </div>
        </div>
      </footer> : <p className="border-t border-slate-200 px-5 py-3 text-sm text-slate-600">此群已解散，可以查看历史消息和群任务。</p>}
      </>}
    </div>
  );
};

export default GroupChat;
