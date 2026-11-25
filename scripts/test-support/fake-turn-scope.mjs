// Injected into synthetic RPC engines. Short-lived task engines continue to use
// their spawn environment; only an actual private command rotates a turn.
export const FAKE_TURN_SCOPE_HANDLER = String.raw`
function acceptTurnScope(message, send) {
  if (message.type !== 'cortex_set_turn_scope') return false;
  const boundary = message.boundary;
  const valid = typeof message.id === 'string' && message.id.length > 0 &&
    typeof message.turnId === 'string' && /^[A-Za-z0-9._:-]{1,200}$/.test(message.turnId) &&
    [message.capabilityToken, message.internalToken, message.browserToken].every(token => typeof token === 'string' && /^[a-f0-9]{48,128}$/.test(token)) &&
    ['ask', 'smart', 'full'].includes(message.approvalMode) && boundary && typeof boundary === 'object' && !Array.isArray(boundary) &&
    ['full', 'read_only', 'no_shell', 'custom'].includes(boundary.toolMode) &&
    ['allowedTools', 'disallowedTools', 'blockedCommands', 'handoffTargets'].every(key => Array.isArray(boundary[key]) && boundary[key].every(value => typeof value === 'string')) &&
    JSON.stringify(boundary).length <= 32768;
  if (!valid) { send({ type: 'response', command: message.type, id: message.id, success: false }); return true; }
  process.env.CORTEX_CAPABILITY_TOKEN = message.capabilityToken;
  process.env.CORTEX_INTERNAL_TOOL_TOKEN = message.internalToken;
  process.env.CORTEX_WORKBENCH_BROWSER_TOKEN = message.browserToken;
  process.env.CORTEX_RUN_APPROVAL_MODE = message.approvalMode;
  process.env.CORTEX_TURN_ID = message.turnId;
  process.env.CORTEX_TURN_BOUNDARY = JSON.stringify(boundary);
  send({ type: 'response', command: message.type, id: message.id, success: true, data: { turnId: message.turnId } });
  return true;
}
`;
