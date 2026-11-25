import { InlineApproval } from '../approval/InlineApproval';
import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { MarkdownContent } from '../chat/ChatContainer';
import { resolveAnswerDisplayPreferences } from '../chat/answerDisplay';
import { useBotsStore } from '../../store/useBotsStore';
import { botAvatarTone, botInitials, canonicalBotChatId, type Bot } from '../../lib/bots';
import { imageUrl } from '../../lib/capabilities';
import { GeneratedImageView } from '../workspace/GeneratedImageView';
import { openBotProfileSettings, useBotDirectChat } from '../../store/useBotDirectChat';
import { useUIStore } from '../../store/useUIStore';
import { BotDeleteConfirmation } from './BotDeleteConfirmation';
import { BotProjectPicker } from './BotProjectPicker';

function BotProjectEditor({ bot, close }: { bot: Bot; close: () => void }) {
  const setWorkspace = useBotsStore((state) => state.setBotWorkspace);
  const [directory, setDirectory] = useState(bot.workspacePath ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError('');
    try {
      await setWorkspace(bot.id, directory || null);
      close();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '无法保存 Bot 项目。');
      setSaving(false);
    }
  }

  return (
    <form onSubmit={(event) => void save(event)} className="mx-4 mt-2 shrink-0 space-y-3 rounded-xl border border-slate-200 bg-white/80 p-3">
      <BotProjectPicker label="Bot 项目" value={directory} onChange={setDirectory} unboundLabel="独立会话目录" disabled={saving} />
      {error && <p role="alert" className="text-xs text-rose-700">{error}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" onClick={close} disabled={saving} className="rounded-lg px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50">取消</button>
        <button disabled={saving} className="rounded-lg bg-blue-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50">
          {saving ? '保存中…' : '保存项目'}
        </button>
      </div>
    </form>
  );
}

