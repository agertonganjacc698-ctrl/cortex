import React, { useState } from 'react';
import { useBotsStore } from '../../store/useBotsStore';
import { useProfileStore } from '../../store/useProfileStore';
import { CreateBotDialog } from './CreateBotDialog';
import {
  ROOM_MIN_MEMBERS,
  botAvatarTone,
  botInitials,
  displayRoomText,
  roomMemberNames,
  roomNeedsUser,
} from '../../lib/bots';
import type { Bot, BotRoom } from '../../lib/bots';

function roomPreview(room: BotRoom, bots: Bot[]): string {
  const last = room.messages[room.messages.length - 1];
  if (!last) return '暂无消息';
  const names = roomMemberNames(room, bots);
  const text = displayRoomText(last.text, names).replace(/\s+/g, ' ').trim();
  const clipped = text.length > 64 ? `${text.slice(0, 64)}…` : text;
  const speaker = names.get(last.author) || (last.role === 'user' ? '你' : '系统');
  return `${speaker}: ${clipped}`;
}

const BotRow: React.FC<{
  bot: Bot;
  selected: boolean;
  onSelect: () => void;
}> = ({ bot, selected, onSelect }) => (
  <button
    type="button"
    onClick={onSelect}
    title={`${bot.title} · ${bot.id}`}
    className={`w-full flex items-start gap-2.5 px-2.5 py-2 rounded-xl text-left border transition-colors cursor-pointer ${
      selected
        ? 'bg-blue-50/90 border-blue-200/80'
        : 'border-transparent hover:bg-white/70'
    }`}
  >
    <span
      className={`w-8 h-8 shrink-0 rounded-xl bg-gradient-to-br ${botAvatarTone(
        bot.id
      )} text-white text-[11px] font-bold flex items-center justify-center shadow-sm`}
    >
      {botInitials(bot.title || bot.id)}
    </span>
    <span className="min-w-0 flex-1">
      <span className="flex items-center gap-1.5 min-w-0">
        <span className="text-[11px] font-semibold text-slate-800 truncate">
          {bot.title}
        </span>
        {!bot.ready && <span className="shrink-0 text-[10px] text-amber-700">连接不可用</span>}
        {bot.isDefault && (
          <span className="shrink-0 px-1 py-0.5 rounded-md bg-slate-700 text-white text-[8px] font-bold uppercase tracking-wide">
            default
          </span>
        )}
      </span>
      <span className="block text-[9px] text-slate-400 font-mono truncate">
        {bot.source.kind === 'profile' ? `Profile · ${bot.source.profileId}` : `外部 Agent · ${bot.source.agentId}`}
      </span>
      {bot.description && (
        <span className="block text-[9px] text-slate-500 truncate">
          {bot.description}
        </span>
      )}
      {bot.model && (
        <span className="inline-flex mt-1 px-1.5 py-0.5 rounded-md bg-indigo-50 text-indigo-600 text-[8px] font-semibold truncate max-w-full">
          {bot.model}
        </span>
      )}
    </span>
  </button>
);

const RoomRow: React.FC<{
  room: BotRoom;
  bots: Bot[];
  selected: boolean;
  onSelect: () => void;
}> = ({ room, bots, selected, onSelect }) => {
  const needsUser = !room.dissolvedAt && roomNeedsUser(room);
  return (
    <button
      type="button"
      onClick={onSelect}
      title={room.name}
      className={`w-full px-2.5 py-2 rounded-xl text-left border transition-colors cursor-pointer ${
        selected
          ? 'bg-indigo-50/90 border-indigo-200/80'
          : 'border-transparent hover:bg-white/70'
      }`}
    >
      <div className="flex items-center gap-1.5 min-w-0">
        <span className="material-symbols-outlined text-[14px] text-indigo-500 shrink-0">
          groups
        </span>
        <span className="text-[11px] font-semibold text-slate-800 truncate flex-1">
          {room.name}
        </span>
        {needsUser && (
          <span className="shrink-0 px-1.5 py-0.5 rounded-md bg-amber-100 text-amber-700 text-[8px] font-bold">
            @user
          </span>
        )}
      </div>
      <div className="mt-0.5 flex items-center gap-2 text-[8.5px] text-slate-400">
        <span>{room.members.length} 名成员</span>
        <span>
          {room.dissolvedAt ? '已解散' : room.round > 0 ? `已讨论 ${room.round} 轮` : ''}
        </span>
        <span className="truncate flex-1">{roomPreview(room, bots)}</span>
      </div>
    </button>
  );
};

