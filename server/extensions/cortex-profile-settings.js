import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const PROFILE_INSTRUCTIONS_MAX_BYTES = 16 * 1024;
export const PROFILE_SPECIALTY_MAX_CHARS = 200;
export const PROFILE_BOUNDARY_TOOL_MODES = Object.freeze([
  'full',
  'read_only',
  'no_shell',
  'custom',
]);

const SETTINGS_FILE_NAME = 'profile-settings.json';
const MAX_SETTINGS_FILE_BYTES = PROFILE_INSTRUCTIONS_MAX_BYTES * 6 + 4096;
const TOOL_NAME_RE = /^[A-Za-z0-9_.:-]{1,80}$/;
const COMMAND_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const PROFILE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const READ_ONLY_ALLOWED_TOOLS = Object.freeze([
  'read',
  'grep',
  'find',
  'ls',
  'glob',
  'search',
  'session_search',
  'memory_search',
  'memory_list',
  'list_workflow_profiles',
  'workbench_read',
  'workbench_list',
  'workbench_git_status',
  'workbench_git_diff',
  'update_steps',
]);

export const SHELL_TOOL_NAMES = Object.freeze([
  'bash',
  'powershell',
  'shell',
  'terminal',
  'exec',
  'run_command',
]);

const READ_ONLY_TOOL_SET = new Set(READ_ONLY_ALLOWED_TOOLS);
const SHELL_TOOL_SET = new Set(SHELL_TOOL_NAMES);

export function defaultProfileBoundary() {
  return {
    specialty: '',
    dutyEnforcementEnabled: false,
    primaryDuties: [],
    allowedAdjacentDuties: [],
    mustHandoffScopes: [],
    toolMode: 'full',
    allowedTools: [],
    disallowedTools: [],
    blockedCommands: [],
    maxTurnsPerRun: null,
    handoffTargets: [],
  };
}

function sanitizeDutyItems(raw, maxItems = 12, maxLen = 200) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const cleaned = item.replace(/[\r\n]+/g, ' ').trim().slice(0, maxLen);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= maxItems) break;
  }
  return out;
}

function sanitizeStringList(raw, pattern, maxItems = 64) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed === '.' || trimmed === '..') continue;
    if (!pattern.test(trimmed)) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= maxItems) break;
  }
  return out;
}

/**
 * Validate and normalize a Profile's structured capability boundary.
 * Always returns a clean, deterministic shape; omitted/null input resolves to
 * the non-restrictive default (`toolMode: 'full'`).
 */
export function normalizeProfileBoundary(raw) {
  const base = defaultProfileBoundary();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;

  const specialty =
    typeof raw.specialty === 'string'
      ? raw.specialty.replace(/[\r\n]+/g, ' ').trim().slice(0, PROFILE_SPECIALTY_MAX_CHARS)
      : '';

  const primaryDuties = sanitizeDutyItems(raw.primaryDuties, 12, 200);
  const allowedAdjacentDuties = sanitizeDutyItems(raw.allowedAdjacentDuties, 12, 200);
  const mustHandoffScopes = sanitizeDutyItems(raw.mustHandoffScopes, 12, 200);

  const hasStructuredDuties = primaryDuties.length > 0 || mustHandoffScopes.length > 0;
  let dutyEnforcementEnabled = false;
  if (raw.dutyEnforcementEnabled === true) {
    dutyEnforcementEnabled = Boolean(specialty || hasStructuredDuties);
  } else if (raw.dutyEnforcementEnabled === false) {
    dutyEnforcementEnabled = false;
  } else {
    // Legacy configs (including those with only `specialty`) stay disabled by default;
    // configuring explicit structured duty scopes opts in automatically.
    dutyEnforcementEnabled = hasStructuredDuties;
  }

  const toolMode =
    typeof raw.toolMode === 'string' && PROFILE_BOUNDARY_TOOL_MODES.includes(raw.toolMode)
      ? raw.toolMode
      : 'full';

  const allowedTools = sanitizeStringList(raw.allowedTools, TOOL_NAME_RE, 64);
  const disallowedTools = sanitizeStringList(raw.disallowedTools, TOOL_NAME_RE, 64);
  const blockedCommands = sanitizeStringList(raw.blockedCommands, COMMAND_NAME_RE, 64);
  const handoffTargets = sanitizeStringList(raw.handoffTargets, PROFILE_ID_RE, 32);

  let maxTurnsPerRun = null;
  if (raw.maxTurnsPerRun !== null && raw.maxTurnsPerRun !== undefined && raw.maxTurnsPerRun !== '') {
    const parsed = Number(raw.maxTurnsPerRun);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 500) {
      maxTurnsPerRun = parsed;
    }
  }

  return {
    specialty,
    dutyEnforcementEnabled,
    primaryDuties,
    allowedAdjacentDuties,
    mustHandoffScopes,
    toolMode,
    allowedTools,
    disallowedTools,
    blockedCommands,
    maxTurnsPerRun,
    handoffTargets,
  };
}

