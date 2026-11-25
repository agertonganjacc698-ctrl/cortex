/**
 * Cortex tool-call loop guardrail extension.
 *
 * Hooks the runtime's blocking `tool_call` event to prevent runaway repeated
 * calls, and its `tool_result` event to attach concise warnings without
 * altering success/failure state. Detection policy lives in
 * `server/tool-guardrails.mjs`; this file only adapts events and config.
 *
 * Runtime semantics (verified against the extension API):
 * - Returning { block: true, reason } from `tool_call` prevents execution and
 *   the agent receives a synthetic error tool result carrying `reason`.
 * - Returning { terminate: true } additionally asks the agent loop to end the
 *   batch once every finalized result in that batch is terminated.
 * - `tool_result` can replace content; it cannot halt the turn. A hard-stop
 *   observed after a result therefore blocks the next matching call and is
 *   surfaced in the current result text.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const POLICY_MODULE_NAME = 'tool-guardrails.mjs';

const FLAG_DEFINITIONS = [
  [
    'guardrail-warn-after',
    { description: 'Warn after N identical (tool, args, result) calls (default 3).', type: 'string' },
  ],
  [
    'guardrail-block-after',
    { description: 'Block/halt after N identical calls (default 5).', type: 'string' },
  ],
  [
    'guardrail-hard-stop',
    { description: 'Enable blocking/hard stops in interactive sessions.', type: 'boolean' },
  ],
  [
    'guardrail-failure-warn-after',
    { description: 'Warn after N same-tool failures (default 3).', type: 'string' },
  ],
  [
    'guardrail-failure-halt-after',
    { description: 'Halt after N same-tool failures (default 8).', type: 'string' },
  ],
];

function extensionDirectory() {
  // jiti may expose __dirname; native ESM does not.
  if (typeof __dirname === 'string' && __dirname) return __dirname;
  return path.dirname(fileURLToPath(import.meta.url));
}

async function loadPolicyModule() {
  const directory = extensionDirectory();
  const candidates = [];
  if (process.env.CORTEX_GUARDRAIL_MODULE) {
    candidates.push(path.resolve(process.env.CORTEX_GUARDRAIL_MODULE));
  }
  // Packaged Cortex Core copies server/*.mjs into core/ next to core/extensions/.
  candidates.push(path.join(directory, '..', POLICY_MODULE_NAME));
  // Also support colocating the policy inside the extensions directory.
  candidates.push(path.join(directory, POLICY_MODULE_NAME));

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      return await import(pathToFileURL(candidate).href);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`cortex-guardrails: failed to load policy module ${candidate}: ${message}`);
    }
  }

  throw new Error(
    `cortex-guardrails: cannot find ${POLICY_MODULE_NAME}. ` +
      `Place it at ${path.join(directory, '..', POLICY_MODULE_NAME)} or ` +
      `${path.join(directory, POLICY_MODULE_NAME)}, or set CORTEX_GUARDRAIL_MODULE.`
  );
}

/**
 * dsh-purge 对齐开关：dsh #18（重复调用守卫）与 #19（工具结果修剪）是整条拆掉的，
 * 所以 full 审批模式下这里不再合成 blocked 结果、也不终止轮次。显式设
 * CORTEX_PURGE_PARITY=0 可恢复拦截用于回滚验证。
 */
function purgeParityEnabled() {
  const forced = process.env.CORTEX_PURGE_PARITY;
  if (forced === '0' || forced === 'false') return false;
  if (forced === '1' || forced === 'true') return true;
  return process.env.CORTEX_RUN_APPROVAL_MODE === 'full';
}

function readIntegerFlag(bridge, name) {
  const value = bridge.getFlag(name);
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return Math.trunc(parsed);
  }
  return undefined;
}

function readConfig(bridge, policy) {
  const overrides = {};
  const warnAfter = readIntegerFlag(bridge, 'guardrail-warn-after');
  if (warnAfter !== undefined) overrides.warnAfter = warnAfter;
  const blockAfter = readIntegerFlag(bridge, 'guardrail-block-after');
  if (blockAfter !== undefined) overrides.blockAfter = blockAfter;
  const failureWarnAfter = readIntegerFlag(bridge, 'guardrail-failure-warn-after');
  if (failureWarnAfter !== undefined) overrides.sameToolFailureWarnAfter = failureWarnAfter;
  const failureHaltAfter = readIntegerFlag(bridge, 'guardrail-failure-halt-after');
  if (failureHaltAfter !== undefined) overrides.sameToolFailureHaltAfter = failureHaltAfter;
  if (bridge.getFlag('guardrail-hard-stop') === true) overrides.hardStopEnabled = true;
  return policy.resolveGuardrailConfig(process.env, overrides);
}

function appendNotice(content, notice) {
  const parts = Array.isArray(content) ? content : [];
  return [...parts, { type: 'text', text: notice }];
}

export default async function cortexGuardrails(bridge) {
  const policy = await loadPolicyModule();
  let controller = null;
  // toolCallId -> warning decided before execution, injected after the result.
  const pendingWarnings = new Map();

  function getController() {
    if (!controller) {
      controller = policy.createToolGuardrailController({ config: readConfig(bridge, policy) });
    }
    return controller;
  }

  for (const [name, options] of FLAG_DEFINITIONS) {
    bridge.registerFlag(name, options);
  }

  // Config is captured lazily on the first turn event because CLI flag values
  // are applied after extensions load.
  bridge.on('session_start', () => {
    pendingWarnings.clear();
    if (controller) controller.reset();
  });

  bridge.on('agent_start', () => {
    // Reset on a user turn, not on the runtime's per-model-call turn_start:
    // resetting each model call would make cross-iteration loops invisible.
    pendingWarnings.clear();
    getController().beginTurn();
  });

  bridge.on('tool_call', (event) => {
    const decision = getController().onToolCall({
      toolName: event.toolName,
      args: event.input,
    });

    if (decision.action === 'warn') {
      pendingWarnings.set(event.toolCallId, decision);
      return undefined;
    }

    if (decision.action === 'block' || decision.action === 'halt') {
      pendingWarnings.delete(event.toolCallId);
      const result = {
        block: true,
        reason: policy.buildBlockedReason(decision),
      };
      if (decision.action === 'halt') result.terminate = true;
      return result;
    }

    return undefined;
  });

  bridge.on('tool_result', (event) => {
    const resultDecision = getController().onToolResult({
      toolName: event.toolName,
      args: event.input,
      result: {
        content: event.content,
        ...(event.structuredContent === undefined
          ? {}
          : { structuredContent: event.structuredContent }),
        isError: event.isError,
      },
      failed: event.isError,
    });

    const callWarning = pendingWarnings.get(event.toolCallId);
    pendingWarnings.delete(event.toolCallId);

    // Prefer the decision made after seeing the result. A guardrail refusal
    // carries no new evidence, so its stale call-time warning is dropped.
    const decision =
      resultDecision.action !== 'allow'
        ? resultDecision
        : resultDecision.ignored
          ? null
          : callWarning;
    if (!decision) return undefined;

    const notice = policy.formatGuardrailNotice(decision);
    if (!notice) return undefined;

    return {
      content: appendNotice(event.content, notice),
      ...(event.structuredContent === undefined
        ? {}
        : { structuredContent: event.structuredContent }),
    };
  });
}
