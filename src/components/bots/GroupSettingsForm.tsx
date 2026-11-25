import { useState, type FormEvent } from 'react';
import { DEFAULT_ROUND_LIMIT, MAX_ROUNDS, ROOM_MAX_MEMBERS, ROOM_MIN_MEMBERS, type Bot, type BotRoom, type RoomSettings } from '../../lib/bots';
import { SelectMenu } from '../layout/SelectMenu';
import { BotProjectPicker } from './BotProjectPicker';

const button = 'rounded-lg px-3 py-2 text-xs font-semibold focus-visible:outline focus-visible:outline-blue-500 disabled:opacity-45';

export function GroupSettingsForm({ room, bots, owner, busy, onSave, onCancel, onDissolve }: {
  room?: BotRoom;
  bots: Bot[];
  owner: string;
  busy: boolean;
  onSave: (settings: RoomSettings) => Promise<unknown>;
  onCancel: () => void;
  onDissolve?: () => Promise<boolean>;
}) {
  const [name, setName] = useState(room?.name ?? '');
  const [members, setMembers] = useState<string[]>(room?.members ?? []);
  const [leader, setLeader] = useState(room?.leaderId ?? '');
  const [directory, setDirectory] = useState(room?.workspacePath ?? '');
  const [rounds, setRounds] = useState(room?.roundLimit ?? DEFAULT_ROUND_LIMIT);
  const [confirmDissolve, setConfirmDissolve] = useState(false);
  const active = bots.filter((bot) => bot.ready && !bot.archived);
  const missing = members.filter((id) => !active.some((bot) => bot.id === id));
  const leaders = members.flatMap((id) => {
    const bot = active.find((item) => item.id === id);
    return bot && !bot.taskOnly ? [{ value: id, label: bot.title }] : [];
  });
  const effectiveLeader = leaders.find(({ value }) => value === leader)?.value || leaders[0]?.value;

  function toggle(id: string) {
    setMembers((current) => current.includes(id)
      ? current.filter((value) => value !== id)
      : [...current, id]);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!name.trim() || !effectiveLeader || missing.length || members.length < ROOM_MIN_MEMBERS) return;
    await onSave({ name, members, leaderId: effectiveLeader, workspacePath: directory || null, roundLimit: rounds });
  }

  return (
    <section className="flex-1 min-h-0 overflow-auto px-5 py-5">
      <form className="mx-auto max-w-2xl space-y-5" onSubmit={(event) => void submit(event)}>
        <div>
          <h2 className="text-base font-semibold text-slate-900">{room ? '群设置' : '新建群聊'}</h2>
          <p className="mt-1 text-sm text-slate-600">归属 Profile · {owner}</p>
        </div>
        <label className="grid gap-1.5 text-sm font-medium text-slate-700">
          群聊名称
          <input required maxLength={80} value={name} onChange={(event) => setName(event.target.value)}
            className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm outline-blue-500" />
        </label>
        <fieldset className="space-y-2">
          <legend className="mb-2 text-sm font-medium text-slate-700">成员 · {members.length}/{ROOM_MAX_MEMBERS}</legend>
          {active.length < ROOM_MIN_MEMBERS && <p className="text-sm text-slate-600">请从左侧新建 Bot。群聊至少需要两名成员。</p>}
          <div className="divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white/70">
            {active.map((bot) => (
              <label key={bot.id} className="flex items-center gap-2 px-3 py-2 text-sm text-slate-800">
                <input type="checkbox" className="accent-blue-600" checked={members.includes(bot.id)}
                  disabled={busy || (members.length >= ROOM_MAX_MEMBERS && !members.includes(bot.id))}
                  onChange={() => toggle(bot.id)} />
                <span className="min-w-0 flex-1 truncate">{bot.title}</span>
                {bot.taskOnly && <span className="text-xs text-slate-600">项目任务</span>}
                <span className="truncate text-xs text-slate-600">{bot.source.kind === 'profile' ? bot.source.profileId : bot.source.agentId}</span>
              </label>
            ))}
            {missing.map((id) => (
              <div key={id} className="flex items-center justify-between gap-2 px-3 py-2 text-sm">
                <span className="text-amber-800">{bots.find((bot) => bot.id === id)?.title || id} · 待替换</span>
                <button type="button" className="text-xs font-semibold text-blue-700" onClick={() => toggle(id)}>移除成员</button>
              </div>
            ))}
          </div>
        </fieldset>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <p className="text-sm font-medium">主 Agent</p>
            <SelectMenu value={effectiveLeader || ''} onChange={setLeader} options={leaders} ariaLabel="主 Agent"
              placeholder="先选择群成员" disabled={busy || !leaders.length} />
            {members.length > 0 && !leaders.length && <p className="text-xs text-slate-600">至少选择一个可参与讨论的 Bot 担任主 Agent。</p>}
          </div>
          <div className="space-y-1.5">
            <p className="text-sm font-medium">最多讨论轮次</p>
            <SelectMenu value={String(rounds)} onChange={(value) => setRounds(Number(value))} ariaLabel="最多讨论轮次"
              options={Array.from({ length: MAX_ROUNDS }, (_, index) => ({ value: String(index + 1), label: `${index + 1} 轮` }))} disabled={busy} />
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <BotProjectPicker label="群聊项目" value={directory} onChange={setDirectory} unboundLabel="仅讨论" disabled={busy} />
            <p className="text-xs text-slate-600">群任务会使用绑定的项目文件夹。</p>
          </div>
        </div>
        <div className="flex justify-end gap-2 border-t border-slate-200 pt-4">
          <button type="button" className={`${button} hover:bg-slate-100`} onClick={onCancel}>取消</button>
          <button type="submit" className={`${button} bg-blue-600 text-white hover:bg-blue-700`}
            disabled={busy || !name.trim() || !effectiveLeader || members.length < ROOM_MIN_MEMBERS || missing.length > 0}>
            {busy ? '保存中…' : room ? '保存群设置' : '创建群聊'}
          </button>
        </div>
        {onDissolve && <div className="space-y-2 border-t border-slate-200 pt-4">
          <p className="text-sm text-slate-700">解散会停止协作。历史消息和任务结果仍可查看。</p>
          {confirmDissolve ? <div className="flex items-center gap-2">
            <button type="button" disabled={busy} className={`${button} bg-rose-700 text-white hover:bg-rose-800`}
              onClick={() => void onDissolve()}>确认解散</button>
            <button type="button" className={button} onClick={() => setConfirmDissolve(false)}>保留群聊</button>
          </div> : <button type="button" className={`${button} bg-rose-50 text-rose-700 hover:bg-rose-100`}
            onClick={() => setConfirmDissolve(true)}>解散群聊</button>}
        </div>}
      </form>
    </section>
  );
}