/**
 * Honest runtime status of duty enforcement for a Profile.
 * Unconfigured legacy Profiles are explicitly flagged as unconstrained and
 * must never claim out-of-scope protection.
 */
export function getDutyPolicyStatus(rawBoundary) {
  const b = normalizeProfileBoundary(rawBoundary);
  const hasPrimary = Boolean(b.specialty || b.primaryDuties.length > 0);
  const hasMustHandoff = b.mustHandoffScopes.length > 0;
  if (b.dutyEnforcementEnabled && (hasPrimary || hasMustHandoff)) {
    return {
      enabled: true,
      status: 'enabled',
      label: '职责约束已启用',
      hasPrimaryDuty: hasPrimary,
      hasAdjacentScope: b.allowedAdjacentDuties.length > 0,
      hasMustHandoffScope: hasMustHandoff,
    };
  }
  return {
    enabled: false,
    status: 'disabled',
    label: '职责约束未启用',
    hasPrimaryDuty: hasPrimary,
    hasAdjacentScope: b.allowedAdjacentDuties.length > 0,
    hasMustHandoffScope: hasMustHandoff,
  };
}

export function isDefaultProfileBoundary(boundary) {
  const b = normalizeProfileBoundary(boundary);
  return (
    !b.specialty &&
    !b.dutyEnforcementEnabled &&
    b.primaryDuties.length === 0 &&
    b.allowedAdjacentDuties.length === 0 &&
    b.mustHandoffScopes.length === 0 &&
    b.toolMode === 'full' &&
    b.allowedTools.length === 0 &&
    b.disallowedTools.length === 0 &&
    b.blockedCommands.length === 0 &&
    b.maxTurnsPerRun === null &&
    b.handoffTargets.length === 0
  );
}

/**
 * Extract leading command executable names from a shell command string
 * (handling pipes, `&&`, `||`, `;`, leading env assignments, and paths).
 */
