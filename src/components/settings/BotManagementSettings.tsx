import React, { useEffect, useMemo, useState } from 'react';
import { useBotsStore } from '../../store/useBotsStore';
import { useUIStore } from '../../store/useUIStore';
import { listConnections, type AgentConnection } from '../../lib/capabilities';
import { workbenchError } from '../../lib/workbench';
import { BotDeleteConfirmation } from '../bots/BotDeleteConfirmation';
import {
  botAvatarTone,
  botInitials,
  updateBot as updateBotRequest,
  type Bot,
  type UpdateBotInput,
} from '../../lib/bots';

type BotStatus = 'enabled' | 'archived' | 'unavailable';
type ManagedBotView = Bot & { status: BotStatus };

const compactInput =
  'w-full rounded-lg border border-slate-200 bg-white/80 px-2.5 py-1.5 text-[11px] text-slate-700 outline-none focus:ring-2 focus:ring-blue-500/30';

const statusStyles: Record<BotStatus, string> = {
  enabled: 'border-emerald-200 bg-emerald-50 text-emerald-700',
  archived: 'border-amber-200 bg-amber-50 text-amber-700',
  unavailable: 'border-rose-200 bg-rose-50 text-rose-700',
};

const statusLabels: Record<BotStatus, string> = {
  enabled: '已启用',
  archived: '已删除',
  unavailable: '不可用',
};

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error) return error;
  return '更新 Bot 失败，请检查 Cortex Core 与 Bot 依赖。';
}

