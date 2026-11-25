import { useState } from 'react';
import { useBotsStore } from '../../store/useBotsStore';
import type { Bot } from '../../lib/bots';

export function BotDeleteConfirmation({ bot, onCancel, onDeleted }: {
  bot: Bot;
  onCancel: () => void;
  onDeleted: () => void;
}) {
  const removeBot = useBotsStore((state) => state.removeBot);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  async function confirm() {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      await removeBot(bot.id);
      onDeleted();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '删除 Bot 失败，请重试。');
      setPending(false);
    }
  }

  return (
    <div role="group" aria-label="确认删除 Bot" className="flex flex-wrap items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs">
      <div className="min-w-0 flex-1 basis-48 text-slate-700">
        <p className="break-words font-semibold">删除「{bot.title}」？</p>
        <p className="mt-0.5">可在「Bot 管理 → 已删除」恢复。以后若删除保存会话的 Profile，Bot 记录和对应聊天也会一并删除。</p>
        {error && <p role="alert" className="mt-1 text-rose-700">{error}</p>}
      </div>
      <button type="button" onClick={onCancel} disabled={pending}
        className="rounded-lg px-2.5 py-1.5 font-semibold text-slate-700 hover:bg-white disabled:opacity-50">
        取消
      </button>
      <button type="button" onClick={() => void confirm()} disabled={pending}
        className="rounded-lg bg-rose-700 px-2.5 py-1.5 font-semibold text-white hover:bg-rose-800 disabled:opacity-50">
        {pending ? '删除中…' : '确认删除'}
      </button>
    </div>
  );
}