export function extractCommandTokens(commandText) {
  if (typeof commandText !== 'string' || !commandText.trim()) return [];
  const segments = commandText.split(/(?:&&|\|\||[|;\n])+/);
  const names = [];
  for (const segment of segments) {
    const parts = segment.trim().split(/\s+/).filter(Boolean);
    let idx = 0;
    while (idx < parts.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(parts[idx])) idx += 1;
    if (idx < parts.length) {
      const maybeEnv = parts[idx].replace(/^['"]|['"]$/g, '').split('/').pop();
      if (maybeEnv === 'env') {
        idx += 1;
        while (idx < parts.length && (/^-/.test(parts[idx]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(parts[idx]))) {
          idx += 1;
        }
      }
    }
    if (idx >= parts.length) continue;
    const raw = parts[idx].replace(/^['"]|['"]$/g, '');
    const base = raw.split('/').pop() || raw;
    if (base) names.push(base.toLowerCase());
  }
  return names;
}

/**
 * Enforce a Profile's capability boundary against an attempted tool call.
 * Precedence (matching Claude Code permission model):
 * 1. Explicit `disallowedTools` always denies first.
 * 2. `toolMode` (`read_only` / `no_shell` / `custom` allowlist).
 * 3. `blockedCommands` checked against shell command tokens.
 */
export function evaluateToolCallAgainstBoundary(rawBoundary, { toolName = '', args = null } = {}) {
  const boundary = normalizeProfileBoundary(rawBoundary);
  const name = String(toolName || '').trim();
  if (!name) return { allowed: true };
  const lower = name.toLowerCase();

  if (boundary.disallowedTools.some((t) => t.toLowerCase() === lower)) {
    return {
      allowed: false,
      code: 'PROFILE_TOOL_DISALLOWED',
      reason: `当前 Profile 专业边界已禁止使用工具 "${name}"。`,
    };
  }

  if (boundary.toolMode === 'read_only' && !READ_ONLY_TOOL_SET.has(lower)) {
    return {
      allowed: false,
      code: 'PROFILE_READ_ONLY',
      reason: `当前 Profile 处于「仅只读检查」边界模式，不允许调用写入或执行类工具 "${name}"。`,
    };
  }

  if (boundary.toolMode === 'no_shell' && (SHELL_TOOL_SET.has(lower) || lower === 'delegate_agent')) {
    return {
      allowed: false,
      code: 'PROFILE_NO_SHELL',
      reason: `当前 Profile 已禁用命令行或外部执行器工具 "${name}"。`,
    };
  }

  if (boundary.toolMode === 'custom' && boundary.allowedTools.length > 0) {
    const allowed = boundary.allowedTools.some((t) => t.toLowerCase() === lower);
    if (!allowed) {
      return {
        allowed: false,
        code: 'PROFILE_TOOL_NOT_ALLOWED',
        reason: `工具 "${name}" 不在当前 Profile 的允许白名单内。`,
      };
    }
  }

  if (SHELL_TOOL_SET.has(lower) && boundary.blockedCommands.length > 0) {
    const cmdText =
      typeof args?.command === 'string'
        ? args.command
        : typeof args?.cmd === 'string'
          ? args.cmd
          : '';
    const blockedSet = new Set(boundary.blockedCommands.map((c) => c.toLowerCase()));
    const invoked = extractCommandTokens(cmdText);
    const hit = invoked.find((token) => blockedSet.has(token));
    if (hit) {
      return {
        allowed: false,
        code: 'PROFILE_COMMAND_BLOCKED',
        reason: `当前 Profile 专业边界禁止执行命令 "${hit}"。`,
      };
    }
  }

  return { allowed: true };
}

/**
 * Render a deterministic, cache-friendly prompt section describing non-default
 * Profile boundaries. Returns '' for default unrestricted profiles so existing
 * prompt prefixes stay byte-identical.
 */
export function renderBoundaryPromptSection(rawBoundary) {
  const b = normalizeProfileBoundary(rawBoundary);
  if (isDefaultProfileBoundary(b)) return '';
  const lines = ['## Profile Capability Boundary'];
  if (b.specialty) lines.push(`- Specialty: ${b.specialty}`);
  if (b.dutyEnforcementEnabled) {
    lines.push('- Duty enforcement: enabled (handle only primary duties and explicitly allowed adjacent work; never execute out-of-scope requests).');
  }
  if (b.primaryDuties.length > 0) {
    lines.push(`- Primary duties: ${b.primaryDuties.join('；')}`);
  }
  if (b.allowedAdjacentDuties.length > 0) {
    lines.push(`- Allowed adjacent work: ${b.allowedAdjacentDuties.join('；')}`);
  }
  if (b.mustHandoffScopes.length > 0) {
    lines.push(`- Must hand off (out of scope): ${b.mustHandoffScopes.join('；')}`);
  }
  if (b.toolMode === 'read_only') {
    lines.push('- Tool mode: Read-only inspection (do not attempt file writes, edits, or shell execution).');
  } else if (b.toolMode === 'no_shell') {
    lines.push('- Tool mode: No shell commands (file read/write/edit allowed; shell/terminal tools blocked).');
  } else if (b.toolMode === 'custom' && b.allowedTools.length > 0) {
    lines.push(`- Allowed tools: ${b.allowedTools.join(', ')}`);
  }
  if (b.disallowedTools.length > 0) {
    lines.push(`- Disallowed tools: ${b.disallowedTools.join(', ')}`);
  }
  if (b.blockedCommands.length > 0) {
    lines.push(`- Blocked commands: ${b.blockedCommands.join(', ')}`);
  }
  if (b.maxTurnsPerRun !== null) {
    lines.push(`- Turn budget cap: at most ${b.maxTurnsPerRun} steps per run.`);
  }
  if (b.handoffTargets.length > 0) {
    lines.push(`- Approved handoff targets: ${b.handoffTargets.join(', ')}`);
  }
  return lines.join('\n');
}

export function profileSettingsPath(stateDir) {
  return path.join(stateDir, SETTINGS_FILE_NAME);
}

export function readProfileSettings(stateDir) {
  let file;
  let settings = {
    instructions: '',
    boundary: defaultProfileBoundary(),
    updatedAt: null,
  };
  try {
    file = fs.openSync(
      profileSettingsPath(stateDir),
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0)
    );
    const info = fs.fstatSync(file);
    if (!info.isFile() || info.size > MAX_SETTINGS_FILE_BYTES) {
      throw new Error('Profile 配置文件格式或大小无效');
    }
    const contents = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (
      typeof contents?.instructions !== 'string' ||
      Buffer.byteLength(contents.instructions) > PROFILE_INSTRUCTIONS_MAX_BYTES
    ) {
      throw new Error('Profile 提示词格式或大小无效');
    }
    settings = {
      instructions: contents.instructions,
      boundary: normalizeProfileBoundary(contents.boundary),
      updatedAt: typeof contents.updatedAt === 'string' ? contents.updatedAt : null,
    };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  } finally {
    if (file !== undefined) fs.closeSync(file);
  }
  return {
    ...settings,
    dutyPolicyStatus: getDutyPolicyStatus(settings.boundary),
    revision: createHash('sha256').update(JSON.stringify(settings)).digest('hex'),
  };
}

export default function registerProfileInstructions(engine) {
  const stateDir = process.env.CORTEX_STATE_DIR;
  const profileHome = process.env.CORTEX_PROFILE_HOME;
  const isNamed = Boolean(process.env.CORTEX_PROFILE && process.env.CORTEX_PROFILE !== 'default');
  if (!stateDir || !path.isAbsolute(stateDir)) return;

  function resolveScopedStateDir() {
    let directory = stateDir;
    if (isNamed) {
      if (!profileHome || fs.lstatSync(stateDir).isSymbolicLink()) {
        throw new Error('Profile 配置所在目录不在该 Profile 内');
      }
      directory = fs.realpathSync(stateDir);
      const root = fs.realpathSync(profileHome);
      if (!directory.startsWith(root + path.sep)) {
        throw new Error('Profile 配置所在目录不在该 Profile 内');
      }
    }
    return directory;
  }

  function readHandoffConstraintOverlay() {
    const raw = process.env.CORTEX_HANDOFF_CONSTRAINT_JSON;
    if (!raw || typeof raw !== 'string') return null;
    try {
      return normalizeProfileBoundary(JSON.parse(raw));
    } catch {
      // Fail closed to read_only if a handoff constraint payload was corrupted.
      return normalizeProfileBoundary({ toolMode: 'read_only' });
    }
  }

  function readTurnConstraintOverlay() {
    const raw = process.env.CORTEX_TURN_BOUNDARY;
    if (!raw) return null;
    try {
      const value = JSON.parse(raw);
      if (!value || typeof value !== 'object' || Array.isArray(value) ||
          !PROFILE_BOUNDARY_TOOL_MODES.includes(value.toolMode)) throw new Error('invalid boundary');
      return normalizeProfileBoundary(value);
    } catch { return normalizeProfileBoundary({ toolMode: 'read_only' }); }
  }

  let activeBoundary = defaultProfileBoundary();
  let turnOverlay = readTurnConstraintOverlay();
  const handoffOverlay = readHandoffConstraintOverlay();

  engine.on('before_agent_start', (event) => {
    turnOverlay = readTurnConstraintOverlay();
    const directory = resolveScopedStateDir();
    const { instructions, boundary } = readProfileSettings(directory);
    activeBoundary = boundary;
    const sections = event.systemPromptOptions.sections;
    if (instructions.trim()) {
      sections.cortex_profile_instructions = '## Profile instructions\n\n' + instructions;
    } else {
      delete sections.cortex_profile_instructions;
    }
    const boundarySection = renderBoundaryPromptSection(boundary);
    if (boundarySection) {
      sections.cortex_profile_boundary = boundarySection;
    } else {
      delete sections.cortex_profile_boundary;
    }
    if (handoffOverlay) {
      const overlaySection = renderBoundaryPromptSection(handoffOverlay);
      if (overlaySection) {
        sections.cortex_handoff_constraint = overlaySection.replace(
          '## Profile Capability Boundary',
          '## Delegated Handoff Constraint'
        );
      }
    }
  });

  engine.on('tool_call', (event) => {
    try {
      const directory = resolveScopedStateDir();
      activeBoundary = readProfileSettings(directory).boundary;
    } catch {
      // Keep last validated boundary on transient read issues.
    }
    const call = {
      toolName: event?.toolName,
      args: event?.input ?? event?.args ?? null,
    };
    const decision = evaluateToolCallAgainstBoundary(activeBoundary, call);
    if (!decision.allowed) {
      return {
        block: true,
        reason: decision.reason,
      };
    }
    if (turnOverlay) {
      const turnDecision = evaluateToolCallAgainstBoundary(turnOverlay, call);
      if (!turnDecision.allowed) return { block: true, reason: turnDecision.reason };
    }
    if (handoffOverlay) {
      const overlayDecision = evaluateToolCallAgainstBoundary(handoffOverlay, call);
      if (!overlayDecision.allowed) {
        return {
          block: true,
          reason: `委派约束限制：${overlayDecision.reason}`,
        };
      }
    }
  });
}