export const BotManagementSettings: React.FC = () => {
  const bots = useBotsStore((state) => state.bots);
  const botsLoading = useBotsStore((state) => state.botsLoading);
  const refresh = useBotsStore((state) => state.refresh);

  const [connections, setConnections] = useState<AgentConnection[]>([]);
  const [connectionsReady, setConnectionsReady] = useState(false);
  const [connectionError, setConnectionError] = useState('');
  const [filter, setFilter] = useState<'all' | BotStatus>('all');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftRolePrompt, setDraftRolePrompt] = useState('');
  const [busyKey, setBusyKey] = useState('');
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const controller = new AbortController();
    listConnections(controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        setConnections(Array.isArray(data.connections) ? data.connections : []);
        setConnectionError('');
        setConnectionsReady(true);
      })
      .catch((reason) => {
        if (controller.signal.aborted) return;
        setConnectionError(workbenchError(reason));
      });
    return () => controller.abort();
  }, []);

  const connectionById = useMemo(
    () => new Map(connections.map((connection) => [connection.id, connection])),
    [connections]
  );

  const managedBots = useMemo<ManagedBotView[]>(() => {
    return bots.map((bot) => {
      let status: BotStatus = 'enabled';
      if (bot.archived === true) {
        status = 'archived';
      } else if (
        bot.ready === false ||
        (bot.source.kind === 'external' &&
          connectionsReady &&
          !connectionById.has(bot.source.agentId))
      ) {
        status = 'unavailable';
      }
      return { ...bot, status };
    });
  }, [bots, connectionById, connectionsReady]);

  const counts = useMemo(() => {
    const next = { all: 0, enabled: 0, archived: 0, unavailable: 0 };
    for (const bot of managedBots) next[bot.status] += 1;
    next.all = next.enabled + next.unavailable;
    return next;
  }, [managedBots]);

  const visibleBots = useMemo(
    () =>
      filter === 'all'
        ? managedBots.filter((bot) => !bot.archived)
        : managedBots.filter((bot) => bot.status === filter),
    [filter, managedBots]
  );

  const filters: Array<{ id: 'all' | BotStatus; label: string }> = [
    { id: 'all', label: '当前' },
    { id: 'enabled', label: '已启用' },
    { id: 'archived', label: '已删除' },
    { id: 'unavailable', label: '不可用' },
  ];

  async function patchBot(id: string, input: UpdateBotInput) {
    await updateBotRequest(id, input);
    // Re-read the authoritative list so archived filtering and source/ready
    // status are never inferred from an optimistic local patch.
    await useBotsStore.getState().refresh();
  }

  async function runBotAction(
    id: string,
    action: 'restore' | 'save',
    input: UpdateBotInput,
    success: string
  ) {
    const key = `${action}:${id}`;
    setBusyKey(key);
    setError('');
    setFeedback('');
    try {
      await patchBot(id, input);
      if (action === 'save') setEditingId(null);
      setFeedback(success);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusyKey('');
    }
  }

  function beginEdit(bot: ManagedBotView) {
    setEditingId(bot.id);
    setDraftTitle(bot.title);
    setDraftRolePrompt(bot.rolePrompt);
    setError('');
    setFeedback('');
  }

  function cancelEdit() {
    if (busyKey) return;
    setEditingId(null);
    setDraftTitle('');
    setDraftRolePrompt('');
  }

  function saveEdit(event: React.FormEvent, bot: ManagedBotView) {
    event.preventDefault();
    if (busyKey) return;
    const title = draftTitle.trim();
    if (!title) {
      setError('Bot 名称不能为空。');
      return;
    }
    void runBotAction(
      bot.id,
      'save',
      { title, rolePrompt: draftRolePrompt.trim() },
      `已保存「${title}」的名称与角色提示词。`
    );
  }

  function openCreateBot() {
    const ui = useUIStore.getState();
    ui.setBotsOpen(true);
    ui.setSettingsOpen(false);
  }

  function openExternalAgentSettings() {
    useUIStore.getState().setSettingsActiveTab('tab-external-agents');
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h4 className="text-xs font-bold text-slate-800">Bot 管理</h4>
          <p className="mt-0.5 text-[10px] leading-relaxed text-slate-500">
            管理 Bot 的来源状态、名称与角色提示词。
          </p>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => void refresh()}
            disabled={botsLoading}
            className="h-7 px-2.5 rounded-lg bg-white/70 hover:bg-white border border-slate-200 text-slate-600 text-[10px] font-semibold disabled:opacity-40 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30"
          >
            {botsLoading ? '刷新中…' : '刷新'}
          </button>
          <button
            type="button"
            onClick={openCreateBot}
            className="h-7 px-2.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-[10px] font-semibold cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30"
            title="关闭设置并前往 Bots 页面新建 Bot"
          >
            前往新建
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1" role="group" aria-label="筛选 Bot 状态">
        {filters.map((item) => (
          <button
            key={item.id}
            type="button"
            aria-pressed={filter === item.id}
            onClick={() => { setFilter(item.id); setDeletingId(null); }}
            className={`px-2.5 py-1 rounded-lg border text-[10px] font-semibold cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 ${
              filter === item.id
                ? 'bg-slate-700 border-slate-700 text-white'
                : 'bg-white/60 border-slate-200 text-slate-600 hover:bg-white'
            }`}
          >
            {item.label} {counts[item.id]}
          </button>
        ))}
      </div>

      {connectionError && (
        <div
          role="status"
          className="rounded-xl border border-amber-200 bg-amber-50/85 px-3 py-2 text-[10px] leading-relaxed text-amber-800 break-words"
        >
          读取外部 Agent 连接失败：{connectionError}
          <span className="block mt-0.5 text-amber-700/80">
            Bot 列表仍可管理；外部来源的可用性会以服务端 ready 状态为准。
          </span>
        </div>
      )}

      {feedback && (
        <p role="status" className="text-[10px] text-emerald-700">
          {feedback}
        </p>
      )}
      {error && (
        <p role="alert" className="text-[10px] leading-relaxed text-rose-700 whitespace-pre-wrap break-words">
          {error}
        </p>
      )}

      {botsLoading && bots.length === 0 ? (
        <div className="rounded-2xl border border-blue-100 bg-blue-50/80 px-3 py-2.5 text-[10px] text-blue-700 flex items-center gap-2">
          <span className="material-symbols-outlined text-[15px] animate-spin">
            progress_activity
          </span>
          正在加载 Bot 列表…
        </div>
      ) : visibleBots.length === 0 ? (
        <div className="rounded-2xl border border-slate-200 bg-white/60 px-4 py-6 text-center">
          <span className="material-symbols-outlined text-[24px] text-slate-300">
            smart_toy
          </span>
          <p className="mt-1 text-[11px] font-semibold text-slate-600">
            {managedBots.length === 0 ? '还没有 Bot' : '该状态下没有 Bot'}
          </p>
          <p className="mt-0.5 text-[9.5px] leading-relaxed text-slate-400">
            {managedBots.length === 0
              ? '前往 Bots 页面，从已有 Profile 或已登记的外部 Agent 创建。'
              : '切换上方筛选，或刷新列表。'}
          </p>
          {managedBots.length === 0 && (
            <button
              type="button"
              onClick={openCreateBot}
              className="mt-2 px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-[10px] font-semibold cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30"
            >
              前往 Bots 页面
            </button>
          )}
        </div>
      ) : (
        <div className="space-y-2">
          {visibleBots.map((bot) => {
            const sourceLabel =
              bot.source.kind === 'profile'
                ? `Profile · ${bot.source.profileId}`
                : `外部 Agent · ${
                    connectionById.get(bot.source.agentId)?.name ||
                    bot.source.agentId
                  }`;
            const sourceIcon =
              bot.source.kind === 'profile' ? 'account_circle' : 'hub';
            const editing = editingId === bot.id;
            const isBusy = busyKey.endsWith(`:${bot.id}`);

            return (
              <article
                key={bot.id}
                className="rounded-2xl border border-white/90 bg-white/60 p-3 shadow-2xs"
              >
                <div className="flex items-start gap-2.5">
                  <span
                    className={`w-8 h-8 shrink-0 rounded-xl bg-gradient-to-br ${botAvatarTone(
                      bot.id
                    )} text-white text-[11px] font-bold flex items-center justify-center shadow-sm`}
                    aria-hidden="true"
                  >
                    {botInitials(bot.title || bot.id)}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <h5 className="text-[11px] font-semibold text-slate-800 truncate">
                        {bot.title}
                      </h5>
                      {bot.isDefault && (
                        <span className="px-1.5 py-0.5 rounded-md bg-slate-700 text-white text-[8px] font-bold uppercase tracking-wide">
                          default
                        </span>
                      )}
                      <span
                        className={`px-1.5 py-0.5 rounded-md border text-[8px] font-bold ${statusStyles[bot.status]}`}
                      >
                        {statusLabels[bot.status]}
                      </span>
                    </div>
                    <p className="mt-0.5 text-[9px] font-mono text-slate-400 truncate">
                      {bot.id}
                    </p>
                    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[9px] text-slate-500">
                      <span className="inline-flex items-center gap-0.5 min-w-0">
                        <span className="material-symbols-outlined text-[12px] text-slate-400">
                          {sourceIcon}
                        </span>
                        <span className="truncate">{sourceLabel}</span>
                      </span>
                      {bot.storageProfileId && (
                        <span className="text-slate-400">
                          存储 Profile：{bot.storageProfileId}
                        </span>
                      )}
                      <span className="text-slate-300">来源创建后不可更改</span>
                    </div>
                    {bot.status === 'unavailable' &&
                      bot.source.kind === 'external' &&
                      connectionsReady &&
                      !connectionById.has(bot.source.agentId) && (
                        <p className="mt-1 text-[9px] leading-relaxed text-rose-600">
                          该外部 Agent 已不在登记列表中。
                          <button
                            type="button"
                            onClick={openExternalAgentSettings}
                            className="ml-1 font-semibold underline underline-offset-2 hover:text-rose-700 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400/30"
                          >
                            检查外部 Agent 设置
                          </button>
                        </p>
                      )}
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => (editing ? cancelEdit() : beginEdit(bot))}
                      disabled={Boolean(busyKey || deletingId)}
                      aria-expanded={editing}
                      aria-controls={`bot-config-${bot.id}`}
                      className="px-2 py-1 rounded-lg text-[9px] font-semibold text-slate-600 hover:bg-white border border-slate-200 disabled:opacity-40 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30"
                    >
                      {editing ? '收起' : '配置'}
                    </button>
                    {bot.status === 'archived' ? (
                      <button
                        type="button"
                        onClick={() =>
                          void runBotAction(
                            bot.id,
                            'restore',
                            { archived: false },
                            `已恢复 Bot「${bot.title}」。`
                          )
                        }
                        disabled={Boolean(busyKey || deletingId)}
                        className="px-2 py-1 rounded-lg text-[9px] font-semibold text-emerald-700 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 disabled:opacity-40 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/30"
                      >
                        {isBusy ? '恢复中…' : '恢复'}
                      </button>
                    ) : !bot.isDefault && (
                      <button
                        type="button"
                        onClick={() => { setDeletingId(bot.id); setEditingId(null); setError(''); setFeedback(''); }}
                        disabled={Boolean(busyKey || deletingId)}
                        aria-label={`删除 Bot ${bot.title}`}
                        className="px-2 py-1 rounded-lg text-[9px] font-semibold text-rose-700 hover:bg-rose-50 border border-rose-200 disabled:opacity-40 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500/30"
                      >
                        删除
                      </button>
                    )}
                  </div>
                </div>

                {deletingId === bot.id && !bot.archived && (
                  <div className="mt-3">
                    <BotDeleteConfirmation bot={bot} onCancel={() => setDeletingId(null)} onDeleted={() => {
                      setDeletingId(null);
                      setFeedback(`已删除 Bot「${bot.title}」。`);
                    }} />
                  </div>
                )}

                {editing && (
                  <form
                    id={`bot-config-${bot.id}`}
                    onSubmit={(event) => saveEdit(event, bot)}
                    className="mt-3 pt-3 border-t border-slate-200/80 space-y-2.5"
                  >
                    <label className="grid gap-1 text-[10px] font-semibold text-slate-500">
                      名称
                      <input
                        value={draftTitle}
                        onChange={(event) => setDraftTitle(event.target.value)}
                        required
                        maxLength={80}
                        className={compactInput}
                        autoFocus
                      />
                    </label>
                    <label className="grid gap-1 text-[10px] font-semibold text-slate-500">
                      角色提示词
                      <textarea
                        value={draftRolePrompt}
                        onChange={(event) => setDraftRolePrompt(event.target.value)}
                        rows={4}
                        placeholder="留空表示不附加角色提示词。"
                        className={`${compactInput} resize-y`}
                      />
                    </label>
                    <div className="flex items-center justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={cancelEdit}
                        disabled={Boolean(busyKey)}
                        className="px-2.5 py-1 rounded-lg text-[9px] font-semibold text-slate-500 hover:bg-white disabled:opacity-40 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30"
                      >
                        取消
                      </button>
                      <button
                        type="submit"
                        disabled={Boolean(busyKey)}
                        className="px-3 py-1 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-[9px] font-semibold disabled:opacity-40 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30"
                      >
                        {busyKey === `save:${bot.id}` ? '保存中…' : '保存修改'}
                      </button>
                    </div>
                  </form>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default BotManagementSettings;
