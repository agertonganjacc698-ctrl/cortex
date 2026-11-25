import React, { useEffect } from 'react';
import { useUIStore } from '../../store/useUIStore';
import { useBotsStore } from '../../store/useBotsStore';
import { useProfileStore } from '../../store/useProfileStore';
import { BotsRoster } from './BotsRoster';
import { BotChat } from './BotChat';
import { GroupChat } from './GroupChat';

/**
 * First-class Bots destination. It renders directly in the center workspace
 * column; the conversation workspace stays mounted behind it (see App), so
 * drafts, streams and the right-hand work panel are not interrupted.
 */
export const BotsPage: React.FC = () => {
  const setBotsOpen = useUIStore((state) => state.setBotsOpen);
  // The Bots store uses modalOpen as the lifetime flag for loading and room
  // polling. Mounting this page is equivalent to opening the former modal.
  const setModalOpen = useBotsStore((state) => state.setModalOpen);
  const loading = useBotsStore((state) => state.loading);
  const bots = useBotsStore((state) => state.bots);
  const rooms = useBotsStore((state) => state.rooms);
  const selectedBotId = useBotsStore((state) => state.selectedBotId);
  const selectedRoomId = useBotsStore((state) => state.selectedRoomId);
  const roomCreateOpen = useBotsStore((state) => state.roomCreateOpen);
  const error = useBotsStore((state) => state.error);
  const clearError = useBotsStore((state) => state.clearError);
  const refresh = useBotsStore((state) => state.refresh);

  const currentProfileId = useProfileStore((state) => state.currentProfileId);
  const profiles = useProfileStore((state) => state.profiles);

  useEffect(() => {
    setModalOpen(true);
    return () => setModalOpen(false);
  }, [setModalOpen]);

  // Escape returns to the previously active conversation, like the old modal.
  // Nested create dialogs own their own Escape handling.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // A dialog layered above the page owns Escape; it must not also navigate
      // away from Bots underneath it.
      const ui = useUIStore.getState();
      if (
        ui.isSettingsOpen ||
        ui.isProfileOpen ||
        ui.isKanbanOpen ||
        ui.isTasksOpen ||
        ui.isRedTeamOpen
      ) {
        return;
      }
      if (document.querySelector('[data-bots-modal-child-dialog="true"]')) {
        return;
      }
      const state = useBotsStore.getState();
      if (state.roomCreateOpen) {
        state.cancelCreateRoom();
        const first = state.bots.find((bot) => !bot.archived);
        if (first) state.selectBot(first.id);
        return;
      }
      setBotsOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [setBotsOpen]);

  const profileLabel =
    profiles.find((profile) => profile.id === currentProfileId)?.description ||
    '';

  return (
    <section
      aria-labelledby="bots-page-title"
      className="flex-1 min-h-0 flex flex-col font-body select-none text-slate-700"
    >
      <header className="h-11 px-5 border-b border-slate-200/60 bg-white/50 flex items-center gap-2.5 shrink-0">
        <span className="material-symbols-outlined text-[20px] text-blue-600 shrink-0">
          smart_toy
        </span>
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <h1
            id="bots-page-title"
            className="text-sm font-bold text-slate-800 tracking-tight shrink-0"
          >
            Cortex Bots
          </h1>
          <span className="shrink-0 text-[9px] font-semibold uppercase tracking-wider text-slate-400">
            Bot Mode
          </span>
          <p className="min-w-0 truncate text-[10px] text-slate-500">
            群聊归属 · 
            <span className="font-semibold text-slate-600">{currentProfileId}</span>
            {profileLabel && (
              <span className="text-slate-400"> · {profileLabel}</span>
            )}
            <span className="text-slate-400">
              {' '}
              · {bots.filter((bot) => !bot.archived).length} 个 Bot · {rooms.filter((room) => !room.dissolvedAt).length} 个群聊
            </span>
          </p>
        </div>

        <div className="ml-auto flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => void refresh()}
            disabled={loading}
            className="h-8 px-2.5 rounded-xl bg-white/70 hover:bg-white text-slate-600 border border-slate-200 flex items-center gap-1 text-[10px] font-semibold disabled:opacity-40 cursor-pointer"
            title="刷新 Bot 与群聊列表"
          >
            <span
              className={`material-symbols-outlined text-[15px] ${
                loading ? 'animate-spin' : ''
              }`}
            >
              refresh
            </span>
            刷新
          </button>
        </div>
      </header>

      {error && (
        <div className="mx-4 mt-2 flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50/95 px-3 py-2 text-[10.5px] leading-relaxed text-rose-700 shrink-0">
          <span className="material-symbols-outlined text-[15px] shrink-0">
            error
          </span>
          <span className="flex-1 break-words">{error}</span>
          <button
            type="button"
            onClick={() => void refresh()}
            className="px-2 py-0.5 rounded-md bg-white border border-rose-200 text-rose-600 text-[9px] font-semibold shrink-0 cursor-pointer"
          >
            重试
          </button>
          <button
            type="button"
            onClick={clearError}
            className="text-rose-400 hover:text-rose-600 shrink-0 cursor-pointer"
            title="关闭错误"
          >
            <span className="material-symbols-outlined text-[14px]">close</span>
          </button>
        </div>
      )}

      {loading && bots.length === 0 && (
        <div className="mx-4 mt-2 rounded-xl border border-blue-100 bg-blue-50/90 px-3 py-2 text-[10.5px] text-blue-700 flex items-center gap-2 shrink-0">
          <span className="material-symbols-outlined text-[15px] animate-spin">
            progress_activity
          </span>
          正在加载 Bot 和群聊…
        </div>
      )}

      <div className="flex-1 min-h-0 flex">
        <BotsRoster />

        <div className="flex-1 min-w-0 min-h-0 flex flex-col bg-white/25">
          {roomCreateOpen || selectedRoomId ? (
            <GroupChat />
          ) : selectedBotId ? (
            <BotChat />
          ) : (
            <div className="flex-1 min-w-0 flex flex-col items-center justify-center p-8 text-center gap-2">
              <span className="material-symbols-outlined text-[30px] text-slate-300">
                smart_toy
              </span>
              <p className="text-[12px] font-semibold text-slate-600">
                {bots.length === 0 ? '暂无可用 Bot' : '选择一个 Bot 或群聊'}
              </p>
              <p className="max-w-[380px] text-[10px] leading-relaxed text-slate-400">
                从左侧新建一个 Bot，选择它使用的 Cortex Profile 或本机 Agent。
              </p>
            </div>
          )}
        </div>
      </div>

    </section>
  );
};

export default BotsPage;