export const BotChat: React.FC = () => {
  const bots = useBotsStore((s) => s.bots);
  const selectedBotId = useBotsStore((s) => s.selectedBotId);
  const bot = bots.find((item) => item.id === selectedBotId) || null;
  const missingSourceProfile = bot?.ready === false && bot.source.kind === 'profile';
  const { messages, status, error, profileMissing, draft, setDraft, send, stop, reload } =
    useBotDirectChat(bot && !bot.archived && !missingSourceProfile ? bot.id : null);
  // Direct chat transcripts carry one user/assistant sequence, so each bot
  // reply has a reliable owning user turn. No prompt is shared across turns.
  const answerDisplayPreferences = useMemo(
    () => resolveAnswerDisplayPreferences(messages),
    [messages]
  );
  const [deleting, setDeleting] = useState(false);
  const [projectOpen, setProjectOpen] = useState(false);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stick = useRef(true);
  const composing = useRef(false);
  const compositionEndedAt = useRef(0);
  const previousBotId = useRef(selectedBotId);
  const unavailableProfile = missingSourceProfile || profileMissing;
  const loading = !unavailableProfile && status === 'loading';
  const busy = status === 'queued' || status === 'running' || status === 'cancelling';
  const stopping = status === 'cancelling';
  const canSend = Boolean(bot?.ready) && !unavailableProfile && !loading && !busy && !deleting && !projectOpen && draft.trim().length > 0;
  const canRunProject = canSend && Boolean(bot?.workspacePath) && bot?.source.kind === 'external';

  // Follow new output only while the reader is already at the bottom.
  useLayoutEffect(() => {
    if (previousBotId.current !== selectedBotId) {
      previousBotId.current = selectedBotId;
      stick.current = true;
      setDeleting(false);
      setProjectOpen(false);
    }
    const el = scrollRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [selectedBotId, messages, status]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
  };
  const handleSend = (projectTask = false) => {
    if (busy) return;
    if (projectTask ? canRunProject : canSend && !bot?.taskOnly) void send(bot?.workspacePath ?? null, projectTask);
  };
  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter' || e.shiftKey || bot?.taskOnly) return;
    // WebKit can emit compositionend just before the confirming Enter.
    if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229 ||
        Date.now() - compositionEndedAt.current < 50) return;
    e.preventDefault();
    handleSend();
  };

  if (!bot) {
    return (
      <div className="flex-1 min-w-0 flex items-center justify-center p-8 text-[11px] text-slate-400">
        选择左侧 Bot 查看其专属对话。
      </div>
    );
  }

  const initials = botInitials(bot.title || bot.id);
  const avatar = `bg-gradient-to-br ${botAvatarTone(bot.id)}`;
  const source = bot.source;
  const model = source.kind === 'profile' ? (bot.model || 'Profile 默认') + ' · ' + source.profileId : '本机 Agent · ' + source.agentId;
  const unavailable = unavailableProfile
    ? `关联的 Profile「${bot.storageProfileId}」已不存在。`
    : !bot.ready && source.kind === 'external'
      ? `外部 Agent「${source.agentId}」不可用，请检查设置中的连接。`
      : null;

  return (
    <div className="flex-1 min-w-0 min-h-0 flex flex-col">
      <header className="h-12 px-4 border-b border-slate-200/60 bg-white/40 flex items-center gap-2.5 shrink-0">
        <span aria-hidden="true" className={`w-8 h-8 shrink-0 rounded-xl ${avatar} text-white text-[11px] font-bold flex items-center justify-center shadow-sm`}>{initials}</span>
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-semibold text-slate-800">{bot.title}</h2>
          <p className="truncate text-xs text-slate-600">{model}</p>
        </div>
        {(loading || busy) && (
          <span className="shrink-0 flex items-center gap-1 text-xs font-semibold text-blue-700" role="status">
            <span aria-hidden="true" className="material-symbols-outlined text-[13px] animate-spin">progress_activity</span>
            {loading ? '加载中' : status === 'queued' ? '排队中' : stopping ? '正在停止' : '回复中'}
          </span>
        )}
        {bot.ready && !unavailableProfile && (
          <button type="button" aria-label="选择 Bot 项目" aria-expanded={projectOpen} title={bot.workspacePath}
            onClick={() => setProjectOpen(!projectOpen)} disabled={busy || deleting}
            className="max-w-[40%] truncate rounded-lg px-2 py-1 text-xs font-semibold text-slate-700 hover:bg-white disabled:opacity-40">
            {bot.workspacePath ? `项目 · ${bot.workspacePath.split(/[\\/]/).pop()}` : '选择项目'}
          </button>
        )}
        <button type="button" onClick={() => {
          if (source.kind === 'profile' && !unavailableProfile) openBotProfileSettings(source.profileId);
          else {
            const ui = useUIStore.getState();
            ui.setSettingsActiveTab('tab-bots');
            ui.setSettingsOpen(true);
          }
        }} title="设置" aria-label={`打开 ${bot.title} 的设置`} className="w-7 h-7 shrink-0 rounded-lg text-slate-500 hover:text-slate-700 hover:bg-white/80 flex items-center justify-center transition-colors cursor-pointer">
          <span aria-hidden="true" className="material-symbols-outlined text-[16px]">settings</span>
        </button>
        {!bot.isDefault && !bot.archived && (
          <button type="button" onClick={() => setDeleting(true)} disabled={busy || deleting || projectOpen}
            className="shrink-0 rounded-lg px-2 py-1 text-xs font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-40">
            删除 Bot
          </button>
        )}
      </header>

      {projectOpen && <BotProjectEditor key={bot.id} bot={bot} close={() => setProjectOpen(false)} />}
      {unavailable && (
        <div role="status" className="mx-4 mt-2 flex shrink-0 flex-wrap items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          <span className="min-w-0 flex-1 break-words">{unavailable}</span>
          {profileMissing && (
            <button type="button" onClick={reload} className="shrink-0 rounded-lg px-2 py-1 font-semibold hover:bg-white">
              重新检查
            </button>
          )}
        </div>
      )}
      {deleting && !bot.isDefault && !bot.archived && (
        <div className="mx-4 mt-2 shrink-0">
          <BotDeleteConfirmation key={bot.id} bot={bot} onCancel={() => setDeleting(false)} onDeleted={() => setDeleting(false)} />
        </div>
      )}
      {error && !unavailableProfile && (
        <div role="alert" className="mx-4 mt-2 flex shrink-0 items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
          <span className="min-w-0 flex-1 break-words">{error}</span>
          <button type="button" onClick={reload} className="shrink-0 rounded-lg px-2 py-1 font-semibold hover:bg-white">
            重新载入
          </button>
        </div>
      )}

      {!unavailableProfile && <div ref={scrollRef} onScroll={onScroll} role="log" aria-live="polite" aria-busy={loading} aria-label={`与 ${bot.title} 的对话`} className="flex-1 min-h-0 overflow-y-auto no-scrollbar select-text">
        <div className="max-w-3xl mx-auto px-4 py-4 space-y-3">
          {messages.length === 0 && !error && !unavailable && (
            <div className="flex flex-col items-center justify-center gap-2 py-14 text-center text-slate-400">
              <span className={`material-symbols-outlined text-[28px] text-slate-300 ${loading ? 'animate-spin' : ''}`}>
                {loading ? 'progress_activity' : 'forum'}
              </span>
              <p className="text-sm font-semibold text-slate-700">
                {loading ? '正在加载对话…' : `开始与 ${bot.title} 对话`}
              </p>
            </div>
          )}
          {messages.map((message, index) => message.role === 'user' ? (
            <div key={message.id} className="flex justify-end">
              <div className="max-w-[85%] rounded-2xl rounded-br-md bg-blue-600 px-3.5 py-2 text-sm leading-relaxed text-white whitespace-pre-wrap break-words shadow-sm">
                {message.content || '…'}
              </div>
            </div>
          ) : (
            <div key={message.id} className="flex items-start gap-2">
              <span aria-hidden="true" className={`mt-1 w-7 h-7 shrink-0 rounded-lg ${avatar} text-white text-[9px] font-bold flex items-center justify-center shadow-sm`}>{initials}</span>
              <div className="min-w-0 flex-1 rounded-2xl rounded-tl-md border border-slate-200/80 bg-white/85 px-3.5 py-2 shadow-sm overflow-hidden">
                {message.content && (
                  <MarkdownContent
                    content={message.content}
                    isStreaming={status === 'running' && index === messages.length - 1}
                    preferProse={
                      answerDisplayPreferences.get(message.id)?.preferProse ?? false
                    }
                  />
                )}
                {selectedBotId && message.artifacts?.map((artifact) => artifact.imageId ? (
                  <GeneratedImageView key={artifact.imageId} label={artifact.name}
                    src={imageUrl({ profileId: bot.storageProfileId, sessionId: canonicalBotChatId(selectedBotId) }, artifact.imageId)} />
                ) : null)}
                {!message.content && !message.artifacts?.length && (
                  <span className="text-[11px] text-slate-400">…</span>
                )}
              </div>
            </div>
          ))}

        </div>
      </div>}

      {!unavailableProfile && <footer className="shrink-0 border-t border-slate-200/60 bg-white/30 px-4 py-2.5">
        <div className="max-w-3xl mx-auto"><InlineApproval sessionId={canonicalBotChatId(bot.id)} /></div>
        <form onSubmit={(e) => { e.preventDefault(); handleSend(bot.taskOnly); }} className="max-w-3xl mx-auto">
          <div className="flex items-end gap-2 rounded-2xl border border-slate-200/90 bg-white/85 backdrop-blur-xl px-3 py-2 shadow-sm focus-within:border-blue-300 focus-within:ring-2 focus-within:ring-blue-500/10 transition-colors">
            <textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={handleKeyDown}
              onCompositionStart={() => { composing.current = true; }}
              onCompositionEnd={() => {
                composing.current = false;
                compositionEndedAt.current = Date.now();
              }}
              rows={1}
              maxLength={source.kind === 'external' ? 7500 : undefined}
              disabled={loading || !bot.ready || deleting || projectOpen}
              placeholder={loading ? '正在加载对话…' : !bot.ready ? '请在设置中检查 Bot 的来源' :
                bot.taskOnly ? (bot.workspacePath ? '输入项目任务…' : '先选择项目文件夹，再提交任务') : `发消息给 ${bot.title}…`}
              aria-label={`发消息给 ${bot.title}`}
              className="min-w-0 flex-1 max-h-28 resize-none bg-transparent py-0.5 text-sm leading-5 text-slate-700 placeholder-slate-400 outline-none select-text disabled:opacity-50"
            />
            {busy ? (
              <button type="button" onClick={stop} disabled={stopping} title={stopping ? '正在停止' : '停止生成'} aria-label={stopping ? '正在停止' : '停止生成'} className="shrink-0 flex items-center gap-1 px-2 py-1 rounded-xl bg-rose-50 text-rose-600 border border-rose-200 hover:bg-rose-100 disabled:opacity-50 disabled:cursor-not-allowed text-[10px] font-semibold cursor-pointer">
                <span aria-hidden="true" className={`material-symbols-outlined text-[14px] ${stopping ? 'animate-spin' : ''}`}>{stopping ? 'progress_activity' : 'stop_circle'}</span>{stopping ? '停止中' : '停止'}
              </button>
            ) : (
              <>
                {source.kind === 'external' && (bot.taskOnly || bot.workspacePath) && (
                  <button type={bot.taskOnly ? 'submit' : 'button'} disabled={!canRunProject}
                    onClick={bot.taskOnly ? undefined : () => handleSend(true)}
                    className="shrink-0 rounded-lg bg-indigo-600 px-2.5 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-40">
                    执行项目任务
                  </button>
                )}
                {!bot.taskOnly && <button type="submit" disabled={!canSend} title="发送 (Enter)" aria-label="发送" className="shrink-0 w-8 h-8 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white flex items-center justify-center disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer">
                  <span aria-hidden="true" className="material-symbols-outlined text-[16px]">send</span>
                </button>}
              </>
            )}
          </div>
        </form>
      </footer>}
    </div>
  );
};

export default BotChat;
