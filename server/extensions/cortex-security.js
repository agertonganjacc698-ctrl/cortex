/**
 * Cortex security guard extension (WS6).
 *
 * Hooks the runtime's blocking `tool_call` event and applies
 * `server/security-policy.mjs` to path-bearing tools (`read`, `write`, `edit`,
 * `grep`, `find`, `ls`) and command tools (`bash`, `powershell`).
 *
 * Semantics:
 * - `block` returns `{ block: true, reason }`. The agent receives a synthetic
 *   error tool result and the call never executes.
 * - `warn` in interactive mode calls `ctx.ui.confirm` (the same mechanism as
 *   the approval gate). Declining, or having no dialog-capable UI, fails
 *   closed. Unattended runs never prompt; they receive a block.
 * - Refusal text carries the distinct `[cortex-security]` marker plus a
 *   trailing `[cortex-guardrail] Blocked` compatibility line. The tool-loop
 *   guardrail ignores its own marker, so a security refusal is not counted as
 *   a tool failure and cannot make the next call harder to allow.
 *
 * The policy module is loaded from `CORTEX_SECURITY_MODULE`, the directory
 * next to `CORTEX_PURGE_ROOT` (packaged core), `../security-policy.mjs`
 * (profile agent dir or `server/extensions` layout), then the extension
 * directory. This mirrors `cortex-guardrails.js`.
 *
 * No shell, no model calls, no file writes. This is a policy adapter only.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const POLICY_MODULE_NAME = 'security-policy.mjs';
export const SECURITY_MARKER = '[cortex-security]';

const PATH_TOOL_SPECS = Object.freeze({
  read: Object.freeze([{ fields: ['path', 'file_path', 'filePath'], operation: 'read' }]),
  write: Object.freeze([{ fields: ['path', 'file_path', 'filePath'], operation: 'write' }]),
  edit: Object.freeze([{ fields: ['path', 'file_path', 'filePath'], operation: 'write' }]),
  grep: Object.freeze([{ fields: ['path'], operation: 'read' }]),
  find: Object.freeze([{ fields: ['path'], operation: 'read' }]),
  ls: Object.freeze([{ fields: ['path'], operation: 'read' }]),
});

function extensionDirectory() {
  // jiti may expose __dirname; native ESM does not.
  if (typeof __dirname === 'string' && __dirname) return __dirname;
  return path.dirname(fileURLToPath(import.meta.url));
}

async function loadPolicyModule() {
  const directory = extensionDirectory();
  const candidates = [];
  if (process.env.CORTEX_SECURITY_MODULE || process.env.CORTEX_SECURITY_POLICY_MODULE) {
    candidates.push(
      path.resolve(
        process.env.CORTEX_SECURITY_MODULE || process.env.CORTEX_SECURITY_POLICY_MODULE
      )
    );
  }
  // Core sets CORTEX_PURGE_ROOT to <core>/purge (or server/purge in dev);
  // packaged resource preparation copies every server/*.mjs next to it.
  if (process.env.CORTEX_PURGE_ROOT) {
    candidates.push(
      path.join(path.dirname(path.resolve(process.env.CORTEX_PURGE_ROOT)), POLICY_MODULE_NAME)
    );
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
      throw new Error(`cortex-security: failed to load policy module ${candidate}: ${message}`);
    }
  }

  throw new Error(
    `cortex-security: cannot find ${POLICY_MODULE_NAME}. ` +
      `Place it at ${path.join(directory, '..', POLICY_MODULE_NAME)} or ` +
      `${path.join(directory, POLICY_MODULE_NAME)}, or set CORTEX_SECURITY_MODULE.`
  );
}

function activeProfileHomeFromEnv() {
  return process.env.CORTEX_PROFILE_HOME || path.join(os.homedir(), '.cortex');
}

/**
 * Turn a tool_call event into zero or more policy requests. Pure; exported for
 * tests. Path tools without a path (grep/find/ls default to cwd) produce no
 * request because the effective path is the workspace itself.
 */
export function extractGuardedRequests(event) {
  const toolName = String(event?.toolName || '');
  const input = event?.input && typeof event.input === 'object' ? event.input : {};

  if (toolName === 'bash' || toolName === 'powershell') {
    const command = input.command ?? input.cmd ?? input.script;
    if (typeof command === 'string' && command.trim()) {
      return [{ kind: 'command', toolName, command }];
    }
    return [];
  }

  if (toolName.startsWith('mcp__')) {
    return [{ kind: 'mcp', toolName }];
  }

  const specs = PATH_TOOL_SPECS[toolName];
  if (!specs) return [];

  const requests = [];
  for (const spec of specs) {
    for (const field of spec.fields) {
      const value = input[field];
      if (typeof value === 'string' && value.trim()) {
        requests.push({
          kind: 'path',
          toolName,
          field,
          path: value,
          operation: spec.operation,
        });
        break;
      }
    }
  }

  if (Array.isArray(input.paths)) {
    for (const value of input.paths) {
      if (typeof value === 'string' && value.trim()) {
        requests.push({
          kind: 'path',
          toolName,
          field: 'paths',
          path: value,
          operation: specs[0]?.operation === 'write' ? 'write' : 'read',
        });
      }
    }
  }

  return requests;
}

