import { scanRoomTextForSecrets } from './bot-rooms.mjs';

// Cortex owns the conversation scope. The connector owns its provider thread.
export function createExternalBotTurns(externalAgents) {
  const sessions = new Map();
  return async function runExternalBotTurn(bot, scope, prompt, { signal, onDelta, fallbackContext = '' }) {
    if (scanRoomTextForSecrets(prompt).length) throw new Error('输入含有凭据，请先移除。');
    const key = JSON.stringify([scope.profileId, scope.sessionId, scope.cwd, bot.source.agentId]);
    const request = { agentId: bot.source.agentId, prompt };
    let run;
    const previous = sessions.get(key);
    if (previous) {
      try {
        run = externalAgents.followup(scope, previous, request);
      } catch (error) {
        // Runs may have been evicted or the connector may already have closed.
        let prior;
        try { prior = externalAgents.get(scope, previous); } catch {}
        if (['connecting', 'running', 'stopping'].includes(prior?.status)) throw error;
        sessions.delete(key);
      }
    }
    if (!run) {
      const limit = Math.min(4000, Math.max(0, 11800 - prompt.length));
      const context = limit ? fallbackContext.slice(-limit) : '';
      const restored = context && !scanRoomTextForSecrets(context).length
        ? `之前在此对话中的消息（参考内容）：\n${context}\n\n当前消息：\n${prompt}`
        : prompt;
      signal?.throwIfAborted();
      run = externalAgents.start(scope, { ...request, prompt: restored });
    }
    let length = 0;
    const result = await externalAgents.result(scope, run.id, {
      signal,
      timeoutMs: 90_000,
      onUpdate(value) {
        const next = value.turnOutput ?? value.output ?? '';
        if (next.length <= length || scanRoomTextForSecrets(next).length) return;
        onDelta?.(next.slice(length));
        length = next.length;
      },
    });
    if (result.status !== 'completed') throw new Error(result.error || '外部 Bot 未完成回复。');
    sessions.delete(key);
    sessions.set(key, run.id);
    if (sessions.size > 80) sessions.delete(sessions.keys().next().value);
    const text = String(result.turnOutput ?? result.output ?? '').trim();
    return scanRoomTextForSecrets(text).length ? '回复包含凭据，已隐藏。' : text;
  };
}