export const BotsRoster: React.FC = () => {
  const bots = useBotsStore((state) => state.bots);
  const rooms = useBotsStore((state) => state.rooms);
  const selectedBotId = useBotsStore((state) => state.selectedBotId);
  const selectedRoomId = useBotsStore((state) => state.selectedRoomId);
  const botsLoading = useBotsStore((state) => state.botsLoading);
  const roomsLoading = useBotsStore((state) => state.roomsLoading);
  const selectBot = useBotsStore((state) => state.selectBot);
  const selectRoom = useBotsStore((state) => state.selectRoom);
  const openCreateRoom = useBotsStore((state) => state.openCreateRoom);
  const currentProfileId = useProfileStore((state) => state.currentProfileId);
  const [createOpen, setCreateOpen] = useState(false);
  const activeBots = bots.filter((bot) => !bot.archived);
  const activeRooms = rooms.filter((room) => !room.dissolvedAt);
  const archivedRooms = rooms.filter((room) => room.dissolvedAt);

  return (
    <aside className="w-[clamp(208px,25vw,286px)] shrink-0 border-r border-slate-200/60 flex flex-col min-h-0 bg-white/30">
      <div className="flex-1 min-h-0 overflow-y-auto no-scrollbar p-2.5 space-y-3">
        {/* Bots roster */}
        <section>
          <div className="flex items-center gap-2 px-1 mb-1">
            <span className="text-[9px] font-semibold uppercase tracking-wider text-slate-400">
              Bots · {activeBots.length}
            </span>
            <button
              type="button"
              onClick={() => setCreateOpen(true)}
              className="ml-auto flex items-center gap-0.5 px-2 py-0.5 rounded-lg bg-white/70 hover:bg-white border border-slate-200 text-slate-600 text-[9px] font-semibold cursor-pointer"
              title="新建 Bot"
            >
              <span className="material-symbols-outlined text-[13px]">add</span>
              新建
            </button>
          </div>

          {botsLoading && activeBots.length === 0 ? (
            <div className="px-2.5 py-3 text-[10px] text-slate-400 flex items-center gap-1.5">
              <span className="material-symbols-outlined text-[14px] animate-spin">
                progress_activity
              </span>
              加载 Bot 列表…
            </div>
          ) : activeBots.length === 0 ? (
            <div className="px-2.5 py-3 rounded-xl border border-slate-200 bg-white/60 text-[10px] text-slate-500 leading-relaxed">
              点「新建」添加一个 Cortex Bot 或本机 Agent。
            </div>
          ) : (
            <div className="space-y-0.5">
              {activeBots.map((bot) => (
                <BotRow
                  key={bot.id}
                  bot={bot}
                  selected={!selectedRoomId && selectedBotId === bot.id}
                  onSelect={() => selectBot(bot.id)}
                />
              ))}
            </div>
          )}

        </section>

        {/* Group rooms owned by the current profile */}
        <section className="pt-2 border-t border-white/70">
          <div className="flex items-center gap-2 px-1 mb-1">
            <span className="text-[9px] font-semibold uppercase tracking-wider text-slate-400">
              群聊 · {currentProfileId}
            </span>
            <button
              type="button"
              onClick={openCreateRoom}
              className="ml-auto flex items-center gap-1 px-2 py-0.5 rounded-lg bg-white/70 hover:bg-white border border-slate-200 text-slate-700 text-[10px] font-semibold"
              title="新建群聊"
            >
              <span className="material-symbols-outlined text-[13px]">
                group_add
              </span>
              新建
            </button>
          </div>

          {roomsLoading && activeRooms.length === 0 ? (
            <div className="px-2.5 py-3 text-[10px] text-slate-400 flex items-center gap-1.5">
              <span className="material-symbols-outlined text-[14px] animate-spin">
                progress_activity
              </span>
              加载群聊列表…
            </div>
          ) : activeRooms.length === 0 ? (
            <div className="px-2.5 py-3 rounded-xl border border-slate-200 bg-white/60 text-[10px] text-slate-500 leading-relaxed">
              点击「新建」并选择至少 {ROOM_MIN_MEMBERS} 个 Bot。
            </div>
          ) : (
            <div className="space-y-0.5">
              {activeRooms.map((room) => (
                <RoomRow
                  key={room.id}
                  room={room}
                  bots={bots}
                  selected={selectedRoomId === room.id}
                  onSelect={() => selectRoom(room.id)}
                />
              ))}
            </div>
          )}
          {archivedRooms.length > 0 && <details className="mt-3" open={archivedRooms.some(({ id }) => id === selectedRoomId)}>
            <summary className="cursor-pointer px-1 text-[11px] font-medium text-slate-600">已解散 · {archivedRooms.length}</summary>
            <div className="mt-1">
              {archivedRooms.map((room) => <RoomRow key={room.id} room={room} bots={bots} selected={selectedRoomId === room.id}
                onSelect={() => selectRoom(room.id)} />)}
            </div>
          </details>}
        </section>
      </div>

      <CreateBotDialog open={createOpen} onClose={() => setCreateOpen(false)} />
    </aside>
  );
};

export default BotsRoster;