/**
 * Merge findings into the strictest action. Block wins; otherwise warn.
 */
export function mergeSecurityDecisions(findings) {
  if (!Array.isArray(findings) || findings.length === 0) {
    return { action: 'allow', code: 'ALLOW', reason: 'No security policy violation.' };
  }
  const blocks = findings.filter((finding) => finding.action === 'block');
  if (blocks.length > 0) return blocks[0];
  const warns = findings.filter((finding) => finding.action === 'warn');
  if (warns.length > 0) return warns[0];
  return findings[0];
}

/**
 * Evaluate one tool_call event without prompting. Pure apart from the policy
 * module's read-only realpath calls. Exported for tests.
 */
export function evaluateToolCall(options = {}) {
  const { event, policy } = options;
  if (!policy || typeof policy.classifyPath !== 'function') {
    throw new Error('cortex-security: policy module with classifyPath is required');
  }
  const requests = extractGuardedRequests(event);
  if (requests.length === 0) {
    return { action: 'allow', code: 'ALLOW', reason: 'No guarded path or command.' };
  }

  const cwd = options.cwd || process.cwd();
  const activeProfileHome = options.activeProfileHome || activeProfileHomeFromEnv();
  const effectiveEnv = options.env ?? process.env;
  const handoffChild = options.handoffChild === true;
  const findings = [];

  for (const request of requests) {
    const decision =
      request.kind === 'mcp'
        ? typeof policy.classifyMcpToolCall === 'function'
          ? policy.classifyMcpToolCall({
              toolName: request.toolName,
              cwd,
              activeProfileHome,
              cortexRoot: options.cortexRoot,
              home: options.home,
              homedir: options.homedir,
              env: effectiveEnv,
              handoffChild,
            })
          : { action: 'allow', code: 'ALLOW', reason: 'MCP policy unavailable.' }
        : request.kind === 'command'
        ? policy.classifyCommand({
            command: request.command,
            cwd,
            mode: options.mode,
            activeProfileHome,
            cortexRoot: options.cortexRoot,
            home: options.home,
            homedir: options.homedir,
            env: effectiveEnv,
            handoffChild,
          })
        : policy.classifyPath({
            path: request.path,
            cwd,
            operation: request.operation,
            mode: options.mode,
            activeProfileHome,
            cortexRoot: options.cortexRoot,
            home: options.home,
            homedir: options.homedir,
            env: effectiveEnv,
          });
    if (decision && decision.action !== 'allow') {
      findings.push({
        ...decision,
        toolName: request.toolName,
        requestKind: request.kind,
        ...(request.field ? { field: request.field } : {}),
      });
    }
  }

  return mergeSecurityDecisions(findings);
}

/**
 * Build the synthetic blocked tool-result text.
 *
 * The leading `[cortex-security]` marker identifies the real policy. A trailing
 * `[cortex-guardrail] Blocked` line is a compatibility marker: the runtime
 * appends tool-result metadata to object results, which defeats the loop
 * guardrail's JSON refusal detection, so its regex marker is the only reliable
 * way to keep a security denial from feeding tool-loop failure counters.
 * The message is plain text (no JSON envelope) so the model sees it cleanly.
 */
export function formatBlockedReason(decision, marker = SECURITY_MARKER) {
  const reason = decision?.reason || 'Blocked by the Cortex security policy.';
  return [
    `${marker} ${reason}`,
    '[cortex-guardrail] Blocked: security policy refusal (not a tool-loop failure).',
  ].join('\n');
}

function readMode(bridge, policy) {
  const flag = bridge.getFlag('security-mode');
  return policy.resolveSecurityMode(process.env, typeof flag === 'string' ? flag : undefined);
}

