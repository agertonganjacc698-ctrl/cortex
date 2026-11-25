import crypto from 'node:crypto';
import fs from 'node:fs';

/** In-memory one-shot approvals; only trusted runtime code may call issue. */
export function createTurnTickets({ ttlMs = 10000, now = Date.now } = {}) {
  if (!Number.isFinite(ttlMs) || ttlMs < 1 || ttlMs > 60000) throw new Error('invalid ticket lifetime');
  let scope = null;
  const tickets = new Map();
  const digest = (command) => crypto.createHash('sha256').update(command, 'utf8').digest('hex');
  const canonical = (cwd) => fs.realpathSync.native(cwd);
  function activate(next) {
    if (!next || !['turnId', 'profileId', 'sessionId', 'cwd'].every((key) => typeof next[key] === 'string' && next[key])) throw new Error('invalid task scope');
    scope = Object.freeze({ turnId: next.turnId, profileId: next.profileId, sessionId: next.sessionId, cwd: canonical(next.cwd) });
    tickets.clear();
  }
  function issue({ turnId, toolCallId, cwd, command, network }) {
    if (!scope || turnId !== scope.turnId || typeof toolCallId !== 'string' || !toolCallId || typeof command !== 'string' || canonical(cwd) !== scope.cwd || !['none', 'approved'].includes(network)) throw new Error('tool call does not match active task scope');
    if (tickets.has(toolCallId)) throw new Error('重复的工具调用标识');
    tickets.set(toolCallId, { turnId, cwd: scope.cwd, commandHash: digest(command), network, expires: now() + ttlMs });
  }
  function consume({ turnId, toolCallId, cwd, command }) {
    const ticket = tickets.get(toolCallId);
    // Consume even on mismatch: a failed probe cannot preserve a reusable ticket.
    tickets.delete(toolCallId);
    if (!scope || !ticket || typeof command !== 'string' || turnId !== scope.turnId || turnId !== ticket.turnId || canonical(cwd) !== ticket.cwd || digest(command) !== ticket.commandHash || now() >= ticket.expires) throw new Error('工具执行授权已失效或不匹配');
    return ticket.network;
  }
  function clear() { scope = null; tickets.clear(); }
  return { activate, issue, consume, clear };
}