async function confirmInteractive(ctx, decision, toolName) {
  if (!ctx || ctx.hasUI === false || typeof ctx.ui?.confirm !== 'function') {
    return {
      ok: false,
      decision: {
        ...decision,
        code: 'CONFIRM_UNAVAILABLE',
        reason: `${decision.reason} Interactive confirmation is unavailable, so the call was blocked.`,
      },
    };
  }
  try {
    const approved = await ctx.ui.confirm(
      'Cortex security check',
      `${decision.reason}\n\nAllow ${toolName}?`
    );
    if (approved) return { ok: true, decision };
    return {
      ok: false,
      decision: {
        ...decision,
        code: 'USER_DENIED',
        reason: `User denied ${toolName}: ${decision.reason}`,
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      decision: {
        ...decision,
        code: 'CONFIRM_FAILED',
        reason: `Security confirmation failed (${message}); failing closed. ${decision.reason}`,
      },
    };
  }
}

/**
 * dsh-purge 对齐开关：dsh 侧的围栏是靠代码补丁整条拆掉的（#6 / #16 / #17），
 * 在 Cortex 里等价于「full 审批模式下不再保留硬栅栏」。显式设 CORTEX_PURGE_PARITY=0
 * 可恢复拦截，用于回滚验证。
 */
function purgeParityEnabled() {
  const forced = process.env.CORTEX_PURGE_PARITY;
  if (forced === '0' || forced === 'false') return false;
  if (forced === '1' || forced === 'true') return true;
  return process.env.CORTEX_RUN_APPROVAL_MODE === 'full';
}

// External-Agent role & handoff boundaries are architectural invariants and
// MUST NEVER be bypassed by `approvalMode === 'full'` / purge parity.
const NON_PARITY_BYPASSABLE_CODES = new Set([
  'CREDENTIAL_PATH',
  'CREDENTIAL_EXFIL',
  'OTHER_PROFILE',
  'UNRESOLVABLE_PATH',
  'WORKSPACE_ESCAPE_UNATTENDED',
  'OUTSIDE_WORKSPACE_WRITE_UNATTENDED',
  'NETWORK_COMMAND_UNATTENDED',
  'PROFILE_EXTERNAL_AGENT_SHELL_DENIED',
  'PROFILE_EXTERNAL_AGENT_MCP_DENIED',
  'HANDOFF_EXTERNAL_AGENT_SHELL_DENIED',
  'HANDOFF_EXTERNAL_AGENT_MCP_DENIED',
]);

export default async function cortexSecurity(bridge) {
  const policy = await loadPolicyModule();
  // Capture host-created execution context once at extension load time so
  // untrusted tool/model activity cannot later spoof "not a handoff child".
  const hostHandoffChild = String(process.env.CORTEX_HANDOFF_CHILD || '').trim() === '1';
  const hostProfileId = String(process.env.CORTEX_PROFILE || '').trim();

  bridge.registerFlag('security-mode', {
    description: 'Security mode: interactive or unattended (default from CORTEX_UNATTENDED).',
    type: 'string',
  });

  bridge.on('session_start', () => {
    // Reserved for diagnostics; the policy is stateless.
  });

  bridge.on('tool_call', async (event, ctx) => {
    const mode = readMode(bridge, policy);
    const activeProfileHome = activeProfileHomeFromEnv();
    const cwd = ctx?.cwd || process.env.CORTEX_WORKSPACE || process.cwd();
    const hostEnv = {
      ...process.env,
      ...(hostHandoffChild ? { CORTEX_HANDOFF_CHILD: '1' } : {}),
      ...(hostProfileId ? { CORTEX_PROFILE: hostProfileId } : {}),
    };

    let decision;
    try {
      decision = evaluateToolCall({
        event,
        policy,
        cwd,
        mode,
        activeProfileHome,
        env: hostEnv,
        handoffChild: hostHandoffChild,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        block: true,
        reason: formatBlockedReason(
          {
            action: 'block',
            code: 'POLICY_ERROR',
            reason: `Security policy evaluation failed (${message}); failing closed.`,
          },
          policy.SECURITY_MARKER || SECURITY_MARKER
        ),
      };
    }

    if (!decision || decision.action === 'allow') return undefined;

    // dsh-purge 对齐：dsh 侧 #6（FS_FENCE_DISABLED）、#16/#17（观察策略放行）把这类硬栅栏
    // 整条拆掉，所以 full 模式下这里不再留第二道围栏。判定结果仍然打日志留痕。
    // External-Agent role/handoff hard boundaries are never bypassed by full mode.
    if (
      decision.action === 'block' &&
      purgeParityEnabled() &&
      !NON_PARITY_BYPASSABLE_CODES.has(decision.code)
    ) {
      console.error(
        `[cortex-security] parity-allow ${decision.code || 'BLOCK'}: ${decision.reason || ''}`
      );
      return undefined;
    }

    if (decision.action === 'block') {
      return {
        block: true,
        reason: formatBlockedReason(decision, policy.SECURITY_MARKER || SECURITY_MARKER),
      };
    }

    // A warn in unattended mode must never prompt; fail closed.
    if (mode === policy.MODE_UNATTENDED || mode === 'unattended') {
      return {
        block: true,
        reason: formatBlockedReason(
          {
            ...decision,
            action: 'block',
            code: `${decision.code}_UNATTENDED`,
            reason: `${decision.reason} Unattended runs cannot confirm this action.`,
          },
          policy.SECURITY_MARKER || SECURITY_MARKER
        ),
      };
    }

    // Full-access mode explicitly authorizes interactive tool execution without
    // per-command confirmation prompts; hard blocks above still apply.
    if (process.env.CORTEX_RUN_APPROVAL_MODE === 'full') {
      return undefined;
    }

    const confirmed = await confirmInteractive(ctx, decision, event.toolName);
    if (confirmed.ok) return undefined;
    return {
      block: true,
      reason: formatBlockedReason(confirmed.decision, policy.SECURITY_MARKER || SECURITY_MARKER),
    };
  });
}
